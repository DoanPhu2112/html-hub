// Excalidraw tools of the remote MCP server: the server-side converter, then /mcp with a live editor connected.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applyChanges } from "../src/editor/ai-changes.js";
import { assignIndexes, convertSkeletons, lineWidth, nextIndex, wrapText } from "../src/drawing-convert.js";
import { APP_HOST, claimsFor, generateSigningKey, signToken, startApp, startCertsServer } from "./helpers.js";

const BOXES = [
  { type: "rectangle", id: "web", x: 0, y: 0, width: 200, height: 80, label: "Web" },
  { type: "rectangle", id: "api", x: 400, y: 0, width: 200, height: 80, label: "API", backgroundColor: "#a5d8ff" },
  { type: "arrow", id: "calls", startId: "web", endId: "api", label: "REST" },
];

describe("server-side converter", () => {
  test("labels are bound and centred; arrows are bound at both ends", () => {
    const elements = convertAll(BOXES);
    const web = elements.get("web");
    const label = [...elements.values()].find((element) => element.containerId === "web");
    expect(label.x + label.width / 2).toBeCloseTo(100);
    expect(label.y + label.height / 2).toBeCloseTo(40);
    expect(web.boundElements.map((bound) => bound.type).sort()).toEqual(["arrow", "text"]);
    expect(elements.get("calls")).toMatchObject({ startBinding: { elementId: "web" }, endBinding: { elementId: "api" }, endArrowhead: "arrow", elbowed: false });
  });
  test("long labels wrap, and the shape grows to hold them", () => {
    for (const type of ["rectangle", "ellipse", "diamond"]) {
      const elements = convertAll([{ type, id: "s", x: 0, y: 0, width: 160, height: 60, label: "Xác thực người dùng bằng mật khẩu và mã OTP" }]);
      const label = [...elements.values()].find((element) => element.containerId === "s");
      expect(label.text).toContain("\n");
      expect(label.originalText).not.toContain("\n");
      expect(elements.get("s").height).toBeGreaterThan(label.height);
    }
    expect(wrapText("a".repeat(50), 100).split("\n").every((line) => lineWidth(line) <= 100)).toBe(true);
  });
  test("indexes continue after the last one in fractional-indexing order", () => {
    expect([nextIndex(""), nextIndex("a0"), nextIndex("a0V"), nextIndex("a9"), nextIndex("aZ"), nextIndex("az"), nextIndex("bzz"), nextIndex("Zz"), nextIndex("Yzz")])
      .toEqual(["a0", "a1", "a1", "aA", "aa", "b00", "c000", "a0", "Z0"]);
    expect(assignIndexes([{ id: "a", index: "a4" }, { id: "b", index: null }, { id: "c", index: null }]).map((e) => e.index)).toEqual(["a4", "a5", "a6"]);
    const legacy = [{ id: "a" }, { id: "b", index: null }];
    expect(assignIndexes(legacy)).toBe(legacy);
  });
  function convertAll(add) {
    return new Map(applyChanges([], { add }, convertSkeletons).map((element) => [element.id, element]));
  }
});

