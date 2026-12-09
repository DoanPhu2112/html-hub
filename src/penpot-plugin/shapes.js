// Pure shape logic of the HTML Hub AI Penpot plugin: summarize the current page for the model and apply
// its changes. Takes the `penpot` global as a parameter (no globals, no secrets) so it can be tested with
// an in-memory fake. Field names follow src/ai-design.js; Plugin API names follow the Penpot spike notes.

export const PREVIEW_NAME = "AI preview — not applied";
export const MAX_SHAPES = 2000;
export const MAX_TEXT = 2000;
const ROOT_ID = "00000000-0000-0000-0000-000000000000";
const TYPE_FROM_PENPOT = { board: "board", rectangle: "rect", ellipse: "ellipse", text: "text", group: "group" };
const ALIGNS = ["start", "center", "end", "stretch", "space-between"];
const TEXT_ALIGNS = ["left", "center", "right", "justify"];

const int = (value) => (typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined);
const clean = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const num = (value) => {
  const parsed = typeof value === "number" ? value : parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

function parentIdOf(shape) {
  const id = shape.parent && shape.parent.id;
  return id && id !== ROOT_ID ? id : undefined;
}

/** Ids of the preview group and everything inside it. */
function previewIds(shapes) {
  const byId = new Map(shapes.map((shape) => [shape.id, shape]));
  const inside = new Map();
  const check = (shape) => {
    if (inside.has(shape.id)) return inside.get(shape.id);
    inside.set(shape.id, false); // guards against cycles
    const parent = byId.get(parentIdOf(shape));
    const result = (shape.type === "group" && shape.name === PREVIEW_NAME) || (parent ? check(parent) : false);
    inside.set(shape.id, result);
    return result;
  };
  shapes.forEach(check);
  return new Set([...inside].filter(([, flag]) => flag).map(([id]) => id));
}

function layoutOf(shape) {
  const flex = shape.flex;
  if (!flex) return undefined;
  const direction = String(flex.dir || "").startsWith("column") ? "column" : String(flex.dir || "").startsWith("row") ? "row" : undefined;
  return clean({
    direction,
    gap: int(direction === "column" ? flex.rowGap : flex.columnGap),
    padding: int(flex.topPadding),
    alignItems: ALIGNS.includes(flex.alignItems) ? flex.alignItems : undefined,
    justifyContent: ALIGNS.includes(flex.justifyContent) ? flex.justifyContent : undefined,
  });
}

function summarizeShape(shape, type, parentId) {
  const fill = shape.fills && shape.fills[0] && shape.fills[0].fillColor;
  const stroke = shape.strokes && shape.strokes[0];
  const isText = type === "text";
  const layout = type === "board" ? layoutOf(shape) : undefined;
  return clean({
    id: shape.id, type, name: shape.name, parentId,
    x: int(shape.x), y: int(shape.y), width: int(shape.width), height: int(shape.height),
    fill: isText ? undefined : fill,
    stroke: stroke && stroke.strokeColor,
    strokeWidth: stroke ? int(stroke.strokeWidth) : undefined,
    radius: type === "board" || type === "rect" ? int(shape.borderRadius) : undefined,
    opacity: typeof shape.opacity === "number" && shape.opacity !== 1 ? Math.round(shape.opacity * 100) / 100 : undefined,
    text: isText && typeof shape.characters === "string" ? shape.characters.slice(0, MAX_TEXT) : undefined,
    fontSize: isText ? int(num(shape.fontSize)) : undefined,
    // Mixed styles read back as the string "mixed" in Penpot 2.19: not a weight the AI can use.
    fontWeight: isText && shape.fontWeight && shape.fontWeight !== "mixed" ? String(shape.fontWeight) : undefined,
    textAlign: isText && TEXT_ALIGNS.includes(shape.align) ? shape.align : undefined,
    textColor: isText ? fill : undefined,
    layout: layout && Object.keys(layout).length ? layout : undefined,
  });
}

/** The page as the model sees it: known shape types, integers, absolute coordinates, no preview group. */
export function summarizePage(penpot) {
  const all = penpot.currentPage.findShapes();
  const hidden = previewIds(all);
  const visible = all.filter((shape) => !hidden.has(shape.id) && TYPE_FROM_PENPOT[shape.type]);
  const ids = new Set(visible.map((shape) => shape.id));
  return visible.slice(0, MAX_SHAPES).map((shape) => {
    const parentId = parentIdOf(shape);
    return summarizeShape(shape, TYPE_FROM_PENPOT[shape.type], ids.has(parentId) ? parentId : undefined);
  });
}

const GEOMETRY_KEYS = ["x", "y", "width", "height", "text", "fill"];

function changedSince(current, basis) {
  return GEOMETRY_KEYS.some((key) => current[key] !== basis[key]);
}

function setFill(shape, color) {
  const old = (shape.fills && shape.fills[0]) || {};
  shape.fills = [{ ...old, fillColor: color, fillOpacity: old.fillOpacity ?? 1 }];
}

function setStroke(shape, color, width) {
  const old = (shape.strokes && shape.strokes[0]) || { strokeStyle: "solid", strokeAlignment: "inner", strokeOpacity: 1 };
  shape.strokes = [{ ...old, strokeColor: color ?? old.strokeColor ?? "#000000", strokeWidth: width ?? old.strokeWidth ?? 1 }];
}

function setLayout(board, layout) {
  const flex = board.flex || board.addFlexLayout();
  if (layout.direction) flex.dir = layout.direction;
  if (layout.gap !== undefined) { flex.rowGap = layout.gap; flex.columnGap = layout.gap; }
  if (layout.padding !== undefined) {
    flex.topPadding = layout.padding; flex.rightPadding = layout.padding;
    flex.bottomPadding = layout.padding; flex.leftPadding = layout.padding;
  }
  if (layout.alignItems) flex.alignItems = layout.alignItems;
  if (layout.justifyContent) flex.justifyContent = layout.justifyContent;
}

/** Style fields shared by create and update. `isText` shapes take their colour from textColor. */
function applyStyle(shape, entry, isText) {
  if (isText) {
    if (entry.text !== undefined) shape.characters = entry.text;
    if (entry.fontSize !== undefined) shape.fontSize = String(entry.fontSize);
    if (entry.fontWeight !== undefined) shape.fontWeight = String(entry.fontWeight);
    if (entry.textAlign !== undefined) shape.align = entry.textAlign;
    if (entry.textColor !== undefined) setFill(shape, entry.textColor);
  } else if (entry.fill !== undefined) {
    setFill(shape, entry.fill);
  }
  if (entry.stroke !== undefined || entry.strokeWidth !== undefined) setStroke(shape, entry.stroke, entry.strokeWidth);
  if (entry.radius !== undefined) shape.borderRadius = entry.radius;
  if (entry.opacity !== undefined) shape.opacity = entry.opacity;
  if (entry.name !== undefined) shape.name = entry.name;
  if (entry.layout !== undefined && shape.type === "board") setLayout(shape, entry.layout);
}

function place(penpot, shape, parent, x, y) {
  if (parent) {
    parent.appendChild(shape);
    // Penpot 2.19: appendChild puts the child at the BOTTOM of its board (checked in a real browser), so the first
    // shape of an answer (usually the background) would hide everything after it. Later shapes go on top, as the
    // AI means. Not in flex boards: there the stack order is the flow order, and appending keeps it.
    if (!parent.flex && typeof shape.bringToFront === "function") shape.bringToFront();
  }
  else if (shape.parent && shape.parent.id !== ROOT_ID && penpot.root) penpot.root.appendChild(shape);
  if (x !== undefined) shape.x = x;
  if (y !== undefined) shape.y = y;
}

/** Parents before children, by parentId among the new shapes; anything left over (cycles) goes last. */
function orderAdds(adds) {
  const ids = new Set(adds.map((entry) => entry.id));
  const done = new Set();
  const ordered = [];
  let pending = adds;
  while (pending.length) {
    const ready = pending.filter((entry) => !ids.has(entry.parentId) || done.has(entry.parentId));
    const batch = ready.length ? ready : pending;
    for (const entry of batch) { ordered.push(entry); done.add(entry.id); }
    pending = pending.filter((entry) => !batch.includes(entry));
  }
  return sortFlexSiblings(ordered);
}

/**
 * A flex board lays its children out in child order, not by their x/y, so the add order must follow the proposed
 * geometry (the model may list the button before the title): siblings of a flex board are created by y (column) or x
 * (row), reversed for the *-reverse directions. Each sibling keeps one of the slots the group already had.
 */
function sortFlexSiblings(ordered) {
  const byId = new Map(ordered.map((entry) => [entry.id, entry]));
  const groups = new Map();
  ordered.forEach((entry, index) => {
    const dir = byId.has(entry.parentId) && byId.get(entry.parentId).layout && byId.get(entry.parentId).layout.direction;
    if (dir !== "row" && dir !== "column" && dir !== "row-reverse" && dir !== "column-reverse") return;
    if (!groups.has(entry.parentId)) groups.set(entry.parentId, { dir, slots: [], entries: [] });
    const group = groups.get(entry.parentId);
    group.slots.push(index);
    group.entries.push(entry);
  });
  const result = [...ordered];
  for (const { dir, slots, entries } of groups.values()) {
    const axis = dir.startsWith("column") ? "y" : "x";
    const sign = dir.endsWith("reverse") ? -1 : 1;
    const sorted = entries
      .map((entry, i) => ({ entry, i }))
      .sort((a, b) => sign * ((a.entry[axis] ?? 0) - (b.entry[axis] ?? 0)) || a.i - b.i);
    slots.forEach((slot, i) => { result[slot] = sorted[i].entry; });
  }
  return result;
}

const CREATE = { board: "createBoard", rect: "createRectangle", ellipse: "createEllipse", image: "createRectangle" };

/** Creates one shape from an add entry (summary fields), inside `parent` when given. */
const imageMissing = (imageId) => new Error(`The picture for image ${JSON.stringify(String(imageId))} did not reach Penpot: attach it again`);

// `media`: imageId -> the ImageData Penpot returned when the picture was uploaded (see prepareMedia).
function createShape(penpot, entry, parent, track, media) {
  if (entry.type === "image" && !(media && media[entry.imageId])) throw imageMissing(entry.imageId);
  const create = entry.type === "text" ? () => penpot.createText(entry.text) : penpot[CREATE[entry.type]] && (() => penpot[CREATE[entry.type]]());
  const shape = create && create();
  if (!shape) return null;
  if (track) track.push(shape);
  shape.resize(entry.width, entry.height);
  if (entry.type === "text") shape.growType = "fixed";
  place(penpot, shape, parent, entry.x, entry.y);
  applyStyle(shape, entry, entry.type === "text");
  if (entry.type === "image") shape.fills = [{ fillOpacity: 1, fillImage: media[entry.imageId] }];
  return shape;
}

/**
 * Applies { add, update, delete } in one undo block. Updates/deletes of shapes that changed since the summary
 * (`basis`), vanished, or sit in the preview group are skipped and listed.
 * → { created: { tempId: penpotId }, skipped: string[] }
 */
const DROPPED_WRITES = "Penpot ignored the changes (the AI plugin has no write access yet): reload the design and try again";

// Penpot silently ignores a plugin's writes when the plugin was not in the plugin list loaded at page start.
// Probe with the name: layouts move shapes, so x/y cannot be trusted, but nothing rewrites a name.
function writesWork(shape) {
  const original = shape.name;
  const probe = `${original || ""}\u200b`;
  shape.name = probe;
  const works = shape.name === probe;
  if (works) shape.name = original;
  return works;
}

export function applyChanges(penpot, changes, basis, media) {
  const created = {};
  const skipped = [];
  const unmoved = [];
  const basisById = new Map((basis || []).map((item) => [item.id, item]));
  const block = penpot.history.undoBlockBegin();
  try {
    const hidden = previewIds(penpot.currentPage.findShapes());
    const live = (id) => {
      const shape = penpot.currentPage.getShapeById ? penpot.currentPage.getShapeById(id) : penpot.getShapeById(id);
      return shape && !hidden.has(shape.id) ? shape : null;
    };
    const parentFor = (parentId) => (parentId ? (created[parentId] ? live(created[parentId]) : live(parentId)) : null);
    // Staleness is judged once, before any change, so earlier updates (which move children) cannot cause false skips.
    const stale = new Set();
    const targets = new Map();
    for (const id of [...(changes.update || []).map((entry) => entry.id), ...(changes.delete || [])]) {
      if (targets.has(id) || stale.has(id)) continue;
      const shape = live(id);
      const before = basisById.get(id);
      const type = shape && TYPE_FROM_PENPOT[shape.type];
      if (!shape || !before || !type || changedSince(summarizeShape(shape, type, undefined), before)) {
        stale.add(id);
        skipped.push(id);
      } else targets.set(id, shape);
    }
    const target = (id) => targets.get(id) || null;
    const firstTarget = targets.values().next().value;
    if (firstTarget && !writesWork(firstTarget)) throw new Error(DROPPED_WRITES);

    const made = [];
    let checked = !!firstTarget;
    for (const entry of orderAdds(changes.add || [])) {
      const shape = createShape(penpot, entry, parentFor(entry.parentId), made, media);
      if (shape) created[entry.id] = shape.id;
      if (shape && !checked) {
        checked = true;
        if (!writesWork(shape)) {
          for (const item of made.reverse()) { try { item.remove(); } catch {} }
          throw new Error(DROPPED_WRITES);
        }
      }
    }

    for (const entry of changes.update || []) {
      const shape = target(entry.id);
      if (!shape) continue;
      const x = entry.x ?? shape.x;
      const y = entry.y ?? shape.y;
      if (entry.width !== undefined || entry.height !== undefined) shape.resize(entry.width ?? shape.width, entry.height ?? shape.height);
      if (entry.parentId !== undefined) {
        const parent = parentFor(entry.parentId);
        place(penpot, shape, parent, x, y);
        // Penpot 2.19: root.appendChild does not move a shape out of its board (checked in a real browser): report it.
        if (!parent) {
          const now = live(shape.id);
          if (now && parentIdOf(now) !== undefined) unmoved.push(shape.id);
        }
      }
      else {
        if (entry.x !== undefined) shape.x = entry.x;
        if (entry.y !== undefined) shape.y = entry.y;
      }
      applyStyle(shape, entry, shape.type === "text");
    }

    for (const id of changes.delete || []) {
      const shape = target(id);
      if (shape) shape.remove();
    }
  } finally {
    penpot.history.undoBlockFinish(block);
  }
  return { created, skipped, unmoved };
}

export const PREVIEW_KEY = "html-hub:preview";
const DELETE_COLOR = "#e03131";

const findShape = (penpot, id) =>
  (penpot.currentPage.getShapeById ? penpot.currentPage.getShapeById(id) : penpot.getShapeById(id)) || null;

const isPreviewGroup = (shape) => !!shape && shape.type === "group" && shape.name === PREVIEW_NAME;

/**
 * Draws the proposed changes as ONE locked group; existing shapes are never touched: new shapes as proposed,
 * updated shapes as half-transparent copies, deleted shapes as red outlines. → the group's id.
 */
export function buildPreview(penpot, changes, messageId, media) {
  const created = [];
  const existing = new Set(penpot.currentPage.findShapes().map((shape) => shape.id));
  try {
    return buildPreviewInto(penpot, changes, messageId, created, media);
  } catch (error) {
    // Leave the page as it was: drop everything this build made (the group last created, if any, is in the list).
    // Also anything new on the page (e.g. a group that group() made before failing).
    const leftovers = penpot.currentPage.findShapes().filter((shape) => !existing.has(shape.id));
    for (const shape of [...created.reverse(), ...leftovers]) {
      try { shape.remove(); } catch { /* already gone with its parent */ }
    }
    throw error;
  }
}

function buildPreviewInto(penpot, changes, messageId, created, media) {
  const hidden = previewIds(penpot.currentPage.findShapes());
  // Writes dropped (plugin not in the page-start plugin list): stop before drawing a preview nobody can clean up.
  const probe = penpot.currentPage.findShapes().find((shape) => !hidden.has(shape.id));
  if (probe && !writesWork(probe)) throw new Error(DROPPED_WRITES);
  let checked = !!probe;
  const members = [];
  const made = new Map(); // add id -> preview shape
  const addIds = new Set((changes.add || []).map((entry) => entry.id));
  for (const entry of orderAdds(changes.add || [])) {
    const inside = addIds.has(entry.parentId) ? made.get(entry.parentId) : null;
    // Parents outside the new shapes are not used: the preview sits beside the page content, in absolute coordinates.
    const shape = createShape(penpot, { ...entry, parentId: undefined }, inside || null, created, media);
    if (!shape) continue;
    if (!checked) {
      checked = true;
      if (!writesWork(shape)) throw new Error(DROPPED_WRITES);
    }
    made.set(entry.id, shape);
    if (!inside) members.push(shape);
  }
  for (const entry of changes.update || []) {
    const original = findShape(penpot, entry.id);
    const type = original && !hidden.has(original.id) && TYPE_FROM_PENPOT[original.type];
    if (!type || type === "group") continue;
    const merged = { ...summarizeShape(original, type, undefined), ...entry, parentId: undefined, opacity: 0.5 };
    const copy = createShape(penpot, merged, null, created);
    if (copy) members.push(copy);
  }
  for (const id of changes.delete || []) {
    const original = findShape(penpot, id);
    if (!original || hidden.has(original.id) || !TYPE_FROM_PENPOT[original.type]) continue;
    const outline = penpot.createRectangle();
    created.push(outline);
    outline.resize(original.width, original.height);
    outline.x = original.x;
    outline.y = original.y;
    outline.fills = [];
    outline.strokes = [{ strokeColor: DELETE_COLOR, strokeWidth: 2, strokeOpacity: 1, strokeStyle: "solid", strokeAlignment: "outer" }];
    outline.name = `Deleted: ${original.name}`;
    members.push(outline);
  }
  if (!members.length) throw new Error("Nothing to preview");
  const group = penpot.group(members);
  created.push(group);
  group.name = PREVIEW_NAME;
  group.setPluginData(PREVIEW_KEY, String(messageId));
  group.blocked = true;
  return group.id;
}

/** Removes a preview group (only ever a group named PREVIEW_NAME). The page is left as before buildPreview. */
export function removePreview(penpot, groupId) {
  const group = findShape(penpot, groupId);
  if (isPreviewGroup(group)) group.remove();
}

/** Removes preview groups whose message id is not in `keep`. → { removed, kept }: the message ids of the groups removed / still on the page. */
export function cleanupPreviews(penpot, keep) {
  const open = new Set(keep || []);
  const removed = [];
  const kept = [];
  for (const shape of penpot.currentPage.findShapes()) {
    if (!isPreviewGroup(shape)) continue;
    const messageId = shape.getPluginData(PREVIEW_KEY);
    if (open.has(messageId)) {
      kept.push(messageId);
      continue;
    }
    shape.remove();
    removed.push(messageId);
  }
  return { removed, kept };
}

// Preview groups already applied, kept on the page (plugin data) so a restarted plugin still refuses a second apply.
export const APPLIED_KEY = "html-hub:applied";
const APPLIED_MAX = 50;

function appliedOnPage(penpot) {
  try {
    const value = penpot.currentPage.getPluginData ? JSON.parse(penpot.currentPage.getPluginData(APPLIED_KEY) || "[]") : [];
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function rememberApplied(penpot, state, groupId) {
  if (!state.applied) state.applied = new Set();
  state.applied.add(groupId);
  try {
    if (penpot.currentPage.setPluginData) {
      const ids = [...appliedOnPage(penpot).filter((id) => id !== groupId), groupId].slice(-APPLIED_MAX);
      penpot.currentPage.setPluginData(APPLIED_KEY, JSON.stringify(ids));
    }
  } catch {
    // best effort: the in-memory set still guards this plugin run
  }
}

/**
 * Applies a preview's changes once. A group already applied → { alreadyApplied: true } (a double click or a lost
 * reply must not add every shape twice); a group that is not a live preview otherwise is refused.
 */
function applyPreview(penpot, message, state) {
  const groupId = message.groupId;
  if ((state.applied && state.applied.has(groupId)) || appliedOnPage(penpot).includes(groupId)) return { alreadyApplied: true };
  if (!isPreviewGroup(findShape(penpot, groupId))) throw new Error("The preview is no longer on the page: discard it and ask again");
  // Remove the preview in an earlier step than the shapes, then apply against the last summary.
  removePreview(penpot, groupId);
  rememberApplied(penpot, state, groupId);
  return applyChanges(penpot, message.changes || {}, state.summary, state.media);
}

export const REQUEST_TYPES = [
  "summary-request", "preview", "apply", "discard", "cleanup",
  "mcp-context", "mcp-selection", "mcp-export-png", "mcp-apply", "mcp-switch-page",
];
export const MAX_EXPORT_PNG_BYTES = 4 * 1024 * 1024;

/**
 * A bridge message → the reply to send, or null to ignore it (other files, requests addressed to another plugin
 * instance — the same design open in another tab — and anything that is not a page request, such as another tab's
 * result/hello/selection). Replies only when the request has a requestId.
 */
export function handleMessage(penpot, message, state, fileId, instanceId) {
  if (!message || typeof message !== "object" || message.fileId !== fileId || !REQUEST_TYPES.includes(message.type)) return null;
  if (!instanceId || message.to !== instanceId) return null;
  const requestId = message.requestId;
  const failed = (error) => (requestId ? { type: "result", requestId, ok: false, error: error && error.message ? error.message : String(error) } : null);
  const succeed = (data) => (requestId ? { type: "result", requestId, ok: true, data } : null);
  const run = () => {
    try {
      const data = handleRequest(penpot, message, state);
      if (data && typeof data.then === "function") return data.then(succeed, failed);
      return succeed(data);
    } catch (error) {
      return failed(error);
    }
  };
  // Pictures used by a preview or apply are uploaded to Penpot first (once per plugin session): the reply is then a Promise.
  const needed = message.type === "preview" || message.type === "apply" || message.type === "mcp-apply" ? imageIdsIn(message.changes) : [];
  state.media = state.media || {};
  const missing = needed.filter((imageId) => !state.media[imageId]);
  if (!missing.length) return run();
  return prepareMedia(penpot, missing, message.media, state.media).then(run, failed);
}

function imageIdsIn(changes) {
  const adds = changes && Array.isArray(changes.add) ? changes.add : [];
  return [...new Set(adds.filter((entry) => entry && entry.type === "image").map((entry) => entry.imageId))];
}

/** Uploads each missing picture (sent by the page as { name, mime, data: base64 }) and remembers Penpot's ImageData. */
async function prepareMedia(penpot, imageIds, sent, media) {
  for (const imageId of imageIds) {
    const picture = sent && sent[imageId];
    if (!picture || typeof picture.data !== "string" || typeof penpot.uploadMediaData !== "function") throw imageMissing(imageId);
    media[imageId] = await penpot.uploadMediaData(picture.name || String(imageId), decodeBase64(picture.data), picture.mime || "image/png");
  }
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Base64 → bytes, without atob (not guaranteed inside Penpot's plugin sandbox). */
export function decodeBase64(text) {
  const clean = text.replace(/[^A-Za-z0-9+/]/g, "");
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of clean) {
    value = (value << 6) | BASE64.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = (value >> bits) & 0xff;
    }
  }
  return bytes.subarray(0, index);
}

/** Bytes → Base64, without btoa (not guaranteed inside Penpot's plugin sandbox). */
export function encodeBase64(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < input.length; i += 3) {
    const a = input[i];
    const b = i + 1 < input.length ? input[i + 1] : 0;
    const c = i + 2 < input.length ? input[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64[(triple >> 18) & 63];
    out += BASE64[(triple >> 12) & 63];
    out += i + 1 < input.length ? BASE64[(triple >> 6) & 63] : "=";
    out += i + 2 < input.length ? BASE64[triple & 63] : "=";
  }
  return out;
}

function activePageInfo(penpot) {
  const page = penpot.currentPage;
  return page ? { id: page.id, name: page.name || "" } : null;
}

function listPages(penpot) {
  const pages = penpot.currentFile && Array.isArray(penpot.currentFile.pages) ? penpot.currentFile.pages : [];
  if (!pages.length && penpot.currentPage) return [activePageInfo(penpot)];
  return pages.map((page) => ({ id: page.id, name: page.name || "" }));
}

function mcpContext(penpot, maxShapesRaw) {
  const maxShapes = Math.min(MAX_SHAPES, Math.max(1, Number.isFinite(Number(maxShapesRaw)) ? Math.floor(Number(maxShapesRaw)) : 500));
  const all = penpot.currentPage.findShapes();
  const hidden = previewIds(all);
  const visible = all.filter((shape) => !hidden.has(shape.id) && TYPE_FROM_PENPOT[shape.type]);
  const ids = new Set(visible.map((shape) => shape.id));
  const shapes = visible.slice(0, maxShapes).map((shape) => {
    const parentId = parentIdOf(shape);
    return summarizeShape(shape, TYPE_FROM_PENPOT[shape.type], ids.has(parentId) ? parentId : undefined);
  });
  const selectionIds = Array.isArray(penpot.selection)
    ? penpot.selection.map((s) => s && s.id).filter((id) => id && !hidden.has(id))
    : [];
  return {
    activePage: activePageInfo(penpot),
    pages: listPages(penpot),
    selectionIds,
    totalShapes: visible.length,
    truncated: visible.length > shapes.length,
    shapes,
  };
}

function mcpSelection(penpot) {
  const all = penpot.currentPage.findShapes();
  const hidden = previewIds(all);
  const visible = all.filter((shape) => !hidden.has(shape.id) && TYPE_FROM_PENPOT[shape.type]);
  const ids = new Set(visible.map((shape) => shape.id));
  const selectedIds = new Set(
    (Array.isArray(penpot.selection) ? penpot.selection : []).map((s) => s && s.id).filter((id) => id && ids.has(id)),
  );
  // Include direct & nested descendants of selected shapes so boards/groups carry their content.
  const byId = new Map(visible.map((shape) => [shape.id, shape]));
  const memo = new Map();
  const inSelection = (shape) => {
    if (memo.has(shape.id)) return memo.get(shape.id);
    if (selectedIds.has(shape.id)) { memo.set(shape.id, true); return true; }
    memo.set(shape.id, false);
    const parent = byId.get(parentIdOf(shape));
    const hit = parent ? inSelection(parent) : false;
    memo.set(shape.id, hit);
    return hit;
  };
  const selection = visible.filter(inSelection).slice(0, MAX_SHAPES).map((shape) => {
    const parentId = parentIdOf(shape);
    return summarizeShape(shape, TYPE_FROM_PENPOT[shape.type], ids.has(parentId) ? parentId : undefined);
  });
  return {
    activePage: activePageInfo(penpot),
    selectionIds: [...selectedIds],
    selection,
  };
}

async function mcpExportPng(penpot, message) {
  const rawScale = Number(message.scale);
  const scale = Number.isFinite(rawScale) ? Math.min(2, Math.max(0.5, rawScale)) : 1;
  const all = penpot.currentPage.findShapes();
  const hidden = previewIds(all);
  const visible = all.filter((shape) => !hidden.has(shape.id) && TYPE_FROM_PENPOT[shape.type]);

  let target = null;
  if (typeof message.shapeId === "string" && message.shapeId) {
    const found = findShape(penpot, message.shapeId);
    if (!found || hidden.has(found.id)) throw new Error(`Shape "${message.shapeId}" was not found on the current page`);
    target = found;
  } else {
    const firstSelected = (Array.isArray(penpot.selection) ? penpot.selection : []).find((s) => s && !hidden.has(s.id));
    if (firstSelected) target = firstSelected;
    else {
      const topLevel = visible.filter((shape) => !parentIdOf(shape));
      target = topLevel.find((shape) => shape.type === "board") || topLevel[0] || visible[0] || null;
    }
  }
  if (!target) throw new Error("No board or shape to export on this page");
  if (typeof target.export !== "function") throw new Error("This Penpot runtime does not support shape.export()");

  const raw = await target.export({ type: "png", scale });
  const bytes = raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : null;
  if (!bytes || !bytes.byteLength) throw new Error("Penpot returned an empty PNG export");
  if (bytes.byteLength > MAX_EXPORT_PNG_BYTES) {
    throw new Error(`Exported PNG is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB (limit 4 MB); try a smaller scale or a specific shapeId`);
  }
  return {
    shapeId: target.id,
    name: target.name || "",
    width: int(target.width),
    height: int(target.height),
    base64: encodeBase64(bytes),
  };
}

function mcpSwitchPage(penpot, pageId) {
  const pages = penpot.currentFile && Array.isArray(penpot.currentFile.pages) ? penpot.currentFile.pages : [];
  const page = pages.find((item) => item && item.id === pageId);
  if (!page) throw new Error(`Page "${pageId}" was not found in this file`);
  if (typeof penpot.openPage !== "function") throw new Error("This Penpot runtime does not support penpot.openPage()");
  penpot.openPage(page);
  return { activePage: { id: page.id, name: page.name || "" } };
}

/**
 * One page request → its result data (throws on failure). `state.summary` remembers the last summary, which
 * apply uses as the basis for "changed since".
 */
export function handleRequest(penpot, message, state) {
  switch (message.type) {
    case "summary-request":
      state.summary = summarizePage(penpot);
      return state.summary;
    case "preview":
      return buildPreview(penpot, message.changes || {}, message.messageId, state.media);
    case "apply":
      return applyPreview(penpot, message, state);
    case "discard":
      removePreview(penpot, message.groupId);
      return null;
    case "cleanup":
      return cleanupPreviews(penpot, Array.isArray(message.keep) ? message.keep : []);
    case "mcp-context":
      return mcpContext(penpot, message.maxShapes);
    case "mcp-selection":
      return mcpSelection(penpot);
    case "mcp-export-png":
      return mcpExportPng(penpot, message);
    case "mcp-apply": {
      const basis = summarizePage(penpot);
      state.summary = basis;
      return applyChanges(penpot, message.changes || {}, basis, state.media);
    }
    case "mcp-switch-page":
      return mcpSwitchPage(penpot, message.pageId);
    default:
      throw new Error(`Unknown request: ${message.type}`);
  }
}
