import { describe, expect, test } from "bun:test";
import { abandonedToClear, cleanupKeep, createDesignBridge, createReconciler, ensureConnected, HELLO_TIMEOUT_MS } from "../src/design/ai-bridge.js";

// In-memory BroadcastChannel: a message goes to every other channel on the same bus (like the real one).
function makeBus() {
  const channels = [];
  return () => {
    const listeners = [];
    const channel = {
      listeners,
      addEventListener: (type, fn) => type === "message" && listeners.push(fn),
      removeEventListener: (type, fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
      postMessage(data) { for (const other of channels) if (other !== channel) other.listeners.slice().forEach((fn) => fn({ data })); },
      close() { channel.closed = true; },
    };
    channels.push(channel);
    return channel;
  };
}

// Manual timers: advance(ms) fires due callbacks.
function makeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout: (fn, ms) => { const id = nextId++; pending.set(id, { fn, at: now + ms }); return id; },
    clearTimeout: (id) => { pending.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...pending]) if (timer.at <= now && pending.has(id)) { pending.delete(id); timer.fn(); }
    },
  };
}

function setup(fileId = "f1") {
  const open = makeBus();
  const pluginChannel = open();
  const timers = makeTimers();
  const bridge = createDesignBridge({ fileId, channel: open(), timers });
  const received = [];
  pluginChannel.addEventListener("message", (event) => received.push(event.data));
  return { bridge, plugin: pluginChannel, timers, received };
}

describe("createDesignBridge", () => {
  test("request resolves with the matching result", async () => {
    const { bridge, plugin, received } = setup();
    const promise = bridge.request("summary-request", {});
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: "summary-request", fileId: "f1" });
    plugin.postMessage({ type: "result", fileId: "f1", requestId: "other", ok: true, data: "no" });
    plugin.postMessage({ type: "result", fileId: "f1", requestId: received[0].requestId, ok: true, data: [1] });
    expect(await promise).toEqual([1]);
    // a late duplicate is harmless
    plugin.postMessage({ type: "result", fileId: "f1", requestId: received[0].requestId, ok: true, data: [2] });
  });

  test("request rejects with the plugin error and on timeout", async () => {
    const { bridge, plugin, timers, received } = setup();
    const failing = bridge.request("apply", { changes: {} });
    plugin.postMessage({ type: "result", fileId: "f1", requestId: received[0].requestId, ok: false, error: "boom" });
    await expect(failing).rejects.toThrow("boom");
    const slow = bridge.request("preview", {}, 500);
    timers.advance(499);
    timers.advance(1);
    await expect(slow).rejects.toThrow(/did not answer/);
  });

  test("connected flips on hello and back after 10 s without a hello", () => {
    const { bridge, plugin, timers } = setup();
    const seen = [];
    bridge.onChange((connected) => seen.push(connected));
    expect(bridge.connected).toBe(false);
    plugin.postMessage({ type: "hello", fileId: "f1", pageId: "p" });
    expect(bridge.connected).toBe(true);
    timers.advance(HELLO_TIMEOUT_MS - 1);
    plugin.postMessage({ type: "hello", fileId: "f1", pageId: "p" });
    timers.advance(HELLO_TIMEOUT_MS - 1);
    expect(bridge.connected).toBe(true);
    timers.advance(1);
    expect(bridge.connected).toBe(false);
    expect(seen).toEqual([true, false]);
  });

  test("messages for another fileId are ignored", async () => {
    const { bridge, plugin, timers, received } = setup();
    plugin.postMessage({ type: "hello", fileId: "other", pageId: "p" });
    expect(bridge.connected).toBe(false);
    const promise = bridge.request("summary-request", {}, 100);
    plugin.postMessage({ type: "result", fileId: "other", requestId: received[0].requestId, ok: true, data: "x" });
    plugin.postMessage({ type: "bogus", fileId: "f1" });
    plugin.postMessage(null);
    timers.advance(100);
    await expect(promise).rejects.toThrow();
  });

  test("close rejects pending requests and stops listening", async () => {
    const { bridge, plugin } = setup();
    const promise = bridge.request("summary-request", {});
    bridge.close();
    await expect(promise).rejects.toThrow(/closed/);
    plugin.postMessage({ type: "hello", fileId: "f1" });
    expect(bridge.connected).toBe(false);
  });
});

describe("reconcile helpers", () => {
  test("cleanupKeep adds the preview this page holds locally", () => {
    expect(cleanupKeep(["1", "2"], 3)).toEqual(["1", "2", "3"]);
    expect(cleanupKeep(["1"], "1")).toEqual(["1"]);
    expect(cleanupKeep(["1"], null)).toEqual(["1"]);
  });

  test("abandonedToClear: abandoned previews whose group the cleanup removed or never found, never the local one", () => {
    expect(abandonedToClear(["4", "5", "6"], ["5"], null)).toEqual(["4", "6"]);
    expect(abandonedToClear([4, 6], ["1"], 6)).toEqual(["4"]);
    expect(abandonedToClear(undefined, [], null)).toEqual([]);
  });

  test("ensureConnected throws a clear error while the plugin is not connected", () => {
    expect(() => ensureConnected({ connected: false })).toThrow("plugin is not connected");
    expect(() => ensureConnected(null)).toThrow("plugin is not connected");
    expect(() => ensureConnected({ connected: true })).not.toThrow();
  });
});

describe("createReconciler", () => {
  const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

  test("runs once at a time: a trigger while one runs is dropped (the next heartbeat retries)", async () => {
    const gate = deferred();
    let runs = 0;
    const reconciler = createReconciler(async () => { runs += 1; await gate.promise; }, { isBlocked: () => false });
    const first = reconciler.trigger();
    expect(await reconciler.trigger()).toBe(false);
    gate.resolve();
    expect(await first).toBe(true);
    expect(runs).toBe(1);
    expect(await reconciler.trigger()).toBe(true);
    expect(runs).toBe(2);
  });

  test("while blocked (send, apply or discard in flight) it waits and runs once when resumed", async () => {
    let blocked = true;
    let runs = 0;
    const reconciler = createReconciler(async () => { runs += 1; }, { isBlocked: () => blocked });
    expect(await reconciler.trigger()).toBe(false);
    expect(await reconciler.trigger()).toBe(false);
    expect(runs).toBe(0);
    blocked = false;
    await reconciler.resume();
    expect(runs).toBe(1);
    await reconciler.resume(); // nothing waiting any more
    expect(runs).toBe(1);
  });

  test("a run that finds itself blocked half way (stillFree false) is retried on resume; errors are swallowed", async () => {
    let blocked = false;
    let runs = 0;
    const reconciler = createReconciler(async (stillFree) => {
      runs += 1;
      if (runs === 1) { blocked = true; if (!stillFree()) return; }
      if (runs === 2) throw new Error("plugin gone");
    }, { isBlocked: () => blocked });
    expect(await reconciler.trigger()).toBe(true);
    blocked = false;
    await reconciler.resume();
    expect(runs).toBe(2);
    expect(await reconciler.trigger()).toBe(true);
    expect(runs).toBe(3);
  });
});
