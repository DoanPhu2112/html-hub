// Live collaboration for drawings.
//
// Everyone who opens a drawing joins its "room": one shared live copy held in memory, kept on disk
// as live.excalidraw next to the versions, and synced over a WebSocket. Changes are merged per
// element with Excalidraw's own rule (higher `version` wins; on a tie the lower `versionNonce`), so
// edits from several people converge without locks. Deletions are tombstones (isDeleted: true) in
// the live copy and are stripped from saved versions.
//
// Versions stay what they were: named, immutable checkpoints. "Save version" snapshots the live copy;
// when the last person leaves, an edited live copy is saved as an "Autosave" version after a grace
// period. Restoring a version (or saving a whole scene through the API) replaces the live copy for
// everyone: the room's `epoch` goes up and updates from the old epoch are ignored.
//
// This module has no HTTP or SQLite code; the server passes those in (see createLiveHub).
import crypto from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

export const LIVE_FILE_NAME = "live.excalidraw";

const ID_MAX = 200;
const TYPE_MAX = 50;
const COLOR_MAX = 64;
const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_SELECTED_IDS = 1000;
// Token bucket per socket: bursts of RATE_BURST messages, RATE_PER_SECOND sustained.
const RATE_BURST = 300;
const RATE_PER_SECOND = 80;
const MAX_TIMER_MS = 2 ** 31 - 1;

// Same "no visible difference" keys as the editor's diff (src/editor/diff.js).
const FINGERPRINT_IGNORED_KEYS = new Set(["version", "versionNonce", "updated", "seed", "index", "boundElements", "isDeleted", "lastCommittedPoint"]);

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/** Shape check for an element received from a client. Contents are not interpreted. */
export function validateLiveElement(element) {
  return Boolean(
    element && typeof element === "object" && !Array.isArray(element)
    && typeof element.id === "string" && element.id.length > 0 && element.id.length <= ID_MAX
    && typeof element.type === "string" && element.type.length > 0 && element.type.length <= TYPE_MAX
    && Number.isSafeInteger(element.version) && element.version >= 0
    && (element.versionNonce === undefined || Number.isSafeInteger(element.versionNonce)),
  );
}

/** Excalidraw's reconcile rule: does `incoming` replace `existing`? */
export function shouldAccept(existing, incoming) {
  if (!existing) return true;
  if (incoming.version !== existing.version) return incoming.version > existing.version;
  return (incoming.versionNonce ?? 0) < (existing.versionNonce ?? 0);
}

/**
 * Z-order. Excalidraw 0.18 keeps a fractional `index` on every element, and its base-62 digits sort
 * correctly as plain strings. Without indexes everywhere, keep the order elements arrived in.
 */
