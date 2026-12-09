// Design page <-> HTML Hub AI Penpot plugin, over BroadcastChannel("html-hub-design") (same origin as the plugin UI
// relay in src/penpot-plugin/ui.js). Implements an explicit 6-state connection machine, busy-aware lease extension,
// progress forwarding, and mid-flight cancellation so heavy operations never falsely disconnect the plugin.
export const CHANNEL_NAME = "html-hub-design";
export const HELLO_TIMEOUT_MS = 10_000;
export const BUSY_TIMEOUT_MS = 35_000;

export const BRIDGE_STATES = Object.freeze({
  DISCONNECTED: "DISCONNECTED",
  CONNECTING: "CONNECTING",
  CONNECTED: "CONNECTED",
  BUSY: "BUSY",
  RECONNECTING: "RECONNECTING",
  ERROR: "ERROR",
});

export function createDesignBridge({ fileId, channel, timers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (...a) => clearTimeout(...a) } }) {
  const chan = channel || new BroadcastChannel(CHANNEL_NAME);
  const pending = new Map(); // requestId -> { resolve, reject, timer, timeoutMs }
  const listeners = new Set();
  const stateListeners = new Set();
  const progressListeners = new Set();
  let connected = false;
  let state = BRIDGE_STATES.CONNECTING;
  let instanceId = null; // the plugin instance this page talks to
  let handshake = null;
  let helloTimer = null;
  let counter = 0;
  let closed = false;

  const emitState = (nextState) => {
    if (state === nextState) return;
    state = nextState;
    stateListeners.forEach((cb) => cb(state, { connected, handshake }));
  };

  const setConnected = (value, nextState) => {
    const targetState = nextState || (value
      ? (pending.size > 0 ? BRIDGE_STATES.BUSY : BRIDGE_STATES.CONNECTED)
      : (closed ? BRIDGE_STATES.DISCONNECTED : BRIDGE_STATES.RECONNECTING));
    const flipped = connected !== value;
    connected = value;
    emitState(targetState);
    if (flipped) listeners.forEach((callback) => callback(value));
  };

  const armLease = () => {
    timers.clearTimeout(helloTimer);
    const leaseMs = pending.size > 0 ? BUSY_TIMEOUT_MS : HELLO_TIMEOUT_MS;
    helloTimer = timers.setTimeout(() => {
      instanceId = null;
      handshake = null;
      setConnected(false, BRIDGE_STATES.RECONNECTING);
    }, leaseMs);
  };

  const resetPendingTimer = (requestId, entry) => {
    timers.clearTimeout(entry.timer);
    entry.timer = timers.setTimeout(() => {
      pending.delete(requestId);
      if (connected && pending.size === 0) emitState(BRIDGE_STATES.CONNECTED);
      entry.reject(new Error("The HTML Hub AI plugin did not answer in time"));
    }, entry.timeoutMs);
  };

  const onMessage = (event) => {
    const message = event.data;
    if (!message || typeof message !== "object" || message.fileId !== fileId) return;
    if (message.type === "hello") {
      if (typeof message.instanceId !== "string" || !message.instanceId) return;
      if (instanceId && message.instanceId !== instanceId) return; // another tab's plugin
      instanceId = message.instanceId;
      handshake = {
        instanceId: message.instanceId,
        fileId: message.fileId,
        pageId: message.pageId || null,
        pluginVersion: message.pluginVersion || "1.0.0",
        capabilities: message.capabilities && typeof message.capabilities === "object" ? message.capabilities : {},
      };
      armLease();
      setConnected(true, pending.size > 0 ? BRIDGE_STATES.BUSY : BRIDGE_STATES.CONNECTED);
    } else if (message.type === "progress") {
      if (message.instanceId !== instanceId) return;
      armLease();
      const entry = pending.get(message.requestId);
      if (entry) resetPendingTimer(message.requestId, entry);
      progressListeners.forEach((cb) => cb(message));
    } else if (message.type === "result") {
      if (message.instanceId !== instanceId) return;
      const entry = pending.get(message.requestId);
      if (!entry) return; // late or duplicate
      pending.delete(message.requestId);
      timers.clearTimeout(entry.timer);
      armLease();
      if (connected && pending.size === 0) emitState(BRIDGE_STATES.CONNECTED);
      if (message.ok) entry.resolve(message.data);
      else entry.reject(new Error(message.error || "The plugin reported an error"));
    }
  };
  chan.addEventListener("message", onMessage);

  return {
    get connected() { return connected; },
    get state() { return state; },
    get instanceId() { return instanceId; },
    get handshake() { return handshake; },
    onChange(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    onStateChange(callback) {
      stateListeners.add(callback);
      return () => stateListeners.delete(callback);
    },
    onProgress(callback) {
      progressListeners.add(callback);
      return () => progressListeners.delete(callback);
    },
    markReconnecting() {
      if (!closed && !connected) emitState(BRIDGE_STATES.RECONNECTING);
    },
    sendCancel(operationId, rollback = true) {
      if (closed || !instanceId || !operationId) return false;
      chan.postMessage({ type: "mcp-cancel-op", fileId, to: instanceId, operationId, rollback });
      return true;
    },
    request(type, payload = {}, timeoutMs = 15_000) {
      if (closed) return Promise.reject(new Error("The bridge is closed"));
      if (!instanceId) return Promise.reject(new Error(NOT_CONNECTED));
      const to = instanceId;
      const requestId = `${Date.now().toString(36)}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, timer: null, timeoutMs };
        pending.set(requestId, entry);
        resetPendingTimer(requestId, entry);
        emitState(BRIDGE_STATES.BUSY);
        armLease();
        chan.postMessage({ ...payload, type, fileId, requestId, to });
      });
    },
    close() {
      closed = true;
      chan.removeEventListener("message", onMessage);
      timers.clearTimeout(helloTimer);
      instanceId = null;
      handshake = null;
      for (const entry of pending.values()) { timers.clearTimeout(entry.timer); entry.reject(new Error("The bridge is closed")); }
      pending.clear();
      setConnected(false, BRIDGE_STATES.DISCONNECTED);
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

export function autoConnectView({ pluginConnected, autoload, waitedMs, fallbackMs = 30_000 }) {
  if (pluginConnected) return "connected";
  if (!autoload || autoload === "unavailable" || autoload === "failed") return "manual";
  return waitedMs < fallbackMs ? "connecting" : "manual";
}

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
