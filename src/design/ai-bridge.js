// Design page <-> HTML Hub AI Penpot plugin, over BroadcastChannel("html-hub-design") (same origin as the plugin UI
// relay in src/penpot-plugin/ui.js). Every message carries the Penpot fileId; other files' messages are ignored.
// The same design open in two tabs runs two plugin instances on the same channel: the page binds to one instance
// (the first whose hello it hears), addresses every request to it (`to`), and re-binds only once that instance has
// been silent for HELLO_TIMEOUT_MS. So each request runs exactly once.
export const CHANNEL_NAME = "html-hub-design";
export const HELLO_TIMEOUT_MS = 10_000;

export function createDesignBridge({ fileId, channel, timers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (...a) => clearTimeout(...a) } }) {
  const chan = channel || new BroadcastChannel(CHANNEL_NAME);
  const pending = new Map(); // requestId -> { resolve, reject, timer }
  const listeners = new Set();
  let connected = false;
  let instanceId = null; // the plugin instance this page talks to
  let helloTimer = null;
  let counter = 0;
  let closed = false;

  const setConnected = (value) => {
    if (connected === value) return;
    connected = value;
    listeners.forEach((callback) => callback(value));
  };

  const onMessage = (event) => {
    const message = event.data;
    if (!message || typeof message !== "object" || message.fileId !== fileId) return;
    if (message.type === "hello") {
      if (typeof message.instanceId !== "string" || !message.instanceId) return;
      if (instanceId && message.instanceId !== instanceId) return; // another tab's plugin
      instanceId = message.instanceId;
      timers.clearTimeout(helloTimer);
      helloTimer = timers.setTimeout(() => {
        instanceId = null;
        setConnected(false);
      }, HELLO_TIMEOUT_MS);
      setConnected(true);
    } else if (message.type === "result") {
      if (message.instanceId !== instanceId) return;
      const entry = pending.get(message.requestId);
      if (!entry) return; // late or duplicate
      pending.delete(message.requestId);
      timers.clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.data);
      else entry.reject(new Error(message.error || "The plugin reported an error"));
    }
  };
  chan.addEventListener("message", onMessage);

  return {
    get connected() { return connected; },
    get instanceId() { return instanceId; },
    onChange(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    request(type, payload = {}, timeoutMs = 15_000) {
      if (closed) return Promise.reject(new Error("The bridge is closed"));
      if (!instanceId) return Promise.reject(new Error(NOT_CONNECTED));
      const to = instanceId;
      const requestId = `${Date.now().toString(36)}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;
      return new Promise((resolve, reject) => {
        const timer = timers.setTimeout(() => {
          pending.delete(requestId);
          reject(new Error("The HTML Hub AI plugin did not answer in time"));
        }, timeoutMs);
        pending.set(requestId, { resolve, reject, timer });
        chan.postMessage({ ...payload, type, fileId, requestId, to });
      });
    },
    close() {
      closed = true;
      chan.removeEventListener("message", onMessage);
      timers.clearTimeout(helloTimer);
      instanceId = null;
      for (const entry of pending.values()) { timers.clearTimeout(entry.timer); entry.reject(new Error("The bridge is closed")); }
      pending.clear();
      setConnected(false);
      if (!channel) chan.close();
    },
  };
}

/** The message ids a cleanup must keep: every open preview the server lists plus the one this page just built. */
export function cleanupKeep(open, localMessageId) {
  const keep = open.map(String);
  if (localMessageId != null && !keep.includes(String(localMessageId))) keep.push(String(localMessageId));
  return keep;
}

/**
 * Abandoned previews (their page is gone) that the cleanup did not keep: their group was just removed or was not
 * on the page, so the registry entry can be cleared. The local preview is never cleared from here.
 */
export function abandonedToClear(abandoned, kept, localMessageId) {
  const present = new Set((kept || []).map(String));
  return (abandoned || []).map(String).filter((id) => !present.has(id) && id !== String(localMessageId));
}

/**
 * Runs `run(stillFree)` for reconcile triggers (plugin connect, page load, every heartbeat) without overlap: a
 * trigger while one runs is dropped (the next heartbeat retries); while `isBlocked()` (a send, apply or discard in
 * flight) the trigger waits and resume() runs it once. `run` calls stillFree() between its steps; false means it
 * became blocked, it should stop, and it runs again on resume(). → trigger(): whether it ran.
 */
export function createReconciler(run, { isBlocked }) {
  let running = false;
  let waiting = false;
  const stillFree = () => {
    if (!isBlocked()) return true;
    waiting = true;
    return false;
  };
  const trigger = async () => {
    if (running) return false;
    if (!stillFree()) return false;
    running = true;
    try {
      await run(stillFree);
    } catch {
      // the next trigger tries again
    } finally {
      running = false;
    }
    return true;
  };
  return {
    trigger,
    resume() {
      if (!waiting) return Promise.resolve(false);
      waiting = false;
      return trigger();
    },
  };
}

/**
 * What the AI panel shows while Penpot's gate script (hub-ai-autoload.js) installs and opens the plugin.
 * `autoload` is the script's last reported state, or null when it never reported (no script: manual install).
 * → "connected" | "connecting" | "manual"
 */
export function autoConnectView({ pluginConnected, autoload, waitedMs, fallbackMs = 30_000 }) {
  if (pluginConnected) return "connected";
  if (!autoload || autoload === "unavailable" || autoload === "failed") return "manual";
  return waitedMs < fallbackMs ? "connecting" : "manual";
}

/**
 * The page's record of the gate script: its last state and since when the page has been waiting.
 * The wait restarts when the script starts installing (Penpot then reloads once) and when Penpot reloads
 * (a new "waiting" after the script got further).
 */
export function nextAutoload(previous, state, now) {
  const restart = !previous || state === "installing" || (state === "waiting" && previous.state !== "waiting");
  return { state, since: restart ? now : previous.since };
}

/** Bytes → base64, in chunks (String.fromCharCode cannot take millions of arguments). */
export function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The attached pictures an answer places (image adds), once each. */
export function imageIdsInChanges(changes) {
  const adds = Array.isArray(changes?.add) ? changes.add : [];
  return [...new Set(adds.filter((entry) => entry?.type === "image" && entry.imageId).map((entry) => entry.imageId))];
}

const NOT_CONNECTED = "The HTML Hub AI plugin is not connected: open Plugins → HTML Hub AI in Penpot";

/** Throws at once, instead of waiting for a timeout, when the plugin is not running. */
export function ensureConnected(bridge) {
  if (!bridge?.connected) throw new Error(NOT_CONNECTED);
}
