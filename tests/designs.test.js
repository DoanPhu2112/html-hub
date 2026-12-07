import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { APP_HOST, claimsFor, generateSigningKey, signToken, startApp, startCertsServer, startFakePenpot } from "./helpers.js";

const USERS = [
  { name: "Phu Doan", emails: ["phu@example.com", "phu@work.example.com"] },
  { name: "Alex", emails: ["alex@example.com"] },
  { name: "Former Member" },
];
const ORIGIN = `https://${APP_HOST}`;
const PENPOT_HOST = "design.test";

let key;
let certs;
let penpot;
let app;
let phu;
let alex;

beforeAll(async () => {
  key = await generateSigningKey("key-1");
  certs = startCertsServer([key]);
});
afterAll(() => certs.stop());
beforeEach(() => {
  penpot = startFakePenpot();
});
afterEach(async () => {
  if (app) await app.stop();
  app = null;
  penpot.stop();
});

function penpotEnv(overrides = {}) {
  return {
    PENPOT_HOST,
    PENPOT_PUBLIC_URI: `https://${PENPOT_HOST}`,
    PENPOT_INTERNAL_URI: penpot.baseUrl,
    PENPOT_ACCESS_TOKEN: penpot.state.token,
    PENPOT_TEAM_ID: penpot.state.teamId,
    PENPOT_TIMEOUT_MS: "1000",
    ...overrides,
  };
}

async function start(env = penpotEnv()) {
  app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain, env });
  phu = await signToken(key, claimsFor("phu@example.com", certs.teamDomain));
  alex = await signToken(key, claimsFor("alex@example.com", certs.teamDomain));
}

function api(method, pathname, body, { token = phu, origin = ORIGIN, host } = {}) {
  return app.request(pathname, {
    method, token, origin, host,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function me() {
  const response = await api("GET", "/api/auth/me");
  expect(response.status).toBe(200);
  return await response.json();
}

describe("design configuration", () => {
  test("starts without PENPOT_* and /api/auth/me has designsEnabled false", async () => {
    await start({});
    expect((await me()).designsEnabled).toBe(false);
  });

  test("with PENPOT_* pointing at the fake Penpot, designsEnabled is true", async () => {
    await start();
    expect((await me()).designsEnabled).toBe(true);
  });

  test("PENPOT_HOST set but token missing: designsEnabled false, server starts, log names the missing variable", async () => {
    await start(penpotEnv({ PENPOT_ACCESS_TOKEN: undefined }));
    expect((await me()).designsEnabled).toBe(false);
    expect(app.output).toContain("PENPOT_ACCESS_TOKEN");
  });

  test("the token never appears in /api/auth/me or the startup log", async () => {
    await start();
    const text = JSON.stringify(await me());
    expect(text).not.toContain(penpot.state.token);
    expect(app.output).not.toContain(penpot.state.token);
  });
});


function dbRows(sql, params = {}) {
  const db = new Database(path.join(app.dir, "data", "html-hub.sqlite"), { readonly: true });
  try {
    return db.query(sql).all(params);
  } finally {
    db.close();
  }
}

async function createDesign(title = "Login screen", categoryId = "ai") {
  const response = await api("POST", "/api/designs", { title, categoryId });
  return { status: response.status, body: await response.json() };
}

function uploadsOf(categoryId = "ai") {
  const dir = path.join(app.dir, "uploads", categoryId);
  return existsSync(dir) ? readdirSync(dir) : [];
}

describe("creating a design", () => {
  test("POST /api/designs creates a Penpot file in the category's project and a slide with currentVersion 1", async () => {
    await start();
    const { status, body } = await createDesign();
    expect(status).toBe(201);
    expect(body.slide).toMatchObject({ title: "Login screen", categoryId: "ai", fileType: "PENPOT", currentVersion: 1, isDesign: true });
    const [row] = dbRows("SELECT penpot_file_id AS fileId FROM slides WHERE id = $id", { $id: body.slide.id });
    const file = penpot.state.files.get(row.fileId);
    expect(file.name).toBe("Login screen");
    const [project] = dbRows("SELECT project_id AS projectId FROM penpot_projects WHERE category_id = 'ai'");
    expect(file.projectId).toBe(project.projectId);
  });

  test("v1 is stored as uploads/<category>/<slideId>/v1.penpot with the exported bytes; its version row has penpot_revn 0", async () => {
    await start();
    const { body } = await createDesign();
    const v1 = path.join(app.dir, "uploads", "ai", body.slide.id, "v1.penpot");
    expect(existsSync(v1)).toBe(true);
    expect(JSON.parse(readFileSync(v1, "utf8")).payload).toBe("empty:Login screen");
    const [version] = dbRows("SELECT version, penpot_revn AS revn, description FROM slide_versions WHERE slide_id = $id", { $id: body.slide.id });
    expect(version).toEqual({ version: 1, revn: 0, description: "Created" });
  });

  test("a second design in the same category reuses the project", async () => {
    await start();
    await createDesign("One");
    await createDesign("Two");
    expect(penpot.state.calls.filter((call) => call.name === "create-project").length).toBe(1);
  });

  test("Penpot failing on create → 502 penpot_unavailable, no slide row, nothing under uploads", async () => {
    await start();
    penpot.failNext(500);
    const { status, body } = await createDesign();
    expect(status).toBe(502);
    expect(body.code).toBe("penpot_unavailable");
    expect(dbRows("SELECT id FROM slides")).toEqual([]);
    expect(uploadsOf()).toEqual([]);
  });

  test("Penpot failing on export after createFile → 502, no slide row, the orphan Penpot file is archived", async () => {
    await start();
    penpot.failNext(null); // create-project
    penpot.failNext(null); // create-file
    penpot.failNext(500); // export-binfile
    const { status } = await createDesign();
    expect(status).toBe(502);
    expect(dbRows("SELECT id FROM slides")).toEqual([]);
    expect(uploadsOf()).toEqual([]);
    const [orphan] = [...penpot.state.files.values()];
    const archive = dbRows("SELECT project_id AS projectId FROM penpot_projects WHERE category_id = '__archive'")[0];
    expect(orphan.projectId).toBe(archive.projectId);
  });

  test("designs disabled → 503 designs_disabled", async () => {
    await start({});
    const { status, body } = await createDesign();
    expect(status).toBe(503);
    expect(body.code).toBe("designs_disabled");
  });

  test("an invalid category or empty title → 400 and no Penpot call", async () => {
    await start();
    expect((await createDesign("Login", "no-such-category")).status).toBe(400);
    expect((await createDesign("  ")).status).toBe(400);
    expect(penpot.state.calls).toEqual([]);
  });

  test("GET /api/slides/:id → isDesign true, url /design/<id>", async () => {
    await start();
    const { body } = await createDesign();
    const response = await api("GET", `/api/slides/${body.slide.id}`);
    expect((await response.json()).slide).toMatchObject({ isDesign: true, isDrawing: false, url: `/design/${body.slide.id}` });
  });
});
