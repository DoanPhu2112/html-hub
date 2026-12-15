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
    // The startup member sync talks to Penpot; wait for it so it is not counted below.
    const deadline = Date.now() + 3000;
    while (!penpot.state.calls.some((call) => call.name === "get-team-members") && Date.now() < deadline) await Bun.sleep(20);
    await Bun.sleep(50);
    const before = penpot.state.calls.length;
    expect((await createDesign("Login", "no-such-category")).status).toBe(400);
    expect((await createDesign("  ")).status).toBe(400);
    expect(penpot.state.calls.length).toBe(before);
  });

  test("GET /api/slides/:id → isDesign true, url /design/<id>", async () => {
    await start();
    const { body } = await createDesign();
    const response = await api("GET", `/api/slides/${body.slide.id}`);
    expect((await response.json()).slide).toMatchObject({ isDesign: true, isDrawing: false, url: `/design/${body.slide.id}` });
  });
});

async function designWithFile(title = "Login screen") {
  const { body } = await createDesign(title);
  const [row] = dbRows("SELECT penpot_file_id AS fileId FROM slides WHERE id = $id", { $id: body.slide.id });
  return { slide: body.slide, fileId: row.fileId };
}

const saveVersion = (slideId, description = "Header done") => api("POST", `/api/slides/${slideId}/versions`, { description });
const restore = (slideId, version) => api("POST", `/api/slides/${slideId}/versions/${version}/restore`, {});
const currentFileId = (slideId) => dbRows("SELECT penpot_file_id AS fileId FROM slides WHERE id = $id", { $id: slideId })[0].fileId;