describe("drawing tools over /mcp", () => {
  let certs, app, jwt, token, categoryId;
  const call = async (name, args = {}) => {
    const res = await app.request("/mcp", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return JSON.parse((await res.json()).result.content[0].text);
  };
  const create = async (add = BOXES) => (await call("create_drawing", { title: "Flow", categoryId, add })).fileId;
  const read = async (fileId, version) => new Map((await call("read_drawing", { fileId, version })).elements.map((element) => [element.id, element]));

  function openEditor(fileId) {
    const ws = new WebSocket(`${app.baseUrl.replace("http", "ws")}/api/slides/${fileId}/live`, { headers: { host: APP_HOST, origin: `https://${APP_HOST}`, "cf-access-jwt-assertion": jwt } });
    const inbox = [];
    ws.onmessage = (event) => inbox.push(JSON.parse(event.data));
    return {
      ws, inbox,
      async next(type) {
        for (let i = 0; i < 150; i += 1) {
          const index = inbox.findIndex((message) => message.type === type);
          if (index >= 0) return inbox.splice(index, 1)[0];
          await Bun.sleep(20);
        }
        throw new Error(`no ${type} message`);
      },
    };
  }

  beforeAll(async () => {
    const key = await generateSigningKey();
    certs = startCertsServer([key]);
    app = await startApp({ usersJson: [{ name: "Alice", emails: ["alice@hub.test"] }, { name: "Bob", emails: ["bob@hub.test"] }], teamDomain: certs.teamDomain });
    jwt = await signToken(key, claimsFor("alice@hub.test", certs.teamDomain));
    const bob = await signToken(key, claimsFor("bob@hub.test", certs.teamDomain));
    const res = await app.request("/api/mcp/tokens", { method: "POST", token: bob, origin: `https://${APP_HOST}`, headers: { "content-type": "application/json" }, body: "{}" });
    token = (await res.json()).token.token;
    categoryId = (await call("list_files")).categories[0].id;
  });
  afterAll(async () => {
    await app?.stop();
    certs?.stop();
  });

  test("creates, edits, lists and restores a drawing", async () => {
    const fileId = await create();
    expect((await call("list_files", { query: "Flow" })).files[0].editWith).toBe("edit_drawing");
    const edited = await call("edit_drawing", {
      fileId, description: "Add DB",
      add: [{ type: "ellipse", id: "db", x: 800, y: 0, width: 200, height: 100, label: "DB" }, { type: "arrow", id: "sql", startId: "api", endId: "db" }],
      update: [{ id: "web", text: "Browser", strokeColor: "#e03131" }, { id: "api", y: 200 }],
      delete: ["calls"],
    });
    expect(edited).toMatchObject({ version: 2 });
    const now = await read(fileId);
    expect(now.has("calls")).toBe(false);
    expect(now.get("web").strokeColor).toBe("#e03131");
    expect([...now.values()].find((e) => e.containerId === "web").text).toBe("Browser");
    expect(now.get("sql")).toMatchObject({ startId: "api", endId: "db" });
    expect((await call("list_file_versions", { fileId })).versions.map((v) => [v.version, v.authorName])).toEqual([[2, "Bob"], [1, "Bob"]]);
    expect((await call("restore_file_version", { fileId, version: 1, baseVersion: 2 })).version).toBe(3);
    expect((await read(fileId)).has("calls")).toBe(true);
    expect((await read(fileId, 2)).has("db")).toBe(true);
  });

  test("an invalid entry refuses the whole change", async () => {
    const fileId = await create();
    const failed = await call("edit_drawing", { fileId, description: "x", update: [{ id: "web", x: 5 }, { id: "nope", x: 1 }] });
    expect(failed.error.details.problems[0]).toContain("nope");
    expect((await read(fileId)).get("web").x).toBe(0);
    expect((await call("list_file_versions", { fileId })).currentVersion).toBe(1);
    expect((await call("read_file", { fileId })).error.recommendedAction).toBe("read_drawing");
    expect((await call("create_drawing", { title: "x", categoryId, add: [{ type: "arrow", id: "a", startId: "b", endId: "c" }] })).error).toBeDefined();
  });

  test("merges into a drawing someone has open, keeping their unsaved edits as their own version", async () => {
    const fileId = await create();
    const editor = openEditor(fileId);
    const init = await editor.next("init");
    const web = init.elements.find((element) => element.id === "web");
    editor.ws.send(JSON.stringify({ type: "update", epoch: init.epoch, elements: [{ ...web, x: -300, version: web.version + 1, versionNonce: 5 }] }));
    editor.ws.send(JSON.stringify({ type: "ping" }));
    await editor.next("pong");
    expect((await read(fileId)).get("web").x).toBe(-300);

    expect((await call("edit_drawing", { fileId, description: "Rename API", update: [{ id: "api", text: "Gateway" }] })).version).toBe(3);
    const update = await editor.next("update");
    expect(update.epoch).toBe(init.epoch);
    expect(update.elements.some((element) => element.text === "Gateway")).toBe(true);
    expect(update.elements.some((element) => element.id === "web")).toBe(false);
    expect(editor.inbox.some((message) => message.type === "reset")).toBe(false);
    expect((await read(fileId)).get("web").x).toBe(-300);
    expect((await call("list_file_versions", { fileId })).versions.map((v) => v.authorName)).toEqual(["Bob", "Alice", "Bob"]);
    editor.ws.close();
  });

  test("reports overlaps as warnings", async () => {
    const fileId = await create();
    const result = await call("edit_drawing", { fileId, description: "x", add: [{ type: "rectangle", id: "over", x: 10, y: 10, width: 200, height: 80, label: "Over" }] });
    expect(result.version).toBe(2);
    expect(result.warnings.length).toBeGreaterThan(0);
  });
});
