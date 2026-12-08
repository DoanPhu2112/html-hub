import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { APP_HOST, FILES_HOST, ROOT, claimsFor, generateSigningKey, signToken, startApp, startCertsServer, uploadFile } from "./helpers.js";
import { parseDrawingFile, SceneError, validateScene } from "../src/excalidraw-format.js";

const FIXTURES = path.join(import.meta.dir, "fixtures");
const fixture = (name) => readFileSync(path.join(FIXTURES, name));
const SAMPLE_IDS = JSON.parse(fixture("sample.excalidraw").toString()).elements.map((e) => e.id);
const USERS = [{ name: "Phu Doan", email: "phu@example.com" }, { name: "Alex", email: "alex@example.com" }];
const ORIGIN = `https://${APP_HOST}`;

let key;
let certs;
let app;
let phu;
let alex;

beforeAll(async () => {
  key = await generateSigningKey("key-1");
  certs = startCertsServer([key]);
});
afterAll(() => certs.stop());
afterEach(async () => {
  if (app) await app.stop();
  app = null;
});

async function start() {
  app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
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

async function uploadDrawing(name = "sample.excalidraw", content = fixture(name)) {
  const response = await uploadFile(app, phu, { name, content, title: "Architecture", categoryId: "ai" });
  return { status: response.status, body: await response.json() };
}

async function newDrawing(title = "Blank board") {
  const response = await api("POST", "/api/drawings", { title, categoryId: "ai" });
  expect(response.status).toBe(201);
  return (await response.json()).slide;
}

const scene = (...elements) => ({ type: "excalidraw", version: 2, source: "test", elements, appState: {}, files: {} });
const rect = (id, x = 0) => ({ id, type: "rectangle", x, y: 0, width: 10, height: 10, version: 1 });

async function save(slideId, baseVersion, body = {}, token = phu) {
  const response = await api("POST", `/api/slides/${slideId}/versions`, { baseVersion, description: "change", scene: scene(rect("a", Math.random() * 1000)), ...body }, { token });
  return { status: response.status, body: await response.json() };
}

async function versions(slideId) {
  return (await (await api("GET", `/api/slides/${slideId}/versions`)).json());
}

async function content(slideId, version) {
  return (await api("GET", `/api/slides/${slideId}/versions/${version}`)).json();
}

describe("format parsing (unit)", () => {
  test("reads real .excalidraw, .excalidraw.png and .excalidraw.svg exports", () => {
    for (const name of ["sample.excalidraw", "sample.excalidraw.png", "sample.excalidraw.svg"]) {
      expect(parseDrawingFile(fixture(name), name).elements.map((e) => e.id)).toEqual(SAMPLE_IDS);
    }
  });

  test("reads uncompressed and legacy payloads", () => {
    const sceneJson = JSON.stringify(scene(rect("x")));
    // SVG payload-version 1: base64 of UTF-8 JSON with no envelope.
    const legacySvg = `<svg><!-- payload-type:application/vnd.excalidraw+json --><!-- payload-version:1 --><!-- payload-start -->${Buffer.from(sceneJson).toString("base64")}<!-- payload-end --></svg>`;
    expect(parseDrawingFile(Buffer.from(legacySvg), "a.excalidraw.svg").elements[0].id).toBe("x");
    // Envelope with compression, version 2 (byte string).
    const envelope = JSON.stringify({ version: "1", encoding: "bstring", compressed: true, encoded: deflateSync(Buffer.from(sceneJson)).toString("latin1") });
    const svg2 = `<svg><!-- payload-type:application/vnd.excalidraw+json --><!-- payload-version:2 --><!-- payload-start -->${Buffer.from(envelope, "latin1").toString("base64")}<!-- payload-end --></svg>`;
    expect(parseDrawingFile(Buffer.from(svg2), "a.excalidraw.svg").elements[0].id).toBe("x");
  });

  test("rejects files that are not Excalidraw scenes", () => {
    const bad = [
      ["a.excalidraw", "not json"],
      ["a.excalidraw", JSON.stringify({ type: "something-else", elements: [] })],
      ["a.excalidraw", JSON.stringify({ type: "excalidraw" })],
      ["a.excalidraw", JSON.stringify({ type: "excalidraw", elements: [{ nope: 1 }] })],
      ["a.excalidraw", JSON.stringify({ type: "excalidraw", elements: [], files: { f: { dataURL: "javascript:alert(1)" } } })],
      ["a.excalidraw.png", "not a png"],
      ["a.excalidraw.png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(30)])],
      ["a.excalidraw.svg", "<svg></svg>"],
      ["a.excalidraw.svg", "<svg><!-- payload-type:application/vnd.excalidraw+json --></svg>"],
    ];
    for (const [name, data] of bad) {
      expect(() => parseDrawingFile(Buffer.isBuffer(data) ? data : Buffer.from(data), name)).toThrow(SceneError);
    }
    expect(() => validateScene({ type: "excalidraw", elements: Array.from({ length: 20001 }, (_, i) => rect(`r${i}`)) })).toThrow("too many elements");
  });
});

describe("upload and create", () => {
  test("uploading .excalidraw creates a drawing at v1", async () => {
    await start();
    const { status, body } = await uploadDrawing();
    expect(status).toBe(201);
    expect(body.slide).toMatchObject({ fileType: "EXCALIDRAW", isDrawing: true, currentVersion: 1, url: `/draw/${body.slide.id}` });
    expect(body.slide.downloadUrl).toBe(`https://${FILES_HOST}/${body.slide.id}`);
    const list = await versions(body.slide.id);
    expect(list.currentVersion).toBe(1);
    expect(list.versions).toEqual([expect.objectContaining({ version: 1, description: "Initial upload", authorName: "Phu Doan" })]);
    expect((await content(body.slide.id, 1)).elements.map((e) => e.id)).toEqual(SAMPLE_IDS);
  });

  test(".excalidraw.png and .excalidraw.svg are converted to scenes; the original is kept", async () => {
    await start();
    for (const name of ["sample.excalidraw.png", "sample.excalidraw.svg"]) {
      const { status, body } = await uploadDrawing(name);
      expect(status).toBe(201);
      expect((await content(body.slide.id, 1)).elements.map((e) => e.id)).toEqual(SAMPLE_IDS);
      const dir = path.join(app.dir, "uploads", "ai", body.slide.id);
      expect((await readdir(dir)).sort()).toEqual([`original${name.slice(-15)}`, "v1.excalidraw"].sort());
    }
  });

  test("invalid drawings and plain images are rejected", async () => {
    await start();
    expect((await uploadDrawing("broken.excalidraw", "nope")).status).toBe(400);
    expect((await uploadDrawing("photo.excalidraw.png", fixture("sample.excalidraw.svg"))).body.error).toBe("Not a PNG file");
    expect((await uploadDrawing("photo.png", fixture("sample.excalidraw.png"))).body.error).toBe("Unsupported file type");
    expect((await uploadDrawing("logo.svg", fixture("sample.excalidraw.svg"))).body.error).toBe("Unsupported file type");
  });

  test("new blank drawing", async () => {
    await start();
    const slide = await newDrawing("Sprint board");
    expect(slide).toMatchObject({ title: "Sprint board", isDrawing: true, currentVersion: 1, ownerName: "Phu Doan", categoryId: "ai" });
    expect((await content(slide.id, 1)).elements).toEqual([]);
    expect((await versions(slide.id)).versions[0].description).toBe("Created");

    expect((await api("POST", "/api/drawings", { title: "", categoryId: "ai" })).status).toBe(400);
    expect((await api("POST", "/api/drawings", { title: "x", categoryId: "nope" })).status).toBe(400);
    expect((await api("POST", "/api/drawings", { title: "x", categoryId: "ai", ownerName: "Nobody" })).status).toBe(400);
    const owned = await (await api("POST", "/api/drawings", { title: "x", categoryId: "ai", ownerName: "Alex" })).json();
    expect(owned.slide.ownerName).toBe("Alex");
  });
});

describe("saving versions", () => {
  test("a save creates the next version and the download link serves it immediately", async () => {
    await start();
    const slide = await newDrawing();
    const { status, body } = await save(slide.id, 1, { description: "Added login box", scene: scene(rect("login")) }, alex);
    expect(status).toBe(201);
    expect(body).toMatchObject({ currentVersion: 2, version: { version: 2, description: "Added login box", authorName: "Alex" } });

    const download = await app.request(`/${slide.id}`, { host: FILES_HOST, token: phu });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/vnd.excalidraw+json");
    expect(download.headers.get("content-disposition")).toContain('filename="Blank board.excalidraw"');
    expect((await download.json()).elements.map((e) => e.id)).toEqual(["login"]);

    const meta = await (await api("GET", `/api/slides/${slide.id}`)).json();
    expect(meta.slide.currentVersion).toBe(2);
    expect((await versions(slide.id)).versions.map((v) => v.version)).toEqual([2, 1]);
    // Older versions stay readable.
    expect((await content(slide.id, 1)).elements).toEqual([]);
  });

  test("description is required and bounded; scene and baseVersion are validated", async () => {
    await start();
    const slide = await newDrawing();
    expect((await save(slide.id, 1, { description: "   " })).body.error).toBe("Describe what you changed");
    expect((await save(slide.id, 1, { description: "x".repeat(301) })).status).toBe(400);
    expect((await save(slide.id, 1, { scene: { type: "nope", elements: [] } })).status).toBe(400);
    expect((await save(slide.id, 1, { scene: "string" })).status).toBe(400);
    expect((await save(slide.id, 0)).status).toBe(400);
    expect((await save(slide.id, "1")).status).toBe(400);
    expect((await versions(slide.id)).currentVersion).toBe(1);
  });

  test("saving identical content is refused as no_changes", async () => {
    await start();
    const slide = await newDrawing();
    const same = scene(rect("a", 5));
    expect((await save(slide.id, 1, { scene: same })).status).toBe(201);
    const again = await save(slide.id, 2, { scene: same });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("no_changes");
  });

  test("a save based on an old version is a conflict unless forced", async () => {
    await start();
    const slide = await newDrawing();
    expect((await save(slide.id, 1, { description: "Alex's change" }, alex)).status).toBe(201);

    const stale = await save(slide.id, 1, { description: "My change" });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "conflict", currentVersion: 2, latest: { version: 2, authorName: "Alex", description: "Alex's change" } });

    const forced = await save(slide.id, 1, { description: "My change", force: true });
    expect(forced.status).toBe(201);
    expect(forced.body.currentVersion).toBe(3);
    // Alex's version is still in history.
    expect((await versions(slide.id)).versions.map((v) => [v.version, v.authorName])).toEqual([[3, "Phu Doan"], [2, "Alex"], [1, "Phu Doan"]]);
  });

  test("restore creates a new version with the old content", async () => {
    await start();
    const { body } = await uploadDrawing();
    const id = body.slide.id;
    await save(id, 1, { scene: scene(rect("replaced")) });
    const restored = await api("POST", `/api/slides/${id}/versions/1/restore`, {});
    expect(restored.status).toBe(201);
    expect((await restored.json()).version).toMatchObject({ version: 3, description: "Restored v1" });
    expect((await content(id, 3)).elements.map((e) => e.id)).toEqual(SAMPLE_IDS);

    const again = await api("POST", `/api/slides/${id}/versions/1/restore`, {});
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe("no_changes");
    expect((await api("POST", `/api/slides/${id}/versions/99/restore`, {})).status).toBe(404);
  });

  test("version download names include the version number", async () => {
    await start();
    const { body } = await uploadDrawing();
    const response = await api("GET", `/api/slides/${body.slide.id}/versions/1?download=1`);
    expect(response.headers.get("content-disposition")).toContain('filename="sample-v1.excalidraw"');
  });
});