describe("design versions", () => {
  test("save after an edit → 201 version 2, file v2.penpot, penpot_revn is the new revision", async () => {
    await start();
    const { slide, fileId } = await designWithFile();
    penpot.bumpRevision(fileId, "header");
    const response = await saveVersion(slide.id);
    expect(response.status).toBe(201);
    expect((await response.json()).currentVersion).toBe(2);
    const v2 = path.join(app.dir, "uploads", "ai", slide.id, "v2.penpot");
    expect(JSON.parse(readFileSync(v2, "utf8")).payload).toBe("header");
    expect(dbRows("SELECT penpot_revn AS revn FROM slide_versions WHERE slide_id = $id AND version = 2", { $id: slide.id })[0].revn).toBe(1);
    expect(dbRows("SELECT penpot_revn AS revn FROM slides WHERE id = $id", { $id: slide.id })[0].revn).toBe(1);
  });

  test("save with an unchanged revision → 409 no_changes, although every export differs byte for byte", async () => {
    await start();
    const { slide } = await designWithFile();
    const response = await saveVersion(slide.id);
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("no_changes");
  });

  test("save with an empty description → 400 'Describe what you changed'", async () => {
    await start();
    const { slide, fileId } = await designWithFile();
    penpot.bumpRevision(fileId);
    const response = await saveVersion(slide.id, " ");
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Describe what you changed");
  });

  test("save when Penpot is down → 502 penpot_unavailable, current_version unchanged, no v2.penpot", async () => {
    await start();
    const { slide, fileId } = await designWithFile();
    penpot.bumpRevision(fileId);
    penpot.failNext(null); // get-file-stats
    penpot.failNext(503); // export-binfile
    const response = await saveVersion(slide.id);
    expect(response.status).toBe(502);
    expect((await response.json()).code).toBe("penpot_unavailable");
    expect(dbRows("SELECT current_version AS v FROM slides WHERE id = $id", { $id: slide.id })[0].v).toBe(1);
    expect(existsSync(path.join(app.dir, "uploads", "ai", slide.id, "v2.penpot"))).toBe(false);
  });

  test("two saves at once give one new version", async () => {
    await start();
    const { slide, fileId } = await designWithFile();
    penpot.bumpRevision(fileId);
    const statuses = (await Promise.all([saveVersion(slide.id), saveVersion(slide.id)])).map((response) => response.status).sort();
    expect(statuses).toEqual([201, 409]);
  });

  test("version list works for designs", async () => {
    await start();
    const { slide } = await designWithFile();
    const response = await api("GET", `/api/slides/${slide.id}/versions`);
    expect(response.status).toBe(200);
    expect((await response.json()).versions.map((v) => v.description)).toEqual(["Created"]);
  });

  test("restore v1 → v1.penpot imported as a new Penpot file, the slide points at it, the old file is archived, version 'Restored v1'", async () => {
    await start();
    const { slide, fileId } = await designWithFile();
    penpot.bumpRevision(fileId, "header");
    expect((await saveVersion(slide.id)).status).toBe(201);
    const response = await restore(slide.id, 1);
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.currentVersion).toBe(3);
    const newFileId = currentFileId(slide.id);
    expect(body.penpotFileId).toBe(newFileId);
    expect(newFileId).not.toBe(fileId);
    expect(penpot.state.files.get(newFileId).payload).toBe("empty:Login screen");
    const archive = dbRows("SELECT project_id AS projectId FROM penpot_projects WHERE category_id = '__archive'")[0];
    expect(penpot.state.files.get(fileId).projectId).toBe(archive.projectId);
    const versions = dbRows("SELECT version, description FROM slide_versions WHERE slide_id = $id ORDER BY version", { $id: slide.id });
    expect(versions.at(-1)).toEqual({ version: 3, description: "Restored v1" });
  });

  test("restore keeps unsaved Penpot edits as a version first", async () => {
    await start();
    const { slide, fileId } = await designWithFile();
    penpot.bumpRevision(fileId, "unsaved work");
    expect((await restore(slide.id, 1)).status).toBe(201);
    const versions = dbRows("SELECT version, description FROM slide_versions WHERE slide_id = $id ORDER BY version", { $id: slide.id });
    expect(versions.map((v) => v.description)).toEqual(["Created", "Unsaved edits (kept before restoring v1)", "Restored v1"]);
    expect(JSON.parse(readFileSync(path.join(app.dir, "uploads", "ai", slide.id, "v2.penpot"), "utf8")).payload).toBe("unsaved work");
  });

  test("restore when the import fails → 502, the slide still points at the old file, no new version", async () => {
    await start();
    const { slide, fileId } = await designWithFile();
    penpot.failNext(null); // get-file-stats (unchanged)
    penpot.failNext(500); // import-binfile
    const response = await restore(slide.id, 1);
    expect(response.status).toBe(502);
    expect(currentFileId(slide.id)).toBe(fileId);
    expect(dbRows("SELECT current_version AS v FROM slides WHERE id = $id", { $id: slide.id })[0].v).toBe(1);
  });

  test("version download of a design → the .penpot bytes as an attachment", async () => {
    await start();
    const { slide } = await designWithFile();
    const response = await api("GET", `/api/slides/${slide.id}/versions/1?download=1`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain("Login screen-v1.penpot");
    expect(JSON.parse(await response.text()).payload).toBe("empty:Login screen");
  });

  test("files host download of a design → latest .penpot as an attachment", async () => {
    await start();
    const { slide } = await designWithFile();
    const response = await app.request(`/${slide.id}`, { host: "files.test", token: phu });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;.*Login screen\.penpot/);
  });
});

const openSession = (slideId, token = phu) => api("POST", `/api/slides/${slideId}/design-session`, {}, { token });
const memberEmails = () => penpot.state.members.map((member) => member.email).sort();

