import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { APP_HOST, claimsFor, generateSigningKey, signToken, startApp, startCertsServer, uploadFile } from "./helpers.js";
import {
  orderElements, sanitizePresence, sceneFingerprint, shouldAccept, snapshotScene, validateLiveElement,
} from "../src/live.js";

const USERS = [{ name: "Phu Doan", email: "phu@example.com" }, { name: "Alex", email: "alex@example.com" }];
const ORIGIN = `https://${APP_HOST}`;
const LIVE_ENV = { LIVE_PERSIST_MS: "40", LIVE_AUTOSAVE_GRACE_MS: "250" };

const el = (id, version = 1, extra = {}) => ({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10, version, versionNonce: 100, ...extra });

describe("merge helpers (unit)", () => {
  test("higher version wins, ties go to the lower nonce", () => {
    expect(shouldAccept(undefined, el("a"))).toBe(true);
    expect(shouldAccept(el("a", 2), el("a", 3))).toBe(true);
    expect(shouldAccept(el("a", 3), el("a", 2))).toBe(false);
    expect(shouldAccept(el("a", 2, { versionNonce: 50 }), el("a", 2, { versionNonce: 10 }))).toBe(true);
    expect(shouldAccept(el("a", 2, { versionNonce: 10 }), el("a", 2, { versionNonce: 50 }))).toBe(false);
    expect(shouldAccept(el("a", 2), el("a", 2))).toBe(false);
  });

  test("element shape check", () => {
    expect(validateLiveElement(el("a"))).toBe(true);
    for (const bad of [null, [], {}, { id: "a", type: "rectangle" }, el("", 1), el("a", 1.5), el("a", -1), el("x".repeat(201)), { ...el("a"), versionNonce: "n" }]) {
      expect(validateLiveElement(bad)).toBe(false);
    }
  });

  test("z-order follows fractional indexes when every element has one", () => {
    const list = [el("b", 1, { index: "a2" }), el("a", 1, { index: "a0" }), el("c", 1, { index: "a1" })];
    expect(orderElements(list).map((e) => e.id)).toEqual(["a", "c", "b"]);
    expect(orderElements([el("b"), el("a", 1, { index: "a0" })]).map((e) => e.id)).toEqual(["b", "a"]);
  });

  test("fingerprint ignores bookkeeping but sees visible changes", () => {
    const base = sceneFingerprint([el("a"), el("b")], { viewBackgroundColor: "#fff" });
    expect(sceneFingerprint([el("b", 7, { versionNonce: 3, index: "a5", seed: 9 }), el("a", 4)], { viewBackgroundColor: "#fff" })).toBe(base);
    expect(sceneFingerprint([el("a"), el("b"), el("c", 1, { isDeleted: true })], { viewBackgroundColor: "#fff" })).toBe(base);
    expect(sceneFingerprint([el("a", 1, { x: 5 }), el("b")], { viewBackgroundColor: "#fff" })).not.toBe(base);
    expect(sceneFingerprint([el("a"), el("b")], { viewBackgroundColor: "#000" })).not.toBe(base);
    expect(sceneFingerprint([el("a")], { viewBackgroundColor: "#fff" })).not.toBe(base);
  });

  test("snapshots drop tombstones and unused files", () => {
    const scene = snapshotScene({
      elements: [el("img", 1, { type: "image", fileId: "f1" }), el("gone", 2, { isDeleted: true, type: "image", fileId: "f2" })],
      appState: { viewBackgroundColor: "#fff" },
      files: { f1: { id: "f1", dataURL: "data:x" }, f2: { id: "f2", dataURL: "data:y" } },
    });
    expect(scene.elements.map((e) => e.id)).toEqual(["img"]);
    expect(Object.keys(scene.files)).toEqual(["f1"]);
    expect(scene.type).toBe("excalidraw");
  });

  test("presence keeps only what editors render", () => {
    expect(sanitizePresence({ pointer: { x: 1, y: 2, tool: "laser", extra: 1 }, button: "down", name: "spoof" }))
      .toEqual({ pointer: { x: 1, y: 2, tool: "laser" }, button: "down" });
    expect(sanitizePresence({ selectedElementIds: { a: true, b: false } })).toEqual({ selectedElementIds: { a: true } });
    expect(sanitizePresence({ pointer: { x: "1", y: 2 }, button: "sideways" })).toBeNull();
    expect(sanitizePresence(null)).toBeNull();
  });
});