export function orderElements(elements) {
  const list = [...elements];
  if (!list.every((element) => typeof element.index === "string")) return list;
  return list.sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function canonical(value) {
  if (typeof value === "number") return Number.isFinite(value) ? String(Math.round(value * 1000) / 1000) : "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return value === undefined ? "null" : JSON.stringify(value);
}

/**
 * What the drawing looks like, ignoring bookkeeping (versions, nonces, z-order indexes, deleted
 * elements). Excalidraw bumps versions when it re-measures text after fonts load; that alone must
 * not count as an edit or trigger an autosave.
 */
export function sceneFingerprint(elements, appState = {}) {
  const parts = [];
  for (const element of elements) {
    if (!element || element.isDeleted) continue;
    const visible = {};
    for (const [key, value] of Object.entries(element)) if (!FINGERPRINT_IGNORED_KEYS.has(key)) visible[key] = value;
    parts.push(`${element.id}\u0000${canonical(visible)}`);
  }
  parts.sort();
  parts.push(`bg\u0000${appState?.viewBackgroundColor ?? ""}`);
  return crypto.createHash("sha256").update(parts.join("\n")).digest("hex");
}

/** A saved version of the live copy: no tombstones, only the files its images still use. */
export function snapshotScene({ elements, appState, files }) {
  const visible = orderElements(elements).filter((element) => !element.isDeleted);
  const used = new Set(visible.map((element) => element.fileId).filter((id) => typeof id === "string"));
  const keptFiles = {};
  for (const [id, file] of Object.entries(files || {})) if (used.has(id)) keptFiles[id] = file;
  return { type: "excalidraw", version: 2, source: "html-hub", elements: visible, appState: appState || {}, files: keptFiles };
}

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/** Keeps only the presence fields other people's editors render. Returns null if nothing valid. */
export function sanitizePresence(input) {
  if (!input || typeof input !== "object") return null;
  const presence = {};
  if (input.pointer === null) presence.pointer = null;
  else if (input.pointer && finite(input.pointer.x) && finite(input.pointer.y)) {
    presence.pointer = { x: input.pointer.x, y: input.pointer.y, tool: input.pointer.tool === "laser" ? "laser" : "pointer" };
  }
  if (input.button === "up" || input.button === "down") presence.button = input.button;
  if (input.selectedElementIds && typeof input.selectedElementIds === "object" && !Array.isArray(input.selectedElementIds)) {
    const ids = {};
    for (const id of Object.keys(input.selectedElementIds).slice(0, MAX_SELECTED_IDS)) {
      if (id.length <= ID_MAX && input.selectedElementIds[id] === true) ids[id] = true;
    }
    presence.selectedElementIds = ids;
  }
  return Object.keys(presence).length > 0 ? presence : null;
}

export function validFileId(id) {
  return typeof id === "string" && FILE_ID_PATTERN.test(id);
}

function sanitizeFile(id, file) {
  if (!file || typeof file !== "object") return null;
  if (typeof file.dataURL !== "string" || !file.dataURL.startsWith("data:")) return null;
  if (typeof file.mimeType !== "string" || file.mimeType.length > 100) return null;
  return { id, mimeType: file.mimeType, dataURL: file.dataURL, created: finite(file.created) ? file.created : Date.now() };
}

// ---------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------

/**
 * deps:
 *   loadBase(slideId)        -> { version, scene } for the latest version of a live drawing, else null
 *   livePath(slideId)        -> absolute path of the drawing's live.excalidraw (or null)
 *   appendVersion(slideId, { content, authorId, description, eventType })
 *                            -> { version, info } or { code: "no_changes", currentVersion }
 *   onPersist(slideId)       -> called after the live copy was written (e.g. to bump "updated")
 *   persistMs, autosaveGraceMs, maxSceneBytes, maxElements, maxFileBytes, log
 */
export function createLiveHub(deps) {
  const {
    loadBase, livePath, appendVersion, onPersist = () => {},
    persistMs = 1500, autosaveGraceMs = 30_000, maxSceneBytes = 50 * 1024 * 1024, maxElements = 20_000,
    maxFileBytes = 20 * 1024 * 1024, log = console,
  } = deps;
  const rooms = new Map();

  const encode = (message) => JSON.stringify(message);
  const send = (ws, message) => {
    try {
      ws.send(typeof message === "string" ? message : encode(message));
    } catch {}
  };
  const broadcast = (room, message, except = null) => {
    const payload = encode(message);
    for (const ws of room.sockets) if (ws !== except) send(ws, payload);
  };

  function elementBytes(element) {
    return JSON.stringify(element).length;
  }

  function fillRoom(room, scene) {
    room.elements = new Map();
    room.sizes = new Map();
    room.bytes = 0;
    for (const element of Array.isArray(scene.elements) ? scene.elements : []) {
      if (!validateLiveElement(element)) continue;
      const size = elementBytes(element);
      room.elements.set(element.id, element);
      room.sizes.set(element.id, size);
      room.bytes += size;
    }
    room.files = {};
    for (const [id, file] of Object.entries(scene.files || {})) {
      const clean = validFileId(id) && sanitizeFile(id, file);
      if (!clean) continue;
      room.files[id] = clean;
      room.bytes += clean.dataURL.length;
    }
    room.appState = scene.appState && typeof scene.appState === "object" && !Array.isArray(scene.appState) ? scene.appState : {};
  }

  const fingerprint = (room) => sceneFingerprint(room.elements.values(), room.appState);
  const isEdited = (room) => fingerprint(room) !== room.baseFingerprint;

  function readLiveFile(slideId) {
    const file = livePath(slideId);
    if (!file || !existsSync(file)) return null;
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      return data && Array.isArray(data.elements) ? data : null;
    } catch (error) {
      log.warn?.(`[live] ignoring unreadable ${file}: ${error.message}`);
      return null;
    }
  }

  function loadRoom(slideId) {
    const base = loadBase(slideId);
    if (!base) return null;
    let live = readLiveFile(slideId);
    // A live copy belongs to the version it started from. A mismatch means a version was written
    // but the live file was not replaced (a crash in between): the version is the truth.
    if (live && live.live?.baseVersion !== base.version) {
      log.warn?.(`[live] ${slideId}: live copy was based on v${live.live?.baseVersion}, latest is v${base.version}; using the version`);
      live = null;
    }
    const room = {
      slideId,
      epoch: Number.isSafeInteger(live?.live?.epoch) ? live.live.epoch : 1,
      baseVersion: base.version,
      baseFingerprint: sceneFingerprint(Array.isArray(base.scene.elements) ? base.scene.elements : [], base.scene.appState),
      lastEditorUserId: Number.isSafeInteger(live?.live?.lastEditorUserId) ? live.live.lastEditorUserId : null,
      sockets: new Set(),
      persistTimer: null,
      idleTimer: null,
      dirtyDisk: false,
      lastEdited: false,
    };
    fillRoom(room, live || base.scene);
    room.lastEdited = isEdited(room);
    rooms.set(slideId, room);
    return room;
  }

  /** The loaded room, or loads it (from live.excalidraw, else the latest version). Null if not a live drawing. */
  function getRoom(slideId) {
    return rooms.get(slideId) || loadRoom(slideId);
  }

  /** Only rooms that may hold live edits: loaded, or with a live file on disk. */
  function peekRoom(slideId) {
    if (rooms.has(slideId)) return rooms.get(slideId);
    const file = livePath(slideId);
    return file && existsSync(file) ? loadRoom(slideId) : null;
  }

  function persist(room) {
    clearTimeout(room.persistTimer);
    room.persistTimer = null;
    if (room.dirtyDisk) {
      const file = livePath(room.slideId);
      if (file) {
        const content = encode({
          type: "excalidraw", version: 2, source: "html-hub-live",
          elements: orderElements(room.elements.values()), appState: room.appState, files: room.files,
          live: { epoch: room.epoch, baseVersion: room.baseVersion, lastEditorUserId: room.lastEditorUserId },
        });
        try {
          const temp = `${file}.${process.pid}.tmp`;
          writeFileSync(temp, content);
          renameSync(temp, file);
          room.dirtyDisk = false;
          onPersist(room.slideId);
        } catch (error) {
          log.error?.(`[live] could not write ${file}: ${error.message}`);
        }
      }
    }
    const edited = isEdited(room);
    if (edited !== room.lastEdited) {
      room.lastEdited = edited;
      broadcast(room, { type: "status", editedSinceVersion: edited });
    }
  }

  function schedulePersist(room) {
    room.dirtyDisk = true;
    // Fixed delay from the first unsaved change: at most one write per persistMs while editing.
    if (!room.persistTimer) room.persistTimer = setTimeout(() => persist(room), persistMs);
  }

  /** With nobody connected: after the grace period, autosave edits and drop the room from memory. */
  function scheduleIdle(room) {
    clearTimeout(room.idleTimer);
    room.idleTimer = null;
    if (room.sockets.size > 0) return;
    room.idleTimer = setTimeout(() => {
      room.idleTimer = null;
      if (room.sockets.size > 0 || rooms.get(room.slideId) !== room) return;
      // A timer callback: an exception here would be uncaught, so contain it. The live copy stays on
      // disk either way, and the next time the room empties it is tried again.
      try {
        if (room.lastEditorUserId !== null && isEdited(room)) {
          const result = commit(room, { authorId: room.lastEditorUserId, description: "Autosave (live edits)", eventType: "version_autosaved" });
          if (result.code && result.code !== "no_changes") log.warn?.(`[live] ${room.slideId}: autosave failed (${result.code})`);
        }
      } catch (error) {
        log.error?.(`[live] ${room.slideId}: autosave failed: ${error.message}`);
      }
      persist(room);
      rooms.delete(room.slideId);
    }, Math.min(autosaveGraceMs, MAX_TIMER_MS));
  }

  function commit(room, { authorId, description, eventType }) {
    if (!isEdited(room)) return { code: "no_changes", currentVersion: room.baseVersion };
    const content = encode(snapshotScene({ elements: room.elements.values(), appState: room.appState, files: room.files }));
    if (Buffer.byteLength(content) > maxSceneBytes) return { code: "too_large" };
    const result = appendVersion(room.slideId, { content, authorId, description, eventType });
    if (!result.version) return result;
    room.baseVersion = result.version;
    room.baseFingerprint = fingerprint(room);
    room.dirtyDisk = true; // the live file records which version it is based on
    persist(room);
    room.lastEdited = false;
    broadcast(room, { type: "version-saved", version: result.info, currentVersion: result.version, editedSinceVersion: false });
    return result;
  }

  function roomState(room) {
    return {
      epoch: room.epoch,
      elements: orderElements(room.elements.values()),
      viewBackgroundColor: typeof room.appState.viewBackgroundColor === "string" ? room.appState.viewBackgroundColor : undefined,
      fileIds: Object.keys(room.files),
      baseVersion: room.baseVersion,
      editedSinceVersion: room.lastEdited,
    };
  }

  const peerOf = (ws) => ({ socketId: ws.data.socketId, userId: ws.data.user.id, name: ws.data.user.name });

  function handleUpdate(ws, room, message) {
    if (message.epoch !== room.epoch) return; // sent before a restore reached this client
    const incoming = Array.isArray(message.elements) ? message.elements : [];
    if (incoming.length > maxElements) return send(ws, { type: "error", code: "too_many", error: `At most ${maxElements} elements per update` });

    const accepted = [];
    let bytes = room.bytes;
    let added = 0;
    for (const element of incoming) {
      if (!validateLiveElement(element)) continue;
      const existing = room.elements.get(element.id);
      if (!shouldAccept(existing, element)) continue;
      const size = elementBytes(element);
      bytes += size - (room.sizes.get(element.id) || 0);
      if (!existing) added += 1;
      accepted.push([element, size]);
    }
    // Tombstones count too, so allow some headroom over the per-scene limit.
    if (room.elements.size + added > maxElements * 2) {
      return send(ws, { type: "error", code: "too_many", error: `The drawing has too many elements (max ${maxElements})` });
    }
    if (bytes > maxSceneBytes) return send(ws, { type: "error", code: "too_large", error: "The drawing is too large to sync; that change was not shared" });

    let background;
    if (typeof message.viewBackgroundColor === "string" && message.viewBackgroundColor.length <= COLOR_MAX
      && message.viewBackgroundColor !== room.appState.viewBackgroundColor) {
      background = message.viewBackgroundColor;
      room.appState = { ...room.appState, viewBackgroundColor: background };
    }
    if (accepted.length === 0 && background === undefined) return;

    for (const [element, size] of accepted) {
      room.elements.set(element.id, element);
      room.sizes.set(element.id, size);
    }
    room.bytes = bytes;
    room.lastEditorUserId = ws.data.user.id;
    schedulePersist(room);
    broadcast(room, {
      type: "update", epoch: room.epoch, from: ws.data.socketId,
      elements: accepted.map(([element]) => element), viewBackgroundColor: background,
    }, ws);
  }

  function takeToken(ws) {
    const now = Date.now();
    const bucket = ws.data.bucket || (ws.data.bucket = { tokens: RATE_BURST, at: now });
    bucket.tokens = Math.min(RATE_BURST, bucket.tokens + ((now - bucket.at) / 1000) * RATE_PER_SECOND);
    bucket.at = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  const websocket = {
    open(ws) {
      const room = getRoom(ws.data.slideId);
      if (!room) {
        send(ws, { type: "error", code: "not_found", error: "Drawing not found" });
        ws.close(4404, "not found");
        return;
      }
      clearTimeout(room.idleTimer);
      room.idleTimer = null;
      const peers = [...room.sockets].map((other) => ({ ...peerOf(other), presence: other.data.presence || null }));
      room.sockets.add(ws);
      send(ws, { type: "init", you: peerOf(ws), peers, ...roomState(room) });
      broadcast(room, { type: "peer-joined", ...peerOf(ws) }, ws);
      // The Access token behind this connection expires; reconnecting checks the sign-in again.
      if (ws.data.expiresAt) {
        const delay = Math.max(0, ws.data.expiresAt - Date.now());
        ws.data.expiryTimer = setTimeout(() => ws.close(4401, "sign-in expired"), Math.min(delay, MAX_TIMER_MS));
      }
    },

    message(ws, raw) {
      const room = rooms.get(ws.data.slideId);
      if (!room || !room.sockets.has(ws)) return;
      if (!takeToken(ws)) {
        send(ws, { type: "error", code: "rate_limited", error: "Too many messages" });
        ws.close(1008, "rate limited");
        return;
      }
      if (typeof raw !== "string") return;
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        return;
      }
      if (!message || typeof message !== "object") return;
      if (message.type === "ping") return send(ws, { type: "pong", id: message.id });
      if (message.type === "update") return handleUpdate(ws, room, message);
      if (message.type === "presence") {
        const presence = sanitizePresence(message);
        if (!presence) return;
        ws.data.presence = { ...ws.data.presence, ...presence };
        broadcast(room, { type: "presence", socketId: ws.data.socketId, ...presence }, ws);
      }
    },

    close(ws) {
      clearTimeout(ws.data.expiryTimer);
      const room = rooms.get(ws.data.slideId);
      if (!room || !room.sockets.delete(ws)) return;
      broadcast(room, { type: "peer-left", socketId: ws.data.socketId });
      if (room.sockets.size === 0) {
        persist(room);
        scheduleIdle(room);
      }
    },
  };

  return {
    websocket,

    newSocketId: () => crypto.randomBytes(6).toString("hex"),

    /** "Save version": snapshot the live copy as a new version. */
    commitVersion(slideId, { authorId, description, eventType = "version_saved" }) {
      const room = getRoom(slideId);
      if (!room) return { code: "not_found" };
      const result = commit(room, { authorId, description, eventType });
      scheduleIdle(room);
      return result;
    },

    /** The live elements in drawing order (unsaved edits included, tombstones not). Null if not a live drawing. */
    readElements(slideId) {
      const room = getRoom(slideId);
      if (!room) return null;
      const elements = orderElements(room.elements.values()).filter((element) => !element.isDeleted);
      scheduleIdle(room);
      return elements;
    },

    /**
     * An edit made on the server (MCP), merged like one more person's edit: open editors keep their own work.
     * `change(elements)` gets every element, tombstones included, and returns the next list; changed elements must
     * be new objects with a higher version. Unsaved edits by others become their own version first, then this one is
     * saved. Synchronous, so nobody's update runs in between.
     */
    applyEdit(slideId, { authorId, description, change }) {
      const room = getRoom(slideId);
      if (!room) return { code: "not_found" };
      try {
        const changed = change(orderElements(room.elements.values())).filter((element) => room.elements.get(element.id) !== element);
        if (changed.length === 0) return { code: "no_changes", currentVersion: room.baseVersion };
        let bytes = room.bytes;
        let added = 0;
        const sizes = new Map();
        for (const element of changed) {
          const existing = room.elements.get(element.id);
          if (!validateLiveElement(element) || !shouldAccept(existing, element)) throw new Error(`invalid edit of ${element?.id}`);
          sizes.set(element.id, elementBytes(element));
          bytes += sizes.get(element.id) - (room.sizes.get(element.id) || 0);
          if (!existing) added += 1;
        }
        if (room.elements.size + added > maxElements * 2 || bytes > maxSceneBytes) return { code: "too_large" };

        const kept = commit(room, { authorId: room.lastEditorUserId ?? authorId, description: "Unsaved live edits (kept before a Claude edit)", eventType: "version_autosaved" });
        if (kept.code && kept.code !== "no_changes") return kept;
        for (const element of changed) {
          room.elements.set(element.id, element);
          room.sizes.set(element.id, sizes.get(element.id));
        }
        room.bytes = bytes;
        room.lastEditorUserId = authorId;
        room.dirtyDisk = true;
        broadcast(room, { type: "update", epoch: room.epoch, from: null, elements: changed });
        return commit(room, { authorId, description, eventType: "version_saved" });
      } finally {
        scheduleIdle(room);
      }
    },

    /** Before the live copy is replaced: keep unsaved live edits as a version. No-op without any. */
    preserveEdits(slideId, { authorId, description }) {
      const room = peekRoom(slideId);
      if (!room) return { code: "no_changes" };
      const result = commit(room, { authorId: room.lastEditorUserId ?? authorId, description, eventType: "version_autosaved" });
      scheduleIdle(room);
      return result;
    },

    /** A new version replaced the drawing (restore, API save): everyone gets it as the live copy. */
    replace(slideId, scene, version, details = {}) {
      const room = rooms.get(slideId);
      if (!room) {
        const file = livePath(slideId);
        if (file) rmSync(file, { force: true });
        return;
      }
      room.epoch += 1;
      fillRoom(room, scene);
      room.baseVersion = version;
      room.baseFingerprint = fingerprint(room);
      room.lastEdited = false;
      room.dirtyDisk = true;
      persist(room);
      // details: { reason: "restored" | "saved", by: name, restoredVersion? }
      broadcast(room, { type: "reset", ...details, ...roomState(room) });
      scheduleIdle(room);
    },

    /** The drawing was deleted: tell everyone and close the room. */
    close(slideId) {
      const room = rooms.get(slideId);
      if (!room) return;
      clearTimeout(room.persistTimer);
      clearTimeout(room.idleTimer);
      rooms.delete(slideId);
      broadcast(room, { type: "deleted" });
      for (const ws of room.sockets) ws.close(4410, "deleted");
      room.sockets.clear();
    },

    putFile(slideId, fileId, file) {
      if (!validFileId(fileId)) return { status: 400, error: "Invalid file id" };
      const room = getRoom(slideId);
      if (!room) return { status: 404, error: "Drawing not found" };
      if (room.files[fileId]) return { status: 200 };
      const clean = sanitizeFile(fileId, file);
      if (!clean) return { status: 400, error: "Invalid file" };
      if (clean.dataURL.length > maxFileBytes) return { status: 413, error: "Image is too large" };
      if (room.bytes + clean.dataURL.length > maxSceneBytes) return { status: 413, error: "The drawing is too large" };
      room.files[fileId] = clean;
      room.bytes += clean.dataURL.length;
      schedulePersist(room);
      broadcast(room, { type: "file-added", id: fileId });
      scheduleIdle(room);
      return { status: 201 };
    },

    getFile(slideId, fileId) {
      if (!validFileId(fileId)) return null;
      const room = getRoom(slideId);
      if (!room) return null;
      scheduleIdle(room);
      return room.files[fileId] || null;
    },

    /** On startup: live copies left by the last run get their autosave check once the grace period passes. */
    resume(slideIds) {
      for (const slideId of slideIds) {
        const room = peekRoom(slideId);
        if (room) scheduleIdle(room);
      }
    },

    /** Write every pending live copy now (shutdown). */
    flushAll() {
      for (const room of rooms.values()) if (room.dirtyDisk) persist(room);
    },

    get roomCount() {
      return rooms.size;
    },
  };
}