describe("guards", () => {
  test("unknown, deleted and non-drawing slides", async () => {
    await start();
    expect((await api("GET", "/api/slides/nope/versions")).status).toBe(404);
    expect((await api("GET", "/api/slides/nope")).status).toBe(404);

    const pdf = await (await uploadFile(app, phu, { name: "x.pdf", content: "%PDF", categoryId: "ai" })).json();
    expect((await api("GET", `/api/slides/${pdf.slide.id}/versions`)).status).toBe(400);
    expect((await save(pdf.slide.id, 1)).status).toBe(400);
    expect(pdf.slide.isDrawing).toBe(false);

    const slide = await newDrawing();
    await api("DELETE", `/api/slides/${slide.id}`);
    expect((await save(slide.id, 1)).status).toBe(404);
    expect((await api("GET", `/api/slides/${slide.id}/versions/1`)).status).toBe(404);
    expect((await api("GET", `/api/slides/${slide.id}`)).status).toBe(404);
  });

  test("authentication and same-origin checks apply to every drawing endpoint", async () => {
    await start();
    const slide = await newDrawing();
    const stranger = await signToken(key, claimsFor("stranger@example.com", certs.teamDomain));
    const calls = [
      ["POST", "/api/drawings", { title: "x", categoryId: "ai" }],
      ["POST", `/api/slides/${slide.id}/versions`, { baseVersion: 1, description: "x", scene: scene(rect("z")) }],
      ["POST", `/api/slides/${slide.id}/versions/1/restore`, {}],
    ];
    for (const [method, pathname, body] of calls) {
      expect((await api(method, pathname, body, { token: null })).status).toBe(401);
      expect((await api(method, pathname, body, { token: stranger })).status).toBe(403);
      expect((await api(method, pathname, body, { origin: "https://evil.example" })).status).toBe(403);
    }
    expect((await api("GET", `/api/slides/${slide.id}/versions/1`, undefined, { token: stranger })).status).toBe(403);
    expect((await versions(slide.id)).currentVersion).toBe(1);
  });

  test("the files host does not expose the versions API", async () => {
    await start();
    const slide = await newDrawing();
    expect((await api("GET", `/api/slides/${slide.id}/versions`, undefined, { host: FILES_HOST })).status).toBe(404);
  });
});

