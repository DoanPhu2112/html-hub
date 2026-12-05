// AI edit helpers: what the editor sends to the server, and how the server's answer is applied to
// the canvas. Pure functions (no React, no Excalidraw import) so they can be unit-tested; the
// Excalidraw converter is passed in as `convert` (convertToExcalidrawElements).
//
// How Excalidraw 0.18.1 is used here (see data/transform.ts in the package):
// - convertToExcalidrawElements(skeletons, { regenerateIds: false }) keeps our ids.
// - A skeleton `label: { text }` on a shape or arrow becomes a bound text element, wrapped and
//   centred by Excalidraw's own text layout (the container may grow to fit it).
// - An arrow skeleton's `start: { id }` / `end: { id }` binds to an element *in the same array*.
//   To bind to a shape already on the canvas, a copy of that shape goes into the array; only the
//   new arrow entry in its boundElements is taken back.
// - The converter does not route arrows, so we compute edge-to-edge points ourselves.

import { arrowGeometry, centerOf, edgePoint, normalizePoints } from "../ai-geometry.js";

export { arrowGeometry };

const SUMMARY_TEXT_MAX = 1000;
const NEW_TEXT_CHAR_WIDTH = 11;
const NEW_TEXT_LINE_HEIGHT = 25;
const BINDABLE_TYPES = new Set(["rectangle", "ellipse", "diamond", "text"]);
const SHAPE_TYPES = new Set(["rectangle", "ellipse", "diamond"]);
const CONTAINER_TYPES = new Set(["rectangle", "ellipse", "diamond", "arrow"]);
// Room between a frame's edge and its children (Excalidraw draws the frame's name above it).
const FRAME_PADDING = 24;
const PREVIEW_DELETED_OPACITY = 20;
const arrowhead = (value) => (value === "none" ? null : value);

/** What the model sees: live elements only, integer geometry, no files or image data. */
export function summarizeElements(elements) {
  const summary = [];
  for (const element of elements || []) {
    if (!element || element.isDeleted || typeof element.id !== "string") continue;
    const entry = {
      id: element.id,
      type: element.type,
      x: Math.round(element.x || 0),
      y: Math.round(element.y || 0),
      width: Math.round(element.width || 0),
      height: Math.round(element.height || 0),
    };
    // originalText is the label before wrapping; text has line breaks inserted to fit the shape.
    const text = typeof element.originalText === "string" ? element.originalText : element.text;
    if (typeof text === "string") entry.text = text.slice(0, SUMMARY_TEXT_MAX);
    if (element.containerId) entry.containerId = element.containerId;
    if (typeof element.strokeColor === "string") entry.strokeColor = element.strokeColor;
    if (typeof element.backgroundColor === "string") entry.backgroundColor = element.backgroundColor;
    if (element.startBinding?.elementId) entry.startId = element.startBinding.elementId;
    if (element.endBinding?.elementId) entry.endId = element.endBinding.elementId;
    if (element.frameId) entry.frameId = element.frameId;
    if (element.type === "frame" && typeof element.name === "string") entry.name = element.name;
    if (element.strokeStyle && element.strokeStyle !== "solid") entry.strokeStyle = element.strokeStyle;
    if (element.type === "arrow") {
      entry.startArrowhead = element.startArrowhead || "none";
      entry.endArrowhead = element.endArrowhead || "none";
    }
    summary.push(entry);
  }
  return summary;
}

/**
 * Returns the next elements array (deleted elements included) after applying the server's
 * { add, update, delete }. Unknown ids are skipped, never thrown on. The input is not mutated.
 */
export function applyChanges(currentElements, changes, convert) {
  const scene = createScene(currentElements);
  for (const id of asList(changes?.delete)) deleteElement(scene, id);
  sweepDanglingBindings(scene);
  for (const change of asList(changes?.update)) updateElement(scene, change, convert);
  addElements(scene, asList(changes?.add), convert);
  // Excalidraw clips elements to their frame, so frames whose children moved or joined grow to fit.
  for (const frameId of scene.framesToFit) fitFrame(scene, frameId);
  return scene.elements;
}

