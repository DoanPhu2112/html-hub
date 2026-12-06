// Live editing, browser side: the WebSocket session (reconnects, keepalive, message queue) and the
// pure helpers that decide what to send. No React or Excalidraw here, so it is unit-tested.
//
// What to send: every element whose `version` is higher than the last version this tab sent or
// received for it (`synced`). Remote elements are marked synced when they arrive, so applying them
// never echoes them back; on (re)connect `synced` restarts from the server's state, so anything the
// server missed while the connection was down is sent again.

/** Elements to send: new, or changed since they were last synced. */
export function collectChanges(elements, synced) {
  const changes = [];
  for (const element of elements) {
    const known = synced.get(element.id);
    if (known === undefined || element.version > known) changes.push(element);
  }
  return changes;
}

/** Records that these element versions are known to the server. */
export function markSynced(synced, elements) {
  for (const element of elements) {
    const known = synced.get(element.id);
    if (known === undefined || element.version > known) synced.set(element.id, element.version);
  }
}

export function syncedFrom(elements) {
  const synced = new Map();
  markSynced(synced, elements);
  return synced;
}

/** Image file ids used by elements that are not deleted. */
export function usedFileIds(elements) {
  const ids = new Set();
  for (const element of elements) if (!element.isDeleted && element.type === "image" && typeof element.fileId === "string") ids.add(element.fileId);
  return ids;
}

const PALETTE = ["#e03131", "#2f9e44", "#1971c2", "#f08c00", "#9c36b5", "#0c8599", "#c2255c", "#5c940d", "#6741d9", "#e8590c"];

/** Stable per-person color (cursor, selection outline, avatar). */
export function userColor(userId) {
  const n = Math.abs(Number(userId) || 0);
  const stroke = PALETTE[n % PALETTE.length];
  return { background: stroke, stroke };
}

export function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || "?") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

export function liveUrl(slideId, location) {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/slides/${encodeURIComponent(slideId)}/live`;
}

/** Reconnect delay: 0.5 s, 1 s, 2 s … up to 15 s, with jitter so a server restart is not a stampede. */
export function backoffDelay(attempt, random = Math.random) {
  const base = Math.min(15_000, 500 * 2 ** Math.min(attempt, 5));
  return Math.round(base * (0.75 + random() * 0.5));
}

// Close codes the server uses on purpose.
export const CLOSE_NOT_FOUND = 4404;
export const CLOSE_DELETED = 4410;
export const CLOSE_SIGNIN_EXPIRED = 4401;

/**
 * One live connection per open editor. Server messages and connection events go to a single
 * handler; until one is set they are queued, so nothing is lost between the first `init` and the
 * editor being ready. Connection events are { type: "$open" } and
 * { type: "$close", code, opened, attempt }.
 */
export class LiveSession {
  constructor({ url, WebSocketImpl = globalThis.WebSocket, pingMs = 25_000, timers = globalThis } = {}) {
    this.url = url;
    this.WebSocketImpl = WebSocketImpl;
    this.pingMs = pingMs;
    this.timers = timers;
    this.ws = null;
    this.state = "idle"; // idle | connecting | open | closed | stopped
    this.attempt = 0;
    this.handler = null;
    this.queue = [];
    this.pending = new Map(); // ping id -> resolve
    this.nextId = 1;
    this.lastHeard = 0;
  }

  setHandler(handler) {
    this.handler = handler;
    if (!handler) return;
    const queued = this.queue.splice(0);
    for (const message of queued) handler(message);
  }

  emit(message) {
    if (this.handler) this.handler(message);
    else this.queue.push(message);
  }

  start() {
    if (this.state === "stopped") return;
    this.state = "connecting";
    let opened = false;
    let ws;
    try {
      ws = new this.WebSocketImpl(this.url);
    } catch {
      this.scheduleReconnect(1006, false);
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      opened = true;
      this.state = "open";
      this.lastHeard = Date.now();
      this.startKeepalive();
      this.emit({ type: "$open" });
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      this.lastHeard = Date.now();
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!message || typeof message.type !== "string") return;
      if (message.type === "init") this.attempt = 0;
      if (message.type === "pong") {
        const resolve = this.pending.get(message.id);
        if (resolve) {
          this.pending.delete(message.id);
          resolve(true);
        }
        return;
      }
      this.emit(message);
    };
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopKeepalive();
      this.failPending();
      if (this.state === "stopped") return;
      this.state = "closed";
      const code = event?.code ?? 1006;
      this.emit({ type: "$close", code, opened, attempt: this.attempt });
      if (code === CLOSE_DELETED || code === CLOSE_NOT_FOUND) {
        this.state = "stopped";
        return;
      }
      this.scheduleReconnect(code, opened);
    };
    ws.onerror = () => {}; // onclose follows
  }

  scheduleReconnect(code) {
    // An expired sign-in reconnects at once (the new handshake re-checks Access); the rest back off.
    const delay = code === CLOSE_SIGNIN_EXPIRED ? 0 : backoffDelay(this.attempt);
    this.attempt += 1;
    this.reconnectTimer = this.timers.setTimeout(() => this.start(), delay);
  }

  startKeepalive() {
    this.stopKeepalive();
    this.pingTimer = this.timers.setInterval(() => {
      // Nothing heard for two pings: the connection is dead without having closed. Drop it.
      if (Date.now() - this.lastHeard > this.pingMs * 2 + 5000) {
        this.ws?.close();
        return;
      }
      this.send({ type: "ping" });
    }, this.pingMs);
  }

  stopKeepalive() {
    if (this.pingTimer) this.timers.clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  failPending() {
    for (const resolve of this.pending.values()) resolve(false);
    this.pending.clear();
  }

  get connected() {
    return this.state === "open";
  }

  /** Sends now if connected; returns whether it was sent. */
  send(message) {
    if (!this.ws || this.state !== "open") return false;
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Resolves true once the server has handled everything sent before (one socket keeps order),
   * false if the connection drops or `timeoutMs` passes first. Used before HTTP calls that read
   * the live copy, such as "Save version".
   */
  roundTrip(timeoutMs = 5000) {
    const id = `rt${this.nextId++}`;
    if (!this.send({ type: "ping", id })) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = this.timers.setTimeout(() => {
        this.pending.delete(id);
        resolve(false);
      }, timeoutMs);
      this.pending.set(id, (ok) => {
        this.timers.clearTimeout(timer);
        resolve(ok);
      });
    });
  }

  stop() {
    this.state = "stopped";
    if (this.reconnectTimer) this.timers.clearTimeout(this.reconnectTimer);
    this.stopKeepalive();
    this.failPending();
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {}
  }
}