describe("live editing over WebSocket", () => {
  let key;
  let certs;
  let app;
  let phu;
  let alex;
  const sockets = [];

  beforeAll(async () => {
    key = await generateSigningKey("key-1");
    certs = startCertsServer([key]);
  });
  afterAll(() => certs.stop());
  afterEach(async () => {
    for (const client of sockets.splice(0)) client.close();
    if (app) await app.stop();
    app = null;
  });

  async function start(options = {}) {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain, env: LIVE_ENV, ...options });
    phu = await signToken(key, claimsFor("phu@example.com", certs.teamDomain));
    alex = await signToken(key, claimsFor("alex@example.com", certs.teamDomain));
  }

  function api(method, pathname, body, { token = phu } = {}) {
    return app.request(pathname, {
      method, token, origin: ORIGIN,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function newDrawing(title = "Board") {
    const response = await api("POST", "/api/drawings", { title, categoryId: "ai" });
    expect(response.status).toBe(201);
    return (await response.json()).slide;
  }

  const versions = async (slideId) => (await api("GET", `/api/slides/${slideId}/versions`)).json();
  const versionContent = async (slideId, version) => (await api("GET", `/api/slides/${slideId}/versions/${version}`)).json();

  /** A test client: queues every message; next(type) waits for the next unread one of that type. */
  function connect(slideId, { token = phu, origin = ORIGIN } = {}) {
    const url = `${app.baseUrl.replace("http", "ws")}/api/slides/${slideId}/live`;
    const ws = new WebSocket(url, { headers: { host: APP_HOST, origin, "cf-access-jwt-assertion": token } });
    const inbox = [];
    let wake = () => {};
    ws.onmessage = (event) => {
      inbox.push(JSON.parse(event.data));
      wake();
    };
    const closed = new Promise((resolve) => { ws.onclose = (event) => { resolve(event.code); wake(); }; });
    const client = {
      ws,
      inbox,
      closed,
      send: (message) => ws.send(JSON.stringify(message)),
      close: () => { try { ws.close(); } catch {} },
      async next(type, timeout = 3000) {
        const deadline = Date.now() + timeout;
        for (;;) {
          const index = inbox.findIndex((message) => message.type === type);
          if (index >= 0) return inbox.splice(index, 1)[0];
          const left = deadline - Date.now();
          if (left <= 0) throw new Error(`no "${type}" message (got: ${inbox.map((m) => m.type).join(", ") || "nothing"})`);
          await Promise.race([new Promise((resolve) => { wake = resolve; }), Bun.sleep(Math.min(left, 50))]);
        }
      },
      /** Resolves after the server has handled everything sent before (messages on one socket stay in order). */
      async roundTrip() {
        const id = Math.random().toString(36).slice(2);
        client.send({ type: "ping", id });
        for (;;) {
          const pong = await client.next("pong");
          if (pong.id === id) return;
        }
      },
    };
    sockets.push(client);
    return client;
  }

  function upgradeRequest(slideId, { token = phu, origin = ORIGIN } = {}) {
    return app.request(`/api/slides/${slideId}/live`, {
      token, origin,
      headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" },
    });
  }

  test("the handshake needs Access, the app origin and a live drawing", async () => {
    await start();
    const slide = await newDrawing();
    expect((await upgradeRequest(slide.id, { token: null })).status).toBe(401);
    expect((await upgradeRequest(slide.id, { origin: "https://evil.example" })).status).toBe(403);
    expect((await upgradeRequest(slide.id, { origin: null })).status).toBe(403);
    expect((await upgradeRequest("no-such-drawing")).status).toBe(404);

    const deck = await uploadFile(app, phu, { name: "deck.pdf", content: "%PDF-1.4", categoryId: "ai" });
    expect((await upgradeRequest((await deck.json()).slide.id)).status).toBe(400);

    await api("DELETE", `/api/slides/${slide.id}`);
    expect((await upgradeRequest(slide.id)).status).toBe(404);
  });

  test("edits reach the other people in the room, merged per element", async () => {
    await start();
    const slide = await newDrawing();
    const a = connect(slide.id);
    const initA = await a.next("init");
    expect(initA).toMatchObject({ epoch: 1, elements: [], baseVersion: 1, editedSinceVersion: false, peers: [], you: { name: "Phu Doan" } });

    const b = connect(slide.id, { token: alex });
    const initB = await b.next("init");
    expect(initB.peers).toEqual([{ socketId: initA.you.socketId, userId: initA.you.userId, name: "Phu Doan", presence: null }]);
    expect(await a.next("peer-joined")).toMatchObject({ socketId: initB.you.socketId, name: "Alex" });

    a.send({ type: "update", epoch: 1, elements: [el("r1", 1)] });
    const update = await b.next("update");
    expect(update).toMatchObject({ epoch: 1, from: initA.you.socketId, elements: [el("r1", 1)] });

    // Stale (lower version), invalid and wrong-epoch elements are not relayed.
    b.send({ type: "update", epoch: 1, elements: [el("r1", 3, { x: 50 })] });
    expect((await a.next("update")).elements[0]).toMatchObject({ id: "r1", version: 3, x: 50 });
    a.send({ type: "update", epoch: 1, elements: [el("r1", 2, { x: 999 }), { id: "bad" }] });
    a.send({ type: "update", epoch: 0, elements: [el("old", 1)] });
    await a.roundTrip();
    await b.roundTrip();
    expect(b.inbox.filter((m) => m.type === "update")).toEqual([]);
    expect(a.inbox.filter((m) => m.type === "update")).toEqual([]); // no echo of one's own edits

    // A late joiner gets the merged state.
    const c = connect(slide.id);
    const initC = await c.next("init");
    expect(initC.elements).toEqual([el("r1", 3, { x: 50 })]);
    expect(initC.peers.map((peer) => peer.name).sort()).toEqual(["Alex", "Phu Doan"]);

    b.close();
    expect(await a.next("peer-left")).toEqual({ type: "peer-left", socketId: initB.you.socketId });
  });

  test("presence is relayed, sanitized and part of the peer list", async () => {
    await start();
    const slide = await newDrawing();
    const a = connect(slide.id);
    const { you } = await a.next("init");
    const b = connect(slide.id, { token: alex });
    await b.next("init");
    a.send({ type: "presence", pointer: { x: 10, y: 20, tool: "pointer" }, button: "up", username: "spoofed" });
    expect(await b.next("presence")).toEqual({ type: "presence", socketId: you.socketId, pointer: { x: 10, y: 20, tool: "pointer" }, button: "up" });
    await a.roundTrip();
    const c = connect(slide.id);
    const init = await c.next("init");
    expect(init.peers.find((peer) => peer.socketId === you.socketId).presence).toEqual({ pointer: { x: 10, y: 20, tool: "pointer" }, button: "up" });
  });

  test("background color syncs and counts as an edit", async () => {
    await start();
    const slide = await newDrawing();
    const a = connect(slide.id);
    await a.next("init");
    const b = connect(slide.id, { token: alex });
    await b.next("init");
    a.send({ type: "update", epoch: 1, elements: [], viewBackgroundColor: "#ffc9c9" });
    expect(await b.next("update")).toMatchObject({ elements: [], viewBackgroundColor: "#ffc9c9" });
    expect(await b.next("status")).toEqual({ type: "status", editedSinceVersion: true });
  });

  test("Save version snapshots the live copy for everyone", async () => {
    await start();
    const slide = await newDrawing();
    const a = connect(slide.id);
    await a.next("init");
    const b = connect(slide.id, { token: alex });
    await b.next("init");

    let response = await api("POST", `/api/slides/${slide.id}/versions`, { description: "nothing yet" });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("no_changes");

    a.send({ type: "update", epoch: 1, elements: [el("keep", 1), el("drop", 1)] });
    a.send({ type: "update", epoch: 1, elements: [el("drop", 2, { isDeleted: true })] });
    await a.roundTrip();
    expect(await b.next("status")).toEqual({ type: "status", editedSinceVersion: true });

    response = await api("POST", `/api/slides/${slide.id}/versions`, { description: "Boxes" }, { token: alex });
    expect(response.status).toBe(201);
    expect((await response.json()).currentVersion).toBe(2);
    for (const client of [a, b]) {
      expect(await client.next("version-saved")).toMatchObject({ currentVersion: 2, editedSinceVersion: false, version: { version: 2, description: "Boxes", authorName: "Alex" } });
    }
    const saved = await versionContent(slide.id, 2);
    expect(saved.elements.map((e) => e.id)).toEqual(["keep"]);

    // Saving again without changes is refused; a version bump alone is not a change.
    a.send({ type: "update", epoch: 1, elements: [el("keep", 5)] });
    await a.roundTrip();
    response = await api("POST", `/api/slides/${slide.id}/versions`, { description: "again" });
    expect(response.status).toBe(409);
  });

  test("the live copy survives a restart", async () => {
    await start();
    const slide = await newDrawing();
    const a = connect(slide.id);
    await a.next("init");
    a.send({ type: "update", epoch: 1, elements: [el("r1", 4, { x: 7 })] });
    await a.roundTrip();
    await Bun.sleep(200); // past LIVE_PERSIST_MS
    const dir = app.dir;
    const livePath = path.join(dir, "uploads", "ai", slide.id, "live.excalidraw");
    expect(existsSync(livePath)).toBe(true);
    expect(JSON.parse(readFileSync(livePath, "utf8")).live).toMatchObject({ epoch: 1, baseVersion: 1 });
    a.close();
    await app.stop({ keepDir: true });

    // Long grace so the restarted server does not autosave before we look.
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain, tempDir: dir, env: { ...LIVE_ENV, LIVE_AUTOSAVE_GRACE_MS: "60000" } });
    const b = connect(slide.id);
    const init = await b.next("init");
    expect(init.elements).toEqual([el("r1", 4, { x: 7 })]);
    expect(init.editedSinceVersion).toBe(true);
    expect((await versions(slide.id)).currentVersion).toBe(1);
  });

  test("restoring keeps unsaved live edits as a version, then resets everyone", async () => {
    await start();
    const slide = await newDrawing();
    const a = connect(slide.id);
    await a.next("init");
    const b = connect(slide.id, { token: alex });
    await b.next("init");
    a.send({ type: "update", epoch: 1, elements: [el("v2box", 1)] });
    await a.roundTrip();
    expect((await api("POST", `/api/slides/${slide.id}/versions`, { description: "v2" })).status).toBe(201);
    a.send({ type: "update", epoch: 1, elements: [el("unsaved", 1)] });
    await a.roundTrip();

    const response = await api("POST", `/api/slides/${slide.id}/versions/1/restore`, {}, { token: alex });
    expect(response.status).toBe(201);
    expect((await response.json()).currentVersion).toBe(4);
    const list = (await versions(slide.id)).versions;
    expect(list.slice(0, 2).map((v) => [v.version, v.description, v.authorName])).toEqual([
      [4, "Restored v1", "Alex"],
      [3, "Unsaved live edits (kept before restoring v1)", "Phu Doan"],
    ]);
    expect((await versionContent(slide.id, 3)).elements.map((e) => e.id).sort()).toEqual(["unsaved", "v2box"]);

    for (const client of [a, b]) {
      expect(await client.next("reset")).toMatchObject({ epoch: 2, elements: [], baseVersion: 4, editedSinceVersion: false, reason: "restored", by: "Alex" });
    }
    // An update that was still on its way from before the restore is dropped.
    a.send({ type: "update", epoch: 1, elements: [el("ghost", 9)] });
    await a.roundTrip();
    const c = connect(slide.id);
    expect((await c.next("init")).elements).toEqual([]);
  });

  test("an API save with a whole scene replaces the live copy", async () => {
    await start();
    const slide = await newDrawing();
    const a = connect(slide.id);
    await a.next("init");
    const scene = { type: "excalidraw", version: 2, source: "test", elements: [el("api", 1)], appState: {}, files: {} };
    const response = await api("POST", `/api/slides/${slide.id}/versions`, { baseVersion: 1, description: "from API", scene });
    expect(response.status).toBe(201);
    expect(await a.next("reset")).toMatchObject({ epoch: 2, baseVersion: 2, elements: [el("api", 1)], reason: "saved" });
  });

  test("when the last person leaves, edits become an autosave version", async () => {
    await start();
    const slide = await newDrawing();
    const a = connect(slide.id, { token: alex });
    await a.next("init");
    a.send({ type: "update", epoch: 1, elements: [el("r1", 1)] });
    await a.roundTrip();
    a.close();
    await a.closed;

    // Back within the grace period: no autosave yet.
    const b = connect(slide.id);
    await b.next("init");
    await Bun.sleep(400);
    expect((await versions(slide.id)).currentVersion).toBe(1);
    b.close();
    await b.closed;

    await Bun.sleep(700);
    const list = await versions(slide.id);
    expect(list.currentVersion).toBe(2);
    expect(list.versions[0]).toMatchObject({ version: 2, description: "Autosave (live edits)", authorName: "Alex" });
    expect((await versionContent(slide.id, 2)).elements.map((e) => e.id)).toEqual(["r1"]);

    // Nothing changed since: leaving again makes no new version.
    const c = connect(slide.id);
    expect(await c.next("init")).toMatchObject({ baseVersion: 2, editedSinceVersion: false });
    c.close();
    await c.closed;
    await Bun.sleep(700);
    expect((await versions(slide.id)).currentVersion).toBe(2);
  });

  test("images go over HTTP and are announced to the room", async () => {
    await start();
    const slide = await newDrawing();
    const a = connect(slide.id);
    await a.next("init");
    const file = { mimeType: "image/png", dataURL: "data:image/png;base64,iVBORw0KGgo=", created: 1 };
    const url = `/api/slides/${slide.id}/live/files/abc123`;
    expect((await api("GET", url)).status).toBe(404);
    expect((await api("PUT", url, file)).status).toBe(201);
    expect(await a.next("file-added")).toEqual({ type: "file-added", id: "abc123" });
    expect((await api("PUT", url, file)).status).toBe(200);
    expect(await (await api("GET", url)).json()).toEqual({ id: "abc123", ...file });
    expect((await api("PUT", `/api/slides/${slide.id}/live/files/bad.id`, file)).status).toBe(400);
    expect((await api("PUT", `/api/slides/${slide.id}/live/files/xyz`, { mimeType: "image/png", dataURL: "javascript:1" })).status).toBe(400);

    a.send({ type: "update", epoch: 1, elements: [el("img", 1, { type: "image", fileId: "abc123" })] });
    await a.roundTrip();
    expect((await api("POST", `/api/slides/${slide.id}/versions`, { description: "image" })).status).toBe(201);
    expect(Object.keys((await versionContent(slide.id, 2)).files)).toEqual(["abc123"]);
    const fresh = connect(slide.id);
    expect((await fresh.next("init")).fileIds).toEqual(["abc123"]);
  });

  test("deleting the drawing closes the room", async () => {
    await start();
    const slide = await newDrawing();
    const a = connect(slide.id);
    await a.next("init");
    expect((await api("DELETE", `/api/slides/${slide.id}`)).status).toBe(200);
    expect(await a.next("deleted")).toEqual({ type: "deleted" });
    expect(await a.closed).toBe(4410);
  });

  test("the hub list shows live edits as the last update", async () => {
    await start();
    const slide = await newDrawing();
    const before = (await (await api("GET", "/api/slides")).json()).slides.find((s) => s.id === slide.id).updatedAt;
    await Bun.sleep(1100); // SQLite timestamps have one-second resolution
    const a = connect(slide.id);
    await a.next("init");
    a.send({ type: "update", epoch: 1, elements: [el("r1", 1)] });
    await a.roundTrip();
    await Bun.sleep(200);
    const after = (await (await api("GET", "/api/slides")).json()).slides.find((s) => s.id === slide.id).updatedAt;
    expect(after > before).toBe(true);
  });
});