/**
 * What the canvas shows while an answer is previewed: `next`, except that elements the answer
 * deletes stay visible, faded, so the user sees what would go. Never saved or put in history.
 */
export function previewElements(before, next) {
  const liveBefore = new Set((before || []).filter((element) => !element.isDeleted).map((element) => element.id));
  return next.map((element) => (element.isDeleted && liveBefore.has(element.id)
    ? { ...element, isDeleted: false, opacity: PREVIEW_DELETED_OPACITY, version: (element.version || 1) + 1, versionNonce: Math.floor(Math.random() * 2 ** 31) }
    : element));
}

// ---------------------------------------------------------------------------
// Scene bookkeeping
// ---------------------------------------------------------------------------

function createScene(currentElements) {
  const elements = [...(currentElements || [])];
  const indexById = new Map(elements.map((element, index) => [element.id, index]));
  const scene = {
    elements,
    deleted: new Set(),
    framesToFit: new Set(),
    get: (id) => (indexById.has(id) ? elements[indexById.get(id)] : undefined),
    live: (id) => {
      const element = scene.get(id);
      return element && !element.isDeleted ? element : undefined;
    },
    put: (element) => {
      if (indexById.has(element.id)) {
        elements[indexById.get(element.id)] = element;
      } else {
        indexById.set(element.id, elements.length);
        elements.push(element);
      }
    },
    /** Replaces an element with a patched copy and a new version so undo/redo and sync see it. */
    edit: (id, patch) => {
      const element = scene.get(id);
      if (!element) return undefined;
      const next = {
        ...element,
        ...patch,
        version: (element.version || 1) + 1,
        versionNonce: Math.floor(Math.random() * 2 ** 31),
        updated: Date.now(),
      };
      scene.put(next);
      return next;
    },
    liveElements: () => elements.filter((element) => !element.isDeleted),
  };
  return scene;
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function isNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function boundLabel(scene, container) {
  for (const bound of container.boundElements || []) {
    if (bound?.type !== "text") continue;
    const label = scene.live(bound.id);
    if (label && label.containerId === container.id) return label;
  }
  return undefined;
}

function uniqueId(base, used) {
  let id;
  do {
    id = `${base}-${Math.random().toString(36).slice(2, 8)}`;
  } while (used.has(id));
  return id;
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

function deleteElement(scene, id) {
  const element = scene.live(id);
  if (!element) return;
  scene.edit(id, { isDeleted: true });
  scene.deleted.add(id);
  // Labels go with their shape or arrow.
  for (const other of scene.liveElements()) {
    if (other.type === "text" && other.containerId === id) {
      scene.edit(other.id, { isDeleted: true });
      scene.deleted.add(other.id);
    }
  }
}

/** Drops bindings and boundElements entries that point at elements deleted in this change. */
function sweepDanglingBindings(scene) {
  if (scene.deleted.size === 0) return;
  for (const element of scene.liveElements()) {
    const patch = {};
    if (element.boundElements?.some((bound) => scene.deleted.has(bound.id))) {
      patch.boundElements = element.boundElements.filter((bound) => !scene.deleted.has(bound.id));
    }
    if (element.startBinding && scene.deleted.has(element.startBinding.elementId)) patch.startBinding = null;
    if (element.endBinding && scene.deleted.has(element.endBinding.elementId)) patch.endBinding = null;
    // Deleting a frame keeps what was inside it.
    if (element.frameId && scene.deleted.has(element.frameId)) patch.frameId = null;
    if (Object.keys(patch).length) scene.edit(element.id, patch);
  }
}

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

function updateElement(scene, change, convert) {
  let element = scene.live(change?.id);
  if (!element) return;
  const isLinear = element.type === "arrow" || element.type === "line";

  // The model may target a label directly; route text changes through its container so the
  // label stays wrapped and centred.
  if (element.type === "text" && element.containerId) {
    const container = scene.live(element.containerId);
    if (typeof change.strokeColor === "string") scene.edit(element.id, { strokeColor: change.strokeColor });
    if (container && typeof change.text === "string") setLabel(scene, container, change.text, convert);
    return;
  }

  const patch = {};
  if (isNumber(change.x)) patch.x = change.x;
  if (isNumber(change.y)) patch.y = change.y;
  if (!isLinear && isNumber(change.width) && change.width > 0) patch.width = change.width;
  if (!isLinear && isNumber(change.height) && change.height > 0) patch.height = change.height;
  if (typeof change.strokeColor === "string") patch.strokeColor = change.strokeColor;
  if (typeof change.backgroundColor === "string") patch.backgroundColor = change.backgroundColor;
  if (typeof change.strokeStyle === "string") patch.strokeStyle = change.strokeStyle;
  if (element.type === "arrow" && typeof change.startArrowhead === "string") patch.startArrowhead = arrowhead(change.startArrowhead);
  if (element.type === "arrow" && typeof change.endArrowhead === "string") patch.endArrowhead = arrowhead(change.endArrowhead);
  if (element.type === "frame" && typeof change.name === "string") patch.name = change.name;
  const dx = (patch.x ?? element.x) - element.x;
  const dy = (patch.y ?? element.y) - element.y;
  const resized = (patch.width ?? element.width) !== element.width || (patch.height ?? element.height) !== element.height;
  if (Object.keys(patch).length) element = scene.edit(element.id, patch);

  const label = boundLabel(scene, element);
  if (typeof change.text === "string") {
    if (element.type === "text") setStandaloneText(scene, element, change.text, convert);
    else if (CONTAINER_TYPES.has(element.type)) setLabel(scene, element, change.text, convert);
  } else if (label && resized) {
    setLabel(scene, element, label.originalText ?? label.text, convert);
  } else if (label && (dx || dy)) {
    scene.edit(label.id, { x: label.x + dx, y: label.y + dy });
  }
  if ((dx || dy || resized) && BINDABLE_TYPES.has(element.type)) rerouteArrows(scene, element.id);
  if (typeof change.frameId === "string") setFrame(scene, element, change.frameId || null);
  if ((dx || dy || resized) && element.frameId) scene.framesToFit.add(element.frameId);
}

/** Puts an element (and its labels) in a frame, or takes it out with null. */
function setFrame(scene, element, frameId) {
  if (frameId && scene.live(frameId)?.type !== "frame") return;
  if (element.type === "frame") return;
  // The frame it leaves shrinks to what stays inside.
  if (element.frameId && element.frameId !== frameId) scene.framesToFit.add(element.frameId);
  for (const item of [element, ...scene.liveElements().filter((other) => other.containerId === element.id)]) {
    if ((item.frameId || null) !== frameId) scene.edit(item.id, { frameId });
  }
  if (frameId) scene.framesToFit.add(frameId);
}

/** Resizes a frame to wrap its children with some padding; a frame without children is left alone. */
function fitFrame(scene, frameId) {
  const frame = scene.live(frameId);
  if (!frame || frame.type !== "frame") return;
  const children = scene.liveElements().filter((element) => element.frameId === frameId && !element.containerId);
  if (children.length === 0) return;
  const box = bounds(children);
  const next = { x: box.minX - FRAME_PADDING, y: box.minY - FRAME_PADDING, width: box.maxX - box.minX + FRAME_PADDING * 2, height: box.maxY - box.minY + FRAME_PADDING * 2 };
  if (["x", "y", "width", "height"].some((key) => Math.abs(next[key] - frame[key]) > 0.5)) scene.edit(frameId, next);
}

function bounds(elements) {
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const element of elements) {
    // Arrows store width/height as the extent of their points, which may run left or up.
    const xs = element.points ? element.points.map(([px]) => element.x + px) : [element.x, element.x + (element.width || 0)];
    const ys = element.points ? element.points.map(([, py]) => element.y + py) : [element.y, element.y + (element.height || 0)];
    box.minX = Math.min(box.minX, ...xs);
    box.maxX = Math.max(box.maxX, ...xs);
    box.minY = Math.min(box.minY, ...ys);
    box.maxY = Math.max(box.maxY, ...ys);
  }
  return box;
}

/** Re-measures a free-standing text element; keeps its position and style. */
function setStandaloneText(scene, element, text, convert) {
  const [measured] = convert([{
    type: "text", id: element.id, x: element.x, y: element.y, text,
    fontSize: element.fontSize, fontFamily: element.fontFamily, lineHeight: element.lineHeight,
  }], { regenerateIds: false });
  scene.edit(element.id, {
    text: measured?.text ?? text,
    originalText: measured?.originalText ?? text,
    width: measured?.width ?? element.width,
    height: measured?.height ?? element.height,
  });
}

/**
 * Sets the label of a shape or arrow using Excalidraw's own layout: the container (with a
 * `label` skeleton) goes through the converter and the resulting text geometry is copied onto
 * the existing label, or the new label is added when there was none.
 */
function setLabel(scene, container, text, convert) {
  const label = boundLabel(scene, container);
  const style = label
    ? withoutUndefined({ fontSize: label.fontSize, fontFamily: label.fontFamily, textAlign: label.textAlign, verticalAlign: label.verticalAlign, strokeColor: label.strokeColor })
    : {};
  const skeleton = {
    ...container,
    boundElements: (container.boundElements || []).filter((bound) => bound?.type !== "text"),
    label: { text, ...style },
  };
  const output = convert([skeleton], { regenerateIds: false });
  const fresh = output.find((element) => element.type === "text" && element.containerId === container.id);
  const grown = output.find((element) => element.id === container.id);
  if (!fresh) return;
  // Excalidraw grows a shape whose label no longer fits; keep that so the text stays inside.
  if (grown && SHAPE_TYPES.has(container.type) && (grown.width !== container.width || grown.height !== container.height)) {
    container = scene.edit(container.id, { width: grown.width, height: grown.height });
  }
  const geometry = { text: fresh.text, originalText: fresh.originalText ?? text, x: fresh.x, y: fresh.y, width: fresh.width, height: fresh.height };
  if (label) {
    scene.edit(label.id, geometry);
    return;
  }
  const used = new Set(scene.elements.map((element) => element.id));
  const id = used.has(fresh.id) ? uniqueId(container.id, used) : fresh.id;
  scene.put({ ...fresh, id, index: null });
  scene.edit(container.id, { boundElements: [...(container.boundElements || []), { type: "text", id }] });
}

/** Keeps arrows attached after their shape moved or was resized. */
function rerouteArrows(scene, elementId) {
  for (const arrow of scene.liveElements()) {
    if (arrow.type !== "arrow") continue;
    const atStart = arrow.startBinding?.elementId === elementId;
    const atEnd = arrow.endBinding?.elementId === elementId;
    if (!atStart && !atEnd) continue;
    const start = arrow.startBinding && scene.live(arrow.startBinding.elementId);
    const end = arrow.endBinding && scene.live(arrow.endBinding.elementId);
    const before = arrowMidpoint(arrow);
    let next;
    if (start && end && arrow.points?.length === 2) {
      // Straight arrow bound at both ends: route edge to edge again, aiming at the centres.
      const geometry = arrowGeometry(start, end);
      next = scene.edit(arrow.id, {
        ...geometry,
        startBinding: { ...arrow.startBinding, focus: 0 },
        endBinding: { ...arrow.endBinding, focus: 0 },
      });
    } else {
      // Multi-point arrow: move only the bound end, towards its neighbouring point. Elbow arrows
      // have their own routing; Excalidraw fixes them up the next time the shape is touched.
      const target = scene.live(elementId);
      const old = arrow.points || [];
      if (!target || old.length < 2 || arrow.elbowed) continue;
      const index = atStart ? 0 : old.length - 1;
      const [nx, ny] = old[atStart ? 1 : old.length - 2];
      const center = centerOf(target);
      const edge = edgePoint(target, { x: arrow.x + nx - center.x, y: arrow.y + ny - center.y });
      const points = old.map((point) => [...point]);
      points[index] = [edge.x - arrow.x, edge.y - arrow.y];
      next = scene.edit(arrow.id, normalizePoints(arrow.x, arrow.y, points));
    }
    const label = next && boundLabel(scene, next);
    const after = next && arrowMidpoint(next);
    if (label && before && after) scene.edit(label.id, { x: label.x + after.x - before.x, y: label.y + after.y - before.y });
  }
}

// ---------------------------------------------------------------------------
// Add
// ---------------------------------------------------------------------------

function addElements(scene, entries, convert) {
  if (entries.length === 0) return;
  // Ids must be unique among *all* elements, deleted ones included; remap the rare collision.
  const used = new Set(scene.elements.map((element) => element.id));
  const idMap = new Map();
  for (const entry of entries) {
    if (typeof entry?.id !== "string" || !entry.id || idMap.has(entry.id)) continue;
    const id = used.has(entry.id) ? uniqueId(entry.id, used) : entry.id;
    used.add(id);
    idMap.set(entry.id, id);
  }

  const skeletons = [];
  const fresh = new Map(); // id -> skeleton, for arrow routing
  for (const entry of entries) {
    const id = idMap.get(entry?.id);
    if (!id || !isNumber(entry.x) || !isNumber(entry.y)) continue;
    if (SHAPE_TYPES.has(entry.type) && isNumber(entry.width) && isNumber(entry.height) && entry.width > 0 && entry.height > 0) {
      const skeleton = withoutUndefined({
        type: entry.type, id, x: entry.x, y: entry.y, width: entry.width, height: entry.height,
        strokeColor: typeof entry.strokeColor === "string" ? entry.strokeColor : undefined,
        backgroundColor: typeof entry.backgroundColor === "string" ? entry.backgroundColor : undefined,
        strokeStyle: typeof entry.strokeStyle === "string" ? entry.strokeStyle : undefined,
        // Rounded corners, like rectangles drawn with Excalidraw's default "round" edges.
        roundness: entry.type === "rectangle" ? { type: 3 } : entry.type === "diamond" ? { type: 2 } : undefined,
        label: typeof entry.label === "string" && entry.label.trim() ? { text: entry.label } : undefined,
      });
      skeletons.push(skeleton);
      fresh.set(id, skeleton);
    } else if (entry.type === "text" && typeof entry.text === "string" && entry.text.trim()) {
      const lines = entry.text.split("\n");
      const skeleton = { type: "text", id, x: entry.x, y: entry.y, text: entry.text };
      skeletons.push(skeleton);
      // Estimated size for routing only; the converter measures the real text.
      fresh.set(id, { ...skeleton, width: Math.max(...lines.map((line) => line.length)) * NEW_TEXT_CHAR_WIDTH, height: lines.length * NEW_TEXT_LINE_HEIGHT });
    }
  }

  const referenced = new Set();
  const endpoint = (rawId) => {
    const id = idMap.get(rawId) ?? rawId;
    if (fresh.has(id)) return { id, element: fresh.get(id) };
    const element = scene.live(id);
    if (!element || !BINDABLE_TYPES.has(element.type) || element.containerId) return null;
    return { id, element, existing: true };
  };
  for (const entry of entries) {
    const id = idMap.get(entry?.id);
    if (!id || entry.type !== "arrow") continue;
    const start = endpoint(entry.startId);
    const end = endpoint(entry.endId);
    if (!start || !end || start.id === end.id) continue;
    if (start.existing) referenced.add(start.id);
    if (end.existing) referenced.add(end.id);
    skeletons.push(withoutUndefined({
      type: "arrow",
      id,
      ...arrowGeometry(start.element, end.element),
      // x/y are passed too: for text endpoints the converter otherwise re-places the copy it binds to.
      start: { id: start.id, x: nonZero(start.element.x), y: nonZero(start.element.y) },
      end: { id: end.id, x: nonZero(end.element.x), y: nonZero(end.element.y) },
      label: typeof entry.label === "string" && entry.label.trim() ? { text: entry.label } : undefined,
      strokeColor: typeof entry.strokeColor === "string" ? entry.strokeColor : undefined,
      strokeStyle: typeof entry.strokeStyle === "string" ? entry.strokeStyle : undefined,
      // Excalidraw defaults: no head at the start, an arrow at the end; "none" removes one.
      startArrowhead: typeof entry.startArrowhead === "string" ? arrowhead(entry.startArrowhead) : undefined,
      endArrowhead: typeof entry.endArrowhead === "string" ? arrowhead(entry.endArrowhead) : undefined,
    }));
  }
  if (skeletons.length) convertAndPut(scene, skeletons, referenced, convert);
  addFrames(scene, entries, idMap, convert);
}

/**
 * Runs the converter on new skeletons plus copies of the existing shapes their arrows bind to, and
 * puts the result in the scene. Existing shapes only gain the new arrows in boundElements.
 */
function convertAndPut(scene, skeletons, referenced, convert) {
  const newIds = new Set(skeletons.map((skeleton) => skeleton.id));
  const copies = [...referenced].map((id) => ({ ...scene.live(id) }));
  const output = convert([...copies, ...skeletons], { regenerateIds: false });

  // Existing shapes keep everything they had; they only gain the new arrows in boundElements.
  const outputById = new Map(output.map((element) => [element.id, element]));
  for (const id of referenced) {
    const current = scene.live(id);
    const known = new Set((current.boundElements || []).map((bound) => bound.id));
    const gained = (outputById.get(id)?.boundElements || []).filter((bound) => bound.type === "arrow" && newIds.has(bound.id) && !known.has(bound.id));
    if (gained.length) scene.edit(id, { boundElements: [...(current.boundElements || []), ...gained] });
  }
  for (const element of output) {
    if (referenced.has(element.id) || scene.get(element.id)) continue;
    // index: null lets Excalidraw assign fractional indices above the existing elements.
    scene.put({ ...element, index: null });
  }
}

/**
 * New frames wrap their children (existing or just added). The converter would insist on every
 * child and every element bound to it being in the same call, so it only builds an empty frame
 * with explicit geometry; children (and their labels) then get its frameId here. The frame comes
 * after its children in the array, as when a frame is drawn in Excalidraw.
 */
function addFrames(scene, entries, idMap, convert) {
  for (const entry of entries) {
    const id = idMap.get(entry?.id);
    if (!id || entry.type !== "frame") continue;
    const children = asList(entry.children)
      .map((child) => scene.live(idMap.get(child) ?? child))
      .filter((child) => child && child.type !== "frame" && !child.containerId);
    if (children.length === 0) continue;
    const box = bounds(children);
    const [frame] = convert([{
      type: "frame",
      id,
      name: typeof entry.name === "string" && entry.name.trim() ? entry.name : "Group",
      // The converter treats 0 as "unset" for frame geometry.
      x: nonZero(box.minX - FRAME_PADDING),
      y: nonZero(box.minY - FRAME_PADDING),
      width: box.maxX - box.minX + FRAME_PADDING * 2,
      height: box.maxY - box.minY + FRAME_PADDING * 2,
      children: [],
    }], { regenerateIds: false });
    if (!frame) continue;
    scene.put({ ...frame, index: null });
    for (const child of children) setFrame(scene, child, id);
  }
}

// ---------------------------------------------------------------------------
// Geometry (routing lives in ../ai-geometry.js, shared with the server's layout review)
// ---------------------------------------------------------------------------

function arrowMidpoint(arrow) {
  const points = arrow.points || [];
  if (points.length < 2) return null;
  const first = points[0];
  const last = points[points.length - 1];
  return { x: arrow.x + (first[0] + last[0]) / 2, y: arrow.y + (first[1] + last[1]) / 2 };
}

/** The converter treats a 0 coordinate on a binding as "unset"; nudge it. */
function nonZero(value) {
  return value === 0 ? 0.01 : value;
}

function withoutUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}