describe("deleting designs and Penpot membership", () => {
  test("delete a design → its Penpot file moves to Archive, the slide is soft-deleted", async () => {
    await start();
    const { slide, fileId } = await designWithFile();
    const response = await api("DELETE", `/api/slides/${slide.id}`);
    expect(response.status).toBe(200);
    const archive = dbRows("SELECT project_id AS projectId FROM penpot_projects WHERE category_id = '__archive'")[0];
    expect(penpot.state.files.get(fileId).projectId).toBe(archive.projectId);
    expect(dbRows("SELECT deleted_at AS deletedAt FROM slides WHERE id = $id", { $id: slide.id })[0].deletedAt).not.toBeNull();
  });

  test("delete when Penpot cannot move the file → 502, the slide is not deleted", async () => {
    await start();
    const { slide } = await designWithFile();
    penpot.failNext(null); // create-project (Archive)
    penpot.failNext(500); // move-files
    const response = await api("DELETE", `/api/slides/${slide.id}`);
    expect(response.status).toBe(502);
    expect(dbRows("SELECT deleted_at AS deletedAt FROM slides WHERE id = $id", { $id: slide.id })[0].deletedAt).toBeNull();
  });

  test("design-session for a deleted design → 404", async () => {
    await start();
    const { slide } = await designWithFile();
    expect((await api("DELETE", `/api/slides/${slide.id}`)).status).toBe(200);
    expect((await openSession(slide.id)).status).toBe(404);
  });

  test("design-session for a file that is not a design → 404", async () => {
    await start();
    const response = await api("POST", "/api/drawings", { title: "Board", categoryId: "ai" });
    const { slide } = await response.json();
    expect((await openSession(slide.id)).status).toBe(404);
  });

  test("design-session returns the Penpot workspace URL of the file", async () => {
    await start();
    const { slide, fileId } = await designWithFile();
    penpot.addProfile("phu@example.com");
    const response = await openSession(slide.id);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.penpotFileId).toBe(fileId);
    expect(body.workspaceUrl).toBe(`https://${PENPOT_HOST}/?screen=workspace&team-id=${penpot.state.teamId}&file-id=${fileId}&wasm=true`);
    expect(body.member).toBe(true);
  });

  test("design-session adds the user's first email as editor once; a second call adds nothing", async () => {
    await start();
    const { slide } = await designWithFile();
    penpot.addProfile("phu@example.com");
    await openSession(slide.id);
    await openSession(slide.id);
    expect(penpot.state.members.filter((member) => member.email === "phu@example.com")).toEqual([expect.objectContaining({ role: "editor" })]);
    expect(penpot.state.calls.filter((call) => call.name === "create-team-invitations").length).toBe(1);
  });

  test("a user signed in with their second email still gets their first email added", async () => {
    await start();
    const { slide } = await designWithFile();
    penpot.addProfile("phu@example.com");
    const second = await signToken(key, claimsFor("phu@work.example.com", certs.teamDomain));
    expect((await openSession(slide.id, second)).status).toBe(200);
    expect(memberEmails()).toContain("phu@example.com");
    expect(memberEmails()).not.toContain("phu@work.example.com");
  });

  test("someone who never signed in to Penpot gets member false (the page asks them to sign in to Penpot first)", async () => {
    await start();
    const { slide } = await designWithFile();
    const body = await (await openSession(slide.id, alex)).json();
    expect(body.member).toBe(false);
  });

  test("startup sync removes members who are no longer in users.json and keeps the service account", async () => {
    const formerId = penpot.addProfile("former@example.com");
    penpot.state.members.push({ id: formerId, email: "former@example.com", role: "editor" });
    const alexId = penpot.addProfile("alex@example.com");
    penpot.state.members.push({ id: alexId, email: "alex@example.com", role: "editor" });
    await start();
    const deadline = Date.now() + 3000;
    while (memberEmails().includes("former@example.com") && Date.now() < deadline) await Bun.sleep(50);
    expect(memberEmails()).toEqual(["alex@example.com", "service@hub.test"]);
  });

  test("Penpot down at startup → logged, the server still starts", async () => {
    penpot.failNext(500);
    await start();
    expect((await me()).designsEnabled).toBe(true);
    const deadline = Date.now() + 3000;
    while (!app.output.includes("member sync failed") && Date.now() < deadline) await Bun.sleep(50);
    expect(app.output).toContain("member sync failed");
  });
});

