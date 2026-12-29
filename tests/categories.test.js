import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import { APP_HOST, FILES_HOST, claimsFor, generateSigningKey, signToken, startApp, startCertsServer, uploadFile } from "./helpers.js";

const USERS = [{ name: "Phu Doan", email: "phu@example.com" }, { name: "Alex", email: "alex@example.com" }];
const ORIGIN = `https://${APP_HOST}`;

let key;
let certs;
let app;
let token;

beforeAll(async () => {
  key = await generateSigningKey("key-1");
  certs = startCertsServer([key]);
});

afterAll(() => certs.stop());

afterEach(async () => {
  if (app) await app.stop();
  app = null;
});

async function start(options = {}) {
  app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain, ...options });
  token = await signToken(key, claimsFor("phu@example.com", certs.teamDomain));
}

function api(method, pathname, body, overrides = {}) {
  return app.request(pathname, {
    method,
    token,
    origin: ORIGIN,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    ...overrides,
  });
}

async function listCategories() {
  return (await (await api("GET", "/api/categories")).json()).categories;
}

async function create(name, description) {
  const response = await api("POST", "/api/categories", { name, description });
  return { status: response.status, body: await response.json() };
}

async function uploadTo(categoryId, name = "deck.html", content = "<h1>deck</h1>") {
  const response = await uploadFile(app, token, { name, content, categoryId });
  expect(response.status).toBe(201);
  return (await response.json()).slide;
}

function events() {
  const db = new Database(path.join(app.dir, "data", "html-hub.sqlite"), { readonly: true });
  try {
    return db.query("SELECT category_id AS categoryId, user_id AS userId, event_type AS type, details FROM category_events ORDER BY id").all()
      .map((row) => ({ ...row, details: JSON.parse(row.details) }));
  } finally {
    db.close();
  }
}

describe("create", () => {
  test("seeds categories.json and appends new categories at the end", async () => {
    await start();
    const before = await listCategories();
    expect(before.map((category) => category.id)).toContain("ai");

    const { status, body } = await create("Data Platform", "Pipelines and warehouses");
    expect(status).toBe(201);
    expect(body.category).toMatchObject({ id: "data-platform", name: "Data Platform", description: "Pipelines and warehouses", slideCount: 0 });

    const after = await listCategories();
    expect(after.at(-1).id).toBe("data-platform");
    expect(after.length).toBe(before.length + 1);
  });

  test("Vietnamese names produce readable ids", async () => {
    await start();
    expect((await create("Tài chính & Đầu tư")).body.category.id).toBe("tai-chinh-dau-tu");
  });

  test("names are trimmed, whitespace collapsed and must be unique case-insensitively", async () => {
    await start();
    expect((await create("  Data   Platform  ")).body.category.name).toBe("Data Platform");
    const duplicate = await create("data platform");
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toContain("already exists");
  });

  test("different names that slugify the same get distinct ids", async () => {
    await start();
    expect((await create("C++")).body.category.id).toBe("c");
    expect((await create("C#")).body.category.id).toBe("c-2");
  });

  test("invalid input is rejected", async () => {
    await start();
    expect((await create("")).status).toBe(400);
    expect((await create("   ")).status).toBe(400);
    expect((await create("x".repeat(61))).status).toBe(400);
    expect((await create("Ok", "d".repeat(201))).status).toBe(400);
    expect((await api("POST", "/api/categories", "not json")).status).toBe(400);
    expect((await api("POST", "/api/categories", "[1,2]")).status).toBe(400);
  });

  test("new categories accept uploads", async () => {
    await start();
    const { body } = await create("Data Platform");
    const slide = await uploadTo(body.category.id);
    expect(slide.categoryId).toBe("data-platform");
    expect((await listCategories()).find((category) => category.id === "data-platform").slideCount).toBe(1);
  });
});

describe("rename", () => {
  test("changes name and description but never the id", async () => {
    await start();
    const slide = await uploadTo("ai");
    const response = await api("PATCH", "/api/categories/ai", { name: "Artificial Intelligence", description: "LLMs" });
    expect(response.status).toBe(200);
    expect((await response.json()).category).toMatchObject({ id: "ai", name: "Artificial Intelligence", description: "LLMs", slideCount: 1 });

    const slides = (await (await api("GET", "/api/slides")).json()).slides;
    expect(slides[0]).toMatchObject({ categoryId: "ai", categoryName: "Artificial Intelligence" });

    const file = await app.request(new URL(slide.url).pathname, { host: FILES_HOST, token });
    expect(file.status).toBe(200);
  });

  test("partial updates keep the other field", async () => {
    await start();
    await api("PATCH", "/api/categories/ai", { description: "only the description" });
    const ai = (await listCategories()).find((category) => category.id === "ai");
    expect(ai).toMatchObject({ name: "AI", description: "only the description" });
  });

  test("renaming onto another category's name is a conflict; changing own case is fine", async () => {
    await start();
    expect((await api("PATCH", "/api/categories/ai", { name: "devops" })).status).toBe(409);
    expect((await api("PATCH", "/api/categories/ai", { name: "ai" })).status).toBe(200);
  });

  test("unknown or deleted categories are 404; empty updates are 400", async () => {
    await start();
    expect((await api("PATCH", "/api/categories/nope", { name: "X" })).status).toBe(404);
    expect((await api("PATCH", "/api/categories/ai", {})).status).toBe(400);
    await api("DELETE", "/api/categories/ai", {});
    expect((await api("PATCH", "/api/categories/ai", { name: "X" })).status).toBe(404);
  });
});

