import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

const SOURCE = readFileSync(path.join(import.meta.dir, "..", "deploy", "penpot", "hub-ai-autoload.js"), "utf8");
const HUB = "http://localhost:4173";
const MANIFEST_URL = `${HUB}/penpot-plugin/manifest.json`;
const MANIFEST = { name: "HTML Hub AI", description: "AI bridge", code: "/penpot-plugin/plugin.js", permissions: ["content:read", "content:write"] };
const CODE_URL = `${HUB}/penpot-plugin/plugin.js`;
const FILE_ID = "file-1";

// A fake Penpot page: the script runs in it through node:vm, with a fake clock, timers, fetch and plugin runtime.
function page({ framed = true, attrs = {}, plugins = {}, runtime = true, manifest = MANIFEST, manifestFails = false, reloadedFlag = null, wanted = true, storageBroken = false } = {}) {
  const calls = { posts: [], loads: [], unloads: [], reloads: 0, messages: [], fetches: [] };
  const storage = new Map(reloadedFlag ? [["hub-ai-autoload:reloaded", reloadedFlag]] : []);
  const listeners = [];
  const styles = [];
  let now = 1_000_000;
  let interval = null;
  const attributes = { "data-hub": `${HUB}/`, "data-manifest": MANIFEST_URL, ...attrs };
  const parent = { postMessage: (data, origin) => calls.messages.push({ data, origin }) };
  const ctx = {
    URL, URLSearchParams, JSON, Promise, Math, Object, Array, Error, String,
    console: { info() {}, log() {} },
    Date: { now: () => now },
    setInterval: (fn) => { interval = fn; return 1; },
    setTimeout: (fn) => { fn(); return 1; },
    location: { search: `?screen=workspace&file-id=${FILE_ID}`, reload: () => { calls.reloads++; } },
    sessionStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { if (storageBroken) throw new Error("SecurityError"); storage.set(k, String(v)); },
      removeItem: (k) => storage.delete(k),
    },
    addEventListener: (type, fn) => { if (type === "message") listeners.push(fn); },
    document: {
      currentScript: { getAttribute: (name) => (name in attributes ? attributes[name] : null) },
      querySelectorAll: () => [],
      getElementById: (id) => styles.find((s) => s.id === id) || null,
      createElement: () => ({ id: "", textContent: "" }),
      head: { appendChild: (el) => styles.push(el) },
    },
    fetch: async (url, options = {}) => {
      calls.fetches.push(url);
      if (url === MANIFEST_URL) {
        if (manifestFails) throw new TypeError("Failed to fetch");
        return { ok: true, json: async () => manifest };
      }
      if (url === "/api/main/methods/get-profile") return { ok: true, json: async () => ({ props: { plugins: { data: plugins } } }) };
      if (url === "/api/main/methods/add-profile-plugin") {
        calls.posts.push({ headers: options.headers, body: JSON.parse(options.body) });
        return { ok: true, json: async () => ({}) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  };
  ctx.window = ctx;
  ctx.parent = parent;
  ctx.top = framed ? {} : ctx;
  if (runtime) {
    ctx["ɵloadPlugin"] = (plugin, a, b) => { calls.loads.push({ plugin, a, b }); };
    ctx["ɵunloadPlugin"] = (id) => { calls.unloads.push(id); };
    ctx["ɵcontext"] = { currentFile: { id: FILE_ID } };
  }
  vm.runInNewContext(SOURCE, ctx);
  // The hub's design page asks for the plugin only when the AI is enabled for the user.
  if (wanted) for (const fn of listeners) fn({ origin: HUB, data: { type: "hub-ai:want" } });
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    ctx, calls, styles, storage,
    advance(ms) { now += ms; },
    async tick(times = 1) {
      for (let i = 0; i < times; i++) {
        if (interval) interval();
        for (let j = 0; j < 10; j++) await flush();
      }
    },
    send(data, origin = HUB) { for (const fn of listeners) fn({ origin, data }); },
    states: () => calls.messages.map((m) => m.data.state),
  };
}

describe("hub-ai-autoload.js", () => {
  test("does nothing when Penpot is the top window", async () => {
    const p = page({ framed: false });
    await p.tick(3);
    expect(p.calls.fetches).toEqual([]);
    expect(p.calls.messages).toEqual([]);
  });

  test("waits for the workspace and the runtime, then installs once and reloads once", async () => {
    const p = page();
    await p.tick(3);
    expect(p.calls.posts.length).toBe(1);
    const { headers, body } = p.calls.posts[0];
    expect(headers).toEqual({ "content-type": "application/json", accept: "application/json" });
    expect(body.plugin).toMatchObject({ name: "HTML Hub AI", host: HUB, code: CODE_URL, permissions: ["content:read", "content:write"], url: MANIFEST_URL });
    expect(typeof body.plugin.pluginId).toBe("string");
    expect(p.calls.reloads).toBe(1);
    expect(p.storage.get("hub-ai-autoload:reloaded")).toBe(body.plugin.pluginId);
    expect(p.states()).toContain("installing");
    expect(p.calls.loads).toEqual([]);
  });

  test("opens without installing when the profile already has the plugin (matched by url)", async () => {
    const p = page({ plugins: { a: { pluginId: "pid-1", url: MANIFEST_URL, code: "other" } } });
    await p.tick(2);
    expect(p.calls.posts).toEqual([]);
    expect(p.calls.loads.length).toBe(1);
    const { plugin, a, b } = p.calls.loads[0];
    expect(plugin).toEqual({ pluginId: "pid-1", name: "HTML Hub AI", version: 1, description: "AI bridge", host: HUB, code: CODE_URL, allowBackground: false, permissions: ["content:read", "content:write"] });
    expect(a).toBe(null);
    expect(b).toBe(undefined);
    expect(p.states().at(-1)).toBe("loaded");
  });

  test("opens without installing when the profile entry matches only by code", async () => {
    const p = page({ plugins: { a: { pluginId: "pid-2", url: "https://elsewhere/manifest.json", code: CODE_URL } } });
    await p.tick(2);
    expect(p.calls.posts).toEqual([]);
    expect(p.calls.loads[0].plugin.pluginId).toBe("pid-2");
  });

  test("does not reload twice when the install is still missing after the reload", async () => {
    const p = page({ reloadedFlag: "anything" });
    await p.tick(5);
    expect(p.calls.posts).toEqual([]);
    expect(p.calls.reloads).toBe(0);
    expect(p.states()).toContain("failed");
  });

  test("reports unavailable when the runtime never appears", async () => {
    const p = page({ runtime: false, attrs: { "data-runtime-wait-ms": "5000" } });
    await p.tick(2);
    expect(p.states()).toEqual(["waiting"]);
    p.advance(6000);
    await p.tick(1);
    expect(p.states()).toEqual(["waiting", "unavailable"]);
    await p.tick(3);
    expect(p.calls.fetches).toEqual([]);
  });

  test("reports failed when the manifest fetch rejects, without throwing", async () => {
    const p = page({ manifestFails: true });
    await p.tick(2);
    expect(p.states()).toContain("failed");
    expect(p.calls.posts).toEqual([]);
    expect(p.calls.loads).toEqual([]);
  });

  test("re-opens on hub-ai:open from the hub origin and ignores other origins", async () => {
    const p = page({ plugins: { a: { pluginId: "pid-1", url: MANIFEST_URL } } });
    await p.tick(2);
    expect(p.calls.loads.length).toBe(1);
    p.send({ type: "hub-ai:open" }, "https://evil.example");
    await p.tick(2);
    expect(p.calls.loads.length).toBe(1);
    p.send({ type: "hub-ai:open" });
    await p.tick(2);
    expect(p.calls.loads.length).toBe(2);
    expect(p.calls.unloads).toEqual(["pid-1"]);
  });

  test("posts its state only to the hub origin", async () => {
    const p = page({ plugins: { a: { pluginId: "pid-1", url: MANIFEST_URL } } });
    await p.tick(2);
    expect(p.calls.messages.length).toBeGreaterThan(0);
    for (const m of p.calls.messages) {
      expect(m.origin).toBe(HUB);
      expect(m.data.type).toBe("penpot-gate:ai-autoload");
    }
  });

  test("hides the plugin panel by default and not with data-hidden=0", async () => {
    const hidden = page({ plugins: { a: { pluginId: "pid-1", url: MANIFEST_URL } } });
    await hidden.tick(2);
    expect(hidden.styles.length).toBe(1);
    expect(hidden.styles[0].textContent).toContain(`plugin-modal[iframe-src^="${HUB}/penpot-plugin/"]`);
    expect(hidden.styles[0].textContent).toContain("display:none");
    const shown = page({ plugins: { a: { pluginId: "pid-1", url: MANIFEST_URL } }, attrs: { "data-hidden": "0" } });
    await shown.tick(2);
    expect(shown.styles.length).toBe(0);
  });

  test("waits for the hub to ask before installing or opening", async () => {
    const p = page({ wanted: false });
    await p.tick(3);
    expect(p.calls.fetches).toEqual([]);
    expect(p.states()).toEqual(["waiting"]);
    p.send({ type: "hub-ai:want" }, "https://evil.example");
    await p.tick(2);
    expect(p.calls.fetches).toEqual([]);
    p.send({ type: "hub-ai:want" });
    await p.tick(3);
    expect(p.calls.posts.length).toBe(1);
  });

  test("reports unavailable without installing when sessionStorage cannot be written", async () => {
    const p = page({ storageBroken: true });
    await p.tick(3);
    expect(p.calls.posts).toEqual([]);
    expect(p.calls.reloads).toBe(0);
    expect(p.states()).toContain("unavailable");
  });

  test("refuses a manifest that asks for more than content:read and content:write", async () => {
    const p = page({ manifest: { ...MANIFEST, permissions: ["content:read", "content:write", "user:read"] } });
    await p.tick(3);
    expect(p.calls.posts).toEqual([]);
    expect(p.calls.loads).toEqual([]);
    expect(p.states()).toContain("failed");
  });

  test("hub-ai:open clears the reload flag so a click can retry the install", async () => {
    const p = page({ reloadedFlag: "anything" });
    await p.tick(2);
    expect(p.calls.posts).toEqual([]);
    p.send({ type: "hub-ai:open" });
    await p.tick(3);
    expect(p.calls.posts.length).toBe(1);
    expect(p.calls.reloads).toBe(1);
  });
});