const FAST = { PENPOT_LEAVE_GRACE_MS: "200", PENPOT_AUTOSAVE_MS: "1000", PENPOT_TAB_TIMEOUT_MS: "300" };
const presence = (slideId, tabId, body = {}, token = phu) => api("POST", `/api/slides/${slideId}/presence`, { tabId, ...body }, { token });
const versionRows = (slideId) => dbRows(`
  SELECT v.version, v.description, u.name AS author FROM slide_versions v JOIN users u ON u.id = v.author_user_id
  WHERE v.slide_id = $id ORDER BY v.version`, { $id: slideId });

/**
 * Heartbeats every 100 ms. Requests are never left unhandled: errors are swallowed and stop() waits for the
 * last one, so stopping the app afterwards cannot cut a request mid-flight (unhandled ECONNRESET).
 */
function keepPresent(slideId, tabId) {
  const inFlight = new Set();
  const timer = setInterval(() => {
    const request = presence(slideId, tabId).catch(() => {});
    inFlight.add(request);
    request.finally(() => inFlight.delete(request));
  }, 100);
  return {
    async stop() {
      clearInterval(timer);
      await Promise.all([...inFlight]);
    },
  };
}

async function waitFor(check, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await Bun.sleep(25);
  }
  return false;
}

describe("design presence and autosave", () => {
  test("last tab leaves after an edit → after the grace period an 'Autosave' version credited to that person", async () => {
    await start(penpotEnv(FAST));
    const { slide, fileId } = await designWithFile();
    expect((await presence(slide.id, "tab-alex", {}, alex)).status).toBe(200);
    penpot.bumpRevision(fileId);
    await presence(slide.id, "tab-alex", { leaving: true }, alex);
    expect(await waitFor(() => versionRows(slide.id).length === 2)).toBe(true);
    expect(versionRows(slide.id)[1]).toEqual({ version: 2, description: "Autosave", author: "Alex" });
  });

  test("last tab leaves without edits → no version", async () => {
    await start(penpotEnv(FAST));
    const { slide } = await designWithFile();
    await presence(slide.id, "tab-1");
    await presence(slide.id, "tab-1", { leaving: true });
    await Bun.sleep(600);
    expect(versionRows(slide.id).length).toBe(1);
  });

  test("someone rejoins within the grace period → no autosave", async () => {
    await start(penpotEnv({ ...FAST, PENPOT_LEAVE_GRACE_MS: "500" }));
    const { slide, fileId } = await designWithFile();
    await presence(slide.id, "tab-1");
    penpot.bumpRevision(fileId);
    await presence(slide.id, "tab-1", { leaving: true });
    await Bun.sleep(150);
    await presence(slide.id, "tab-2"); // a reload
    await Bun.sleep(700);
    expect(versionRows(slide.id).length).toBe(1);
  });

  test("a tab that stops sending heartbeats counts as gone after the timeout, then autosave", async () => {
    await start(penpotEnv(FAST));
    const { slide, fileId } = await designWithFile();
    await presence(slide.id, "tab-1");
    penpot.bumpRevision(fileId);
    expect(await waitFor(() => versionRows(slide.id).length === 2)).toBe(true);
    expect(versionRows(slide.id)[1].description).toBe("Autosave");
  });

  test("an open design with edits is autosaved periodically; a design nobody has open is not exported", async () => {
    await start(penpotEnv({ ...FAST, PENPOT_TAB_TIMEOUT_MS: "5000" }));
    const open = await designWithFile("Open one");
    const closed = await designWithFile("Closed one");
    penpot.bumpRevision(open.fileId);
    penpot.bumpRevision(closed.fileId);
    const keepAlive = keepPresent(open.slide.id, "tab-1");
    try {
      expect(await waitFor(() => versionRows(open.slide.id).length === 2, 2500)).toBe(true);
    } finally {
      await keepAlive.stop();
    }
    expect(versionRows(closed.slide.id).length).toBe(1);
  });

  test("presence lists the other people who have the design open", async () => {
    await start(penpotEnv({ ...FAST, PENPOT_TAB_TIMEOUT_MS: "5000" }));
    const { slide } = await designWithFile();
    await presence(slide.id, "tab-alex", {}, alex);
    const body = await (await presence(slide.id, "tab-phu")).json();
    expect(body.others).toEqual(["Alex"]);
  });

  test("after another person's restore, presence returns the new penpotFileId", async () => {
    await start(penpotEnv({ ...FAST, PENPOT_TAB_TIMEOUT_MS: "5000" }));
    const { slide, fileId } = await designWithFile();
    expect((await (await presence(slide.id, "tab-phu")).json()).penpotFileId).toBe(fileId);
    expect((await restore(slide.id, 1)).status).toBe(201);
    const body = await (await presence(slide.id, "tab-phu")).json();
    expect(body.penpotFileId).toBe(currentFileId(slide.id));
    expect(body.penpotFileId).not.toBe(fileId);
  });

  test("presence for a deleted design or with a bad tab id → 404 / 400", async () => {
    await start(penpotEnv(FAST));
    const { slide } = await designWithFile();
    expect((await presence(slide.id, "bad tab id!")).status).toBe(400);
    await api("DELETE", `/api/slides/${slide.id}`);
    expect((await presence(slide.id, "tab-1")).status).toBe(404);
  });

  test("Penpot down during an autosave → logged, retried on a later tick, no partial version", async () => {
    await start(penpotEnv(FAST));
    const { slide, fileId } = await designWithFile();
    await presence(slide.id, "tab-1");
    penpot.bumpRevision(fileId);
    penpot.failNext(500);
    await presence(slide.id, "tab-1", { leaving: true });
    expect(await waitFor(() => app.output.includes("autosave failed"))).toBe(true);
    expect(await waitFor(() => versionRows(slide.id).length === 2)).toBe(true);
    expect(versionRows(slide.id).map((v) => v.version)).toEqual([1, 2]);
  });
});