describe("delete", () => {
  test("empty categories are deleted directly and stop accepting uploads", async () => {
    await start();
    const response = await api("DELETE", "/api/categories/devops");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: "devops", movedTo: null, movedSlides: 0 });
    expect((await listCategories()).some((category) => category.id === "devops")).toBe(false);

    const upload = await uploadFile(app, token, { name: "x.html", content: "x", categoryId: "devops" });
    expect(upload.status).toBe(400);
  });

  test("categories with slides require a valid moveTo", async () => {
    await start();
    const slide = await uploadTo("ai");
    await uploadTo("ai", "second.pdf", "%PDF");

    const missing = await api("DELETE", "/api/categories/ai", {});
    expect(missing.status).toBe(409);
    expect((await missing.json()).slideCount).toBe(2);
    expect((await api("DELETE", "/api/categories/ai", { moveTo: "ai" })).status).toBe(400);
    expect((await api("DELETE", "/api/categories/ai", { moveTo: "nope" })).status).toBe(400);

    const ok = await api("DELETE", "/api/categories/ai", { moveTo: "devops" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ deleted: "ai", movedTo: "devops", movedSlides: 2 });

    const slides = (await (await api("GET", "/api/slides")).json()).slides;
    expect(slides.every((item) => item.categoryId === "devops")).toBe(true);
    // Files keep their original storage path, so links still work.
    expect((await app.request(new URL(slide.url).pathname, { host: FILES_HOST, token })).status).toBe(200);
  });

  test("the last category cannot be deleted", async () => {
    await start();
    // MCP LOYALTY always exists but takes no other files, so it does not count.
    const ids = (await listCategories()).map((category) => category.id).filter((id) => id !== "mcp-loyalty");
    for (const id of ids.slice(0, -1)) expect((await api("DELETE", `/api/categories/${id}`)).status).toBe(200);
    const last = await api("DELETE", `/api/categories/${ids.at(-1)}`);
    expect(last.status).toBe(409);
    expect((await last.json()).error).toContain("last category");
  });

  test("re-creating a deleted category's name restores the same id", async () => {
    await start();
    await api("DELETE", "/api/categories/devops");
    const { status, body } = await create("DevOps", "back again");
    expect(status).toBe(201);
    expect(body.category).toMatchObject({ id: "devops", name: "DevOps", description: "back again" });
    expect(events().at(-1).type).toBe("restored");
  });
});

describe("persistence and audit", () => {
  test("UI changes survive a restart; categories.json does not undo them", async () => {
    await start();
    await create("Data Platform");
    await api("PATCH", "/api/categories/ai", { name: "Artificial Intelligence" });
    await api("DELETE", "/api/categories/devops");
    const dir = app.dir;
    await app.stop({ keepDir: true });

    await start({ tempDir: dir });
    const categories = await listCategories();
    const ids = categories.map((category) => category.id);
    expect(ids).toContain("data-platform");
    expect(ids).not.toContain("devops");
    expect(categories.find((category) => category.id === "ai").name).toBe("Artificial Intelligence");
  });

  test("every change is logged with the acting user", async () => {
    await start();
    await create("Data Platform");
    await api("PATCH", "/api/categories/data-platform", { name: "Data" });
    await uploadTo("data-platform");
    await api("DELETE", "/api/categories/data-platform", { moveTo: "ai" });

    const log = events();
    expect(log.map((event) => event.type)).toEqual(["created", "updated", "deleted"]);
    expect(new Set(log.map((event) => event.categoryId))).toEqual(new Set(["data-platform"]));
    expect(log[1].details).toEqual({ before: { name: "Data Platform", description: "" }, after: { name: "Data", description: "" } });
    expect(log[2].details).toMatchObject({ name: "Data", movedTo: "ai", movedSlides: 1 });
  });
});

describe("access control", () => {
  test("requires a listed user and a same-origin request", async () => {
    await start();
    const stranger = await signToken(key, claimsFor("stranger@example.com", certs.teamDomain));
    const cases = [
      ["POST", "/api/categories", { name: "X" }],
      ["PATCH", "/api/categories/ai", { name: "X" }],
      ["DELETE", "/api/categories/devops", {}],
    ];
    for (const [method, pathname, body] of cases) {
      expect((await api(method, pathname, body, { token: undefined })).status).toBe(401);
      expect((await api(method, pathname, body, { token: stranger })).status).toBe(403);
      expect((await api(method, pathname, body, { origin: "https://evil.example" })).status).toBe(403);
      expect((await api(method, pathname, body, { origin: undefined })).status).toBe(403);
    }
    expect((await listCategories()).map((category) => category.name)).not.toContain("X");
  });

  test("the files host does not expose the categories API", async () => {
    await start();
    expect((await api("POST", "/api/categories", { name: "X" }, { host: FILES_HOST })).status).toBe(405);
  });
});