describe("editor page", () => {
  const built = existsSync(path.join(ROOT, "public", "editor", "draw.html"));

  test("serves the editor with a strict CSP when built, 503 otherwise", async () => {
    await start();
    const response = await app.request("/draw/some-drawing-id", { token: phu });
    if (!built) {
      expect(response.status).toBe(503);
      return;
    }
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).toContain("frame-src 'none'");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain('/editor/config.js');
  });

  test("the shared theme is served and linked by the hub and graph pages", async () => {
    await start();
    const theme = await app.request("/theme.css", { token: phu });
    expect(theme.status).toBe(200);
    expect(theme.headers.get("content-type")).toContain("text/css");
    expect(await theme.text()).toContain("--accent:");
    for (const page of ["/", "/graph.html"]) {
      const html = await (await app.request(page, { token: phu })).text();
      expect(html).toContain('<link rel="stylesheet" href="/theme.css">');
    }
  });

  test("editor assets: hashed files are immutable, traversal is blocked", async () => {
    await start();
    expect((await app.request("/draw/..%2F..%2Fetc", { token: phu })).status).toBe(404);
    // Encoded traversal reaches the handler (fetch would normalize a literal "../").
    expect((await app.request("/editor/..%2F..%2Fsrc%2Fserver.js", { token: phu })).status).toBe(404);
    expect((await app.request("/editor/..%2Findex.html", { token: phu })).status).toBe(404);
    expect((await app.request("/editor/missing.js", { token: phu })).status).toBe(404);
    if (!built) return;
    const assets = (await readdir(path.join(ROOT, "public", "editor"))).filter((f) => f.startsWith("main-") && f.endsWith(".js"));
    const asset = await app.request(`/editor/${assets[0]}`, { token: phu });
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect((await app.request("/editor/config.js", { token: phu })).headers.get("cache-control")).toBe("no-cache");
  });
});