describe("design page", () => {
  const built = existsSync(path.join(import.meta.dir, "..", "public", "editor", "design.html"));

  test("GET /design/<id> → the page with a CSP that frames only the Penpot host (503 when the editor is not built)", async () => {
    await start();
    const { slide } = await designWithFile();
    const response = await app.request(`/design/${slide.id}`, { token: phu });
    if (!built) {
      expect(response.status).toBe(503);
      return;
    }
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy");
    expect(csp).toContain(`frame-src https://${PENPOT_HOST}`);
    expect(csp).not.toContain("frame-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain('<div id="root">');
  });

  test("GET /design/<id> when designs are disabled → 404", async () => {
    await start({});
    expect((await app.request("/design/some-design-id", { token: phu })).status).toBe(404);
  });

  test("GET /design/<bad id> → 404", async () => {
    await start();
    expect((await app.request("/design/..%2F..%2Fetc", { token: phu })).status).toBe(404);
  });
});

describe("penpot gate config", () => {
  test("gate.conf and hub-lock.js allow the exact same set of Penpot screens", () => {
    const gate = readFileSync(path.join(import.meta.dir, "..", "deploy", "penpot", "gate.conf"), "utf8");
    const lock = readFileSync(path.join(import.meta.dir, "..", "deploy", "penpot", "hub-lock.js"), "utf8");
    const gateBlock = gate.match(/map \$arg_screen \$penpot_screen_ok \{([\s\S]*?)\}/)?.[1] || "";
    const gateScreens = [...gateBlock.matchAll(/^\s*([a-z0-9-]+)\s+1;/gm)].map((m) => m[1]).sort();
    const lockBlock = lock.match(/var ALLOWED = \{([\s\S]*?)\};/)?.[1] || "";
    const lockScreens = [...lockBlock.matchAll(/"([a-z0-9-]+)"\s*:\s*1/g)].map((m) => m[1]).sort();
    expect(gateScreens.length).toBeGreaterThan(0);
    expect(lockScreens).toEqual(gateScreens);
    expect(lockScreens).toContain("workspace");
    expect(lockScreens).toContain("auth-login");
    expect(lock).toContain("penpot-gate:auth-login");
    expect(lock).toContain("penpot-gate:leave");
    expect(lock).toContain("hub-ui:right-panel");
    expect(lock).toContain("hub-right-panel-style");
  });

  test("gate.conf injects hub-ai-autoload.js and serves it, and compose mounts it", () => {
    const root = path.join(import.meta.dir, "..");
    const gate = readFileSync(path.join(root, "deploy", "penpot", "gate.conf"), "utf8");
    const compose = readFileSync(path.join(root, "docker-compose.yml"), "utf8");
    const autoload = readFileSync(path.join(root, "deploy", "penpot", "hub-ai-autoload.js"), "utf8");
    const filter = gate.match(/sub_filter '<\/head>' '([^']*)';/)?.[1] || "";
    expect(filter).toContain('<script src="/hub-lock.js" data-hub="${APP_ORIGIN}/"></script>');
    expect(filter).toContain('<script src="/hub-ai-autoload.js" data-hub="${APP_ORIGIN}/" data-manifest="${APP_ORIGIN}/penpot-plugin/manifest.json"></script>');
    expect(filter.endsWith("</head>")).toBe(true);
    const block = gate.match(/location = \/hub-ai-autoload\.js \{([\s\S]*?)\n {4}\}/)?.[1] || "";
    expect(block).toContain("root /usr/share/nginx/penpot-gate;");
    expect(block).toContain("default_type application/javascript;");
    expect(block).toContain('add_header Cache-Control "no-cache";');
    expect(block).toContain("frame-ancestors 'self' ${APP_ORIGIN}");
    expect(compose).toContain("./deploy/penpot/hub-ai-autoload.js:/usr/share/nginx/penpot-gate/hub-ai-autoload.js:ro");
    expect(() => new Function(autoload)).not.toThrow();
  });
});

