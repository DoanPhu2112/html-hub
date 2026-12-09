import { describe, expect, test } from "bun:test";
import { abandonedToClear, autoConnectView, cleanupKeep, nextAutoload, createDesignBridge, createReconciler, ensureConnected, HELLO_TIMEOUT_MS } from "../src/design/ai-bridge.js";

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

const hello = (plugin, instanceId = "i1", fileId = "f1") => plugin.postMessage({ type: "hello", fileId, instanceId, pageId: "p" });

describe("createDesignBridge", () => {
  test("request is addressed to the bound plugin instance and resolves with its result", async () => {
    const { bridge, plugin, received } = setup();
    hello(plugin);
    const promise = bridge.request("summary-request", {});
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: "summary-request", fileId: "f1", to: "i1" });
    plugin.postMessage({ type: "result", fileId: "f1", instanceId: "i1", requestId: "other", ok: true, data: "no" });
    plugin.postMessage({ type: "result", fileId: "f1", instanceId: "i1", requestId: received[0].requestId, ok: true, data: [1] });
    expect(await promise).toEqual([1]);
    // a late duplicate is harmless
    plugin.postMessage({ type: "result", fileId: "f1", instanceId: "i1", requestId: received[0].requestId, ok: true, data: [2] });
  });

  test("request rejects with the plugin error and on timeout", async () => {
    const { bridge, plugin, timers, received } = setup();
    hello(plugin);
    const failing = bridge.request("apply", { changes: {} });
    plugin.postMessage({ type: "result", fileId: "f1", instanceId: "i1", requestId: received[0].requestId, ok: false, error: "boom" });
    await expect(failing).rejects.toThrow("boom");
    const slow = bridge.request("preview", {}, 500);
    timers.advance(499);
    timers.advance(1);
    await expect(slow).rejects.toThrow(/did not answer/);
  });

  test("request without a connected plugin rejects at once and sends nothing", async () => {
    const { bridge, received } = setup();
    await expect(bridge.request("summary-request", {})).rejects.toThrow(/not connected/);
    expect(received).toHaveLength(0);
  });

  test("connected flips on hello and back after 10 s without a hello", () => {
    const { bridge, plugin, timers } = setup();
    const seen = [];
    bridge.onChange((connected) => seen.push(connected));
    expect(bridge.connected).toBe(false);
    hello(plugin);
    expect(bridge.connected).toBe(true);
    timers.advance(HELLO_TIMEOUT_MS - 1);
    hello(plugin);
    timers.advance(HELLO_TIMEOUT_MS - 1);
    expect(bridge.connected).toBe(true);
    timers.advance(1);
    expect(bridge.connected).toBe(false);
    expect(seen).toEqual([true, false]);
  });

  test("two plugin instances (two tabs): the page binds to one, ignores the other, re-binds when it goes silent", async () => {
    const { bridge, plugin, timers, received } = setup();
    const seen = [];
    bridge.onChange((connected) => seen.push(connected));
    hello(plugin, "i1");
    hello(plugin, "i2");
    expect(bridge.instanceId).toBe("i1");
    // i2's hellos do not keep the binding alive, and its results are ignored.
    const first = bridge.request("summary-request", {}, 60_000);
    expect(received.at(-1).to).toBe("i1");
    plugin.postMessage({ type: "result", fileId: "f1", instanceId: "i2", requestId: received.at(-1).requestId, ok: true, data: "from i2" });
    plugin.postMessage({ type: "result", fileId: "f1", instanceId: "i1", requestId: received.at(-1).requestId, ok: true, data: "from i1" });
    expect(await first).toBe("from i1");
    for (let i = 0; i < 3; i += 1) { timers.advance(3000); hello(plugin, "i2"); }
    expect(bridge.connected).toBe(true); // still bound to i1: i2's hellos do not count
    timers.advance(HELLO_TIMEOUT_MS - 9000); // i1 silent for 10 s
    expect(bridge.connected).toBe(false);
    expect(bridge.instanceId).toBe(null);
    hello(plugin, "i2");
    expect(bridge.instanceId).toBe("i2");
    expect(bridge.connected).toBe(true);
    bridge.request("summary-request", {}).catch(() => {});
    expect(received.at(-1).to).toBe("i2");
    expect(seen).toEqual([true, false, true]);
  });

  test("hellos without an instance id are ignored", () => {
    const { bridge, plugin } = setup();
    plugin.postMessage({ type: "hello", fileId: "f1", pageId: "p" });
    expect(bridge.connected).toBe(false);
  });

  test("messages for another fileId are ignored", async () => {
    const { bridge, plugin, timers, received } = setup();
    hello(plugin, "x", "other");
    expect(bridge.connected).toBe(false);
    hello(plugin);
    const promise = bridge.request("summary-request", {}, 100);
    plugin.postMessage({ type: "result", fileId: "other", instanceId: "i1", requestId: received[0].requestId, ok: true, data: "x" });
    plugin.postMessage({ type: "bogus", fileId: "f1" });
    plugin.postMessage(null);
    timers.advance(100);
    await expect(promise).rejects.toThrow();
  });

  test("close rejects pending requests and stops listening", async () => {
    const { bridge, plugin } = setup();
    hello(plugin);
    const promise = bridge.request("summary-request", {});
    bridge.close();
    await expect(promise).rejects.toThrow(/closed/);
    hello(plugin);
    expect(bridge.connected).toBe(false);
    expect(bridge.state).toBe("DISCONNECTED");
  });

  test("busy lease and progress frames prevent false disconnects during heavy operations (>10s)", async () => {
    const { bridge, plugin, timers, received } = setup();
    const states = [];
    const progresses = [];
    bridge.onStateChange((s) => states.push(s));
    bridge.onProgress((p) => progresses.push(p));

    hello(plugin, "i1");
    expect(bridge.state).toBe("CONNECTED");

    const promise = bridge.request("mcp-apply", { operationId: "op_big" }, 20_000);
    expect(bridge.state).toBe("BUSY");

    // Advance 15s (> HELLO_TIMEOUT_MS=10s) without hello: still BUSY because busy lease is 35s
    timers.advance(15_000);
    expect(bridge.connected).toBe(true);
    expect(bridge.instanceId).toBe("i1");

    // Progress frame resets both the busy lease and the request timeout
    plugin.postMessage({
      type: "progress",
      fileId: "f1",
      instanceId: "i1",
      requestId: received[0].requestId,
      operationId: "op_big",
      completedActions: 100,
      totalActions: 300,
      progress: 33.33,
    });
    expect(progresses).toHaveLength(1);

    // Advance another 15s (total 30s > original 20s timeout): still alive!
    timers.advance(15_000);
    expect(bridge.connected).toBe(true);

    // Cancel signal forwards to bound instanceId
    expect(bridge.sendCancel("op_big", true)).toBe(true);
    expect(received.at(-1)).toMatchObject({ type: "mcp-cancel-op", to: "i1", operationId: "op_big", rollback: true });

    plugin.postMessage({ type: "result", fileId: "f1", instanceId: "i1", requestId: received[0].requestId, ok: true, data: { created: { a: "p1" } } });
    expect(await promise).toEqual({ created: { a: "p1" } });
    expect(bridge.state).toBe("CONNECTED");
    expect(states).toContain("BUSY");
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

describe("autoConnectView", () => {
  test("is connected when the plugin is connected", () => {
    for (const autoload of [null, "waiting", "failed"]) {
      expect(autoConnectView({ pluginConnected: true, autoload, waitedMs: 99_999 })).toBe("connected");
    }
  });

  test("is connecting while the script reports waiting, installing or loaded, under the fallback time", () => {
    for (const autoload of ["waiting", "installing", "loaded"]) {
      expect(autoConnectView({ pluginConnected: false, autoload, waitedMs: 29_999 })).toBe("connecting");
    }
  });

  test("falls back to manual after fallbackMs", () => {
    expect(autoConnectView({ pluginConnected: false, autoload: "waiting", waitedMs: 30_000 })).toBe("manual");
    expect(autoConnectView({ pluginConnected: false, autoload: "loaded", waitedMs: 5_000, fallbackMs: 5_000 })).toBe("manual");
  });

  test("is manual immediately on unavailable and failed", () => {
    expect(autoConnectView({ pluginConnected: false, autoload: "unavailable", waitedMs: 0 })).toBe("manual");
    expect(autoConnectView({ pluginConnected: false, autoload: "failed", waitedMs: 0 })).toBe("manual");
  });

  test("is manual when no script ever reported", () => {
    expect(autoConnectView({ pluginConnected: false, autoload: null, waitedMs: 0 })).toBe("manual");
  });
});

describe("nextAutoload", () => {
  test("keeps the first report time while the script keeps working", () => {
    const first = nextAutoload(null, "waiting", 1_000);
    expect(first).toEqual({ state: "waiting", since: 1_000 });
    expect(nextAutoload(first, "loaded", 5_000)).toEqual({ state: "loaded", since: 1_000 });
  });

  test("restarts the wait when the script starts installing (the first run reloads Penpot)", () => {
    expect(nextAutoload({ state: "waiting", since: 1_000 }, "installing", 20_000)).toEqual({ state: "installing", since: 20_000 });
  });

  test("restarts the wait when Penpot reloads after the plugin was loaded", () => {
    expect(nextAutoload({ state: "loaded", since: 1_000 }, "waiting", 60_000)).toEqual({ state: "waiting", since: 60_000 });
    expect(nextAutoload({ state: "installing", since: 20_000 }, "waiting", 25_000)).toEqual({ state: "waiting", since: 25_000 });
  });
});
