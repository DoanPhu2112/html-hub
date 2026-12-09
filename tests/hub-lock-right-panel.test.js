import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

const SOURCE = readFileSync(path.join(import.meta.dir, "..", "deploy", "penpot", "hub-lock.js"), "utf8");
const HUB = "http://localhost:4173";

// A fake Penpot page: hub-lock.js runs in it through node:vm.
function page({ headMissing = false, throwOnAppend = false } = {}) {
  const listeners = [];
  const styles = [];
  const events = [];
  const messages = [];
  const attributes = { "data-hub": `${HUB}/` };
  const head = {
    appendChild: (el) => { if (throwOnAppend) throw new Error("boom"); el.parentNode = head; styles.push(el); },
    removeChild: (el) => { styles.splice(styles.indexOf(el), 1); },
  };
  const ctx = {
    URL, URLSearchParams, Event: class { constructor(type) { this.type = type; } },
    location: { search: "?screen=workspace" },
    history: { pushState() {}, replaceState() {} },
    addEventListener: (type, fn) => { if (type === "message") listeners.push(fn); },
    dispatchEvent: (event) => { events.push(event.type); return true; },
    document: {
      currentScript: { getAttribute: (name) => (name in attributes ? attributes[name] : null) },
      getElementById: (id) => styles.find((s) => s.id === id) || null,
      createElement: () => ({ id: "", textContent: "" }),
      head: headMissing ? null : head,
      documentElement: head,
    },
  };
  ctx.window = ctx;
  ctx.parent = { postMessage: (data, origin) => messages.push({ data, origin }) };
  ctx.top = {};
  vm.runInNewContext(SOURCE, ctx);
  return {
    styles, events, messages,
    send: (origin, data) => listeners.forEach((fn) => fn({ origin, data })),
  };
}

describe("hub-lock.js right panel handler", () => {
  test("ignores messages from other origins", () => {
    const p = page();
    p.send("https://evil.example", { type: "hub-ui:right-panel", hidden: true });
    expect(p.styles.length).toBe(0);
  });

  test("ignores other message types and malformed data", () => {
    const p = page();
    p.send(HUB, { type: "hub-ai:want" });
    p.send(HUB, null);
    p.send(HUB, "hub-ui:right-panel");
    expect(p.styles.length).toBe(0);
  });

  test("hidden true adds one style, false removes it", () => {
    const p = page();
    p.send(HUB, { type: "hub-ui:right-panel", hidden: true });
    p.send(HUB, { type: "hub-ui:right-panel", hidden: true });
    expect(p.styles.length).toBe(1);
    expect(p.styles[0].id).toBe("hub-right-panel-style");
    expect(p.styles[0].textContent).toContain("#right-sidebar-aside");
    expect(p.styles[0].textContent).toContain("display:none");
    expect(p.events).toContain("resize");
    p.send(HUB, { type: "hub-ui:right-panel", hidden: false });
    expect(p.styles.length).toBe(0);
    p.send(HUB, { type: "hub-ui:right-panel", hidden: false }); // nothing to remove: no throw
    expect(p.styles.length).toBe(0);
  });

  test("a missing head or a failing append does not throw", () => {
    const noHead = page({ headMissing: true });
    expect(() => noHead.send(HUB, { type: "hub-ui:right-panel", hidden: true })).not.toThrow();
    const failing = page({ throwOnAppend: true });
    expect(() => failing.send(HUB, { type: "hub-ui:right-panel", hidden: true })).not.toThrow();
  });
});