describe("penpot plugin files", () => {
  const built = existsSync(path.join(import.meta.dir, "..", "public", "penpot-plugin", "plugin.js"));

  test("the manifest is public, CORS-limited to Penpot, and points at the hub's plugin code", async () => {
    await start();
    const res = await app.request("/penpot-plugin/manifest.json"); // no token
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(`https://${PENPOT_HOST}`);
    const manifest = await res.json();
    expect(manifest.name).toBe("HTML Hub AI");
    expect(manifest.code).toBe(`https://${APP_HOST}/penpot-plugin/plugin.js`);
    expect(manifest.permissions).toEqual(["content:read", "content:write", "library:read", "library:write"]);
  });

  test("the plugin UI can be framed by Penpot only; unknown names are 404", async () => {
    await start();
    const ui = await app.request("/penpot-plugin/ui.html");
    expect(ui.status).toBe(200);
    expect(ui.headers.get("x-frame-options")).toBeNull();
    const csp = ui.headers.get("content-security-policy");
    expect(csp).toContain(`frame-ancestors https://${PENPOT_HOST} 'self'`);
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'none'");
    expect((await app.request("/penpot-plugin/ui.js")).status).toBe(200);
    if (built) expect((await app.request("/penpot-plugin/plugin.js")).headers.get("access-control-allow-origin")).toBe(`https://${PENPOT_HOST}`);
    expect((await app.request("/penpot-plugin/other.js")).status).toBe(404);
    expect((await app.request("/penpot-plugin/..%2Fserver.js")).status).toBe(404);
  });

  test("no plugin files when designs are off", async () => {
    await start({});
    expect((await app.request("/penpot-plugin/manifest.json")).status).toBe(404);
  });
});

