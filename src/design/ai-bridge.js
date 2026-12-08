// Design page <-> HTML Hub AI Penpot plugin, over BroadcastChannel("html-hub-design") (same origin as the plugin UI
// relay in src/penpot-plugin/ui.js). Every message carries the Penpot fileId; other files' messages are ignored.
export const CHANNEL_NAME = "html-hub-design";
export const HELLO_TIMEOUT_MS = 10_000;

export function createDesignBridge({ fileId, channel, timers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (...a) => clearTimeout(...a) } }) {
  const chan = channel || new BroadcastChannel(CHANNEL_NAME);
  const pending = new Map(); // requestId -> { resolve, reject, timer }
  const listeners = new Set();
  let connected = false;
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
      timers.clearTimeout(helloTimer);
      helloTimer = timers.setTimeout(() => setConnected(false), HELLO_TIMEOUT_MS);
      setConnected(true);
    } else if (message.type === "result") {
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
    onChange(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    request(type, payload = {}, timeoutMs = 15_000) {
      if (closed) return Promise.reject(new Error("The bridge is closed"));
      const requestId = `${Date.now().toString(36)}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;
      return new Promise((resolve, reject) => {
        const timer = timers.setTimeout(() => {
          pending.delete(requestId);
          reject(new Error("The HTML Hub AI plugin did not answer in time"));
        }, timeoutMs);
        pending.set(requestId, { resolve, reject, timer });
        chan.postMessage({ ...payload, type, fileId, requestId });
      });
    },
    close() {
      closed = true;
      chan.removeEventListener("message", onMessage);
      timers.clearTimeout(helloTimer);
      for (const entry of pending.values()) { timers.clearTimeout(entry.timer); entry.reject(new Error("The bridge is closed")); }
      pending.clear();
      setConnected(false);
      if (!channel) chan.close();
    },
  };
}