describe("AI previews block saves", () => {
  const AI_ENV = { CLAUDE_CODE_OAUTH_TOKEN: "test-token", AI_ALLOWED_EMAILS: "phu@example.com,alex@example.com" };
  const previews = (slideId, body, token = phu) => api("POST", `/api/slides/${slideId}/ai/previews`, body, { token });
  const listPreviews = (slideId, token = phu) => api("GET", `/api/slides/${slideId}/ai/previews`, undefined, { token });
  const decide = (slideId, messageId, applied) => api("PATCH", `/api/slides/${slideId}/ai/messages/${messageId}`, { applied });

  /** An assistant message with changes in a conversation of `email`'s user. */
  function seedMessage(slideId, email = "phu@example.com") {
    const db = new Database(path.join(app.dir, "data", "html-hub.sqlite"));
    try {
      const user = db.query("SELECT user_id AS id FROM user_emails WHERE email = $email").get({ $email: email })
        || db.query("SELECT id FROM users WHERE email = $email").get({ $email: email });
      const conversationId = `c-${Math.random().toString(36).slice(2)}`;
      db.query("INSERT INTO ai_conversations (id, slide_id, user_id, title) VALUES ($id, $slideId, $userId, 'chat')")
        .run({ $id: conversationId, $slideId: slideId, $userId: user.id });
      return db.query("INSERT INTO ai_messages (conversation_id, role, content, changes) VALUES ($id, 'assistant', 'done', '[]') RETURNING id")
        .get({ $id: conversationId }).id;
    } finally {
      db.close();
    }
  }

  test("save version is refused while a preview is open, allowed after it is discarded", async () => {
    await start(penpotEnv(AI_ENV));
    const { slide, fileId } = await designWithFile();
    const messageId = seedMessage(slide.id);
    expect((await previews(slide.id, { messageId, groupId: "g1", tabId: "tab-1" })).status).toBe(204);
    penpot.bumpRevision(fileId);
    const refused = await saveVersion(slide.id);
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("preview_open");
    expect((await decide(slide.id, messageId, false)).status).toBe(200);
    expect((await saveVersion(slide.id)).status).toBe(201);
  });

  test("autosave skips a design with an open preview", async () => {
    await start(penpotEnv({ ...FAST, ...AI_ENV, PENPOT_TAB_TIMEOUT_MS: "5000" }));
    const { slide, fileId } = await designWithFile();
    const messageId = seedMessage(slide.id);
    await previews(slide.id, { messageId, groupId: "g1", tabId: "tab-1" });
    penpot.bumpRevision(fileId);
    const keepAlive = keepPresent(slide.id, "tab-1");
    try {
      await Bun.sleep(1800);
      expect(versionRows(slide.id).length).toBe(1);
      await decide(slide.id, messageId, true);
      expect(await waitFor(() => versionRows(slide.id).length === 2, 2500)).toBe(true);
    } finally {
      await keepAlive.stop();
    }
  });

  test("previews list is per slide and only the caller's messages can be registered", async () => {
    await start(penpotEnv(AI_ENV));
    const a = await designWithFile("A");
    const b = await designWithFile("B");
    const mine = seedMessage(a.slide.id);
    const theirs = seedMessage(a.slide.id, "alex@example.com");
    expect((await previews(a.slide.id, { messageId: theirs, groupId: "g", tabId: "tab-1" })).status).toBe(404);
    expect((await previews(a.slide.id, { messageId: mine, groupId: "g" })).status).toBe(400); // no tab id
    expect((await previews(a.slide.id, { messageId: mine, groupId: "g", tabId: "bad tab!" })).status).toBe(400);
    expect((await previews(a.slide.id, { messageId: mine, groupId: "g", tabId: "tab-1" })).status).toBe(204);
    expect(await (await listPreviews(a.slide.id)).json()).toEqual({ open: [mine], abandoned: [] });
    expect(await (await listPreviews(b.slide.id)).json()).toEqual({ open: [], abandoned: [] });
  });

  const clearPreview = (slideId, messageId, token = phu) => api("DELETE", `/api/slides/${slideId}/ai/previews/${messageId}`, undefined, { token });
  const appliedOf = (messageId) => {
    const meta = dbRows("SELECT meta FROM ai_messages WHERE id = $id", { $id: messageId })[0].meta;
    return meta ? JSON.parse(meta).applied : undefined;
  };

  test("a preview whose tab timed out is abandoned: not listed as open, still blocks saves until any AI user clears it", async () => {
    await start(penpotEnv({ ...AI_ENV, PENPOT_TAB_TIMEOUT_MS: "300" }));
    const { slide, fileId } = await designWithFile();
    const messageId = seedMessage(slide.id);
    await presence(slide.id, "tab-1");
    expect((await previews(slide.id, { messageId, groupId: "g1", tabId: "tab-1" })).status).toBe(204);
    expect(await (await listPreviews(slide.id)).json()).toEqual({ open: [messageId], abandoned: [] });
    // A live preview cannot be cleared by anyone: its page still shows Apply/Discard.
    expect((await clearPreview(slide.id, messageId, alex)).status).toBe(409);

    // The tab is reloaded or closed without a beacon: no heartbeats any more.
    await Bun.sleep(500);
    expect(await (await listPreviews(slide.id)).json()).toEqual({ open: [], abandoned: [messageId] });
    penpot.bumpRevision(fileId);
    const refused = await saveVersion(slide.id);
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("preview_open");

    // Another person's page removed the group through its plugin, then clears the entry (not the author).
    expect((await clearPreview(slide.id, messageId, alex)).status).toBe(204);
    expect(appliedOf(messageId)).toBe(false);
    expect(await (await listPreviews(slide.id)).json()).toEqual({ open: [], abandoned: [] });
    expect((await clearPreview(slide.id, messageId, alex)).status).toBe(404);
    expect((await saveVersion(slide.id)).status).toBe(201);
  });

  test("a preview whose tab left (pagehide beacon) is abandoned at once", async () => {
    await start(penpotEnv(AI_ENV));
    const { slide } = await designWithFile();
    const messageId = seedMessage(slide.id);
    await presence(slide.id, "tab-1");
    await presence(slide.id, "tab-2");
    await previews(slide.id, { messageId, groupId: "g1", tabId: "tab-1" });
    await presence(slide.id, "tab-2", { leaving: true });
    expect(await (await listPreviews(slide.id)).json()).toEqual({ open: [messageId], abandoned: [] });
    await presence(slide.id, "tab-1", { leaving: true });
    expect(await (await listPreviews(slide.id)).json()).toEqual({ open: [], abandoned: [messageId] });
  });

  test("clearing an abandoned preview needs AI access to the slide", async () => {
    await start(penpotEnv({ ...AI_ENV, AI_ALLOWED_EMAILS: "phu@example.com" }));
    const { slide } = await designWithFile();
    const messageId = seedMessage(slide.id);
    await presence(slide.id, "tab-1");
    await previews(slide.id, { messageId, groupId: "g1", tabId: "tab-1" });
    await presence(slide.id, "tab-1", { leaving: true });
    expect((await clearPreview(slide.id, messageId, alex)).status).toBe(403);
    expect((await clearPreview(slide.id, messageId)).status).toBe(204);
  });
  test("restore is refused while a preview is open, works after it is discarded", async () => {
    await start(penpotEnv(AI_ENV));
    const { slide, fileId } = await designWithFile();
    penpot.bumpRevision(fileId, "edit");
    expect((await saveVersion(slide.id)).status).toBe(201);
    const messageId = seedMessage(slide.id);
    expect((await previews(slide.id, { messageId, groupId: "g1", tabId: "tab-1" })).status).toBe(204);
    penpot.bumpRevision(currentFileId(slide.id), "preview shapes");
    const refused = await restore(slide.id, 1);
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("preview_open");
    expect(versionRows(slide.id).length).toBe(2);
    expect(currentFileId(slide.id)).toBe(fileId);
    expect((await decide(slide.id, messageId, false)).status).toBe(200);
    expect((await restore(slide.id, 1)).status).toBe(201);
  });
});
