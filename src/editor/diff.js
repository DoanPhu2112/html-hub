// Element-level diff between two Excalidraw scenes. Pure functions (no DOM/React) so they are unit-tested.

// Bookkeeping that changes on every save/reorder without a visible difference.
const IGNORED_KEYS = new Set(["version", "versionNonce", "updated", "seed", "index", "boundElements", "isDeleted", "lastCommittedPoint"]);

const KIND_GROUPS = {
  text: ["text", "originalText", "fontSize", "fontFamily", "textAlign", "verticalAlign", "lineHeight", "autoResize"],
  points: ["points"],
  resized: ["width", "height", "scale", "crop"],
  moved: ["x", "y"],
  rotated: ["angle"],
  style: ["strokeColor", "backgroundColor", "fillStyle", "strokeWidth", "strokeStyle", "roughness", "opacity", "roundness", "startArrowhead", "endArrowhead"],
  link: ["link"],
};
const KEY_TO_KIND = new Map(Object.entries(KIND_GROUPS).flatMap(([kind, keys]) => keys.map((key) => [key, kind])));
// Most informative first; used for ordering kinds in descriptions.
const KIND_ORDER = ["text", "points", "resized", "moved", "rotated", "style", "link", "other"];
const KIND_LABELS = {
  text: "edited text",
  points: "reshaped",
  resized: "resized",
  moved: "moved",
  rotated: "rotated",
  style: "restyled",
  link: "changed link",
  other: "changed",
};
const TYPE_LABELS = {
  rectangle: "Rectangle", ellipse: "Ellipse", diamond: "Diamond", arrow: "Arrow", line: "Line", freedraw: "Drawing",
  text: "Text", image: "Image", frame: "Frame", magicframe: "Frame", embeddable: "Embed", iframe: "Embed",
};

function elementsOf(sceneOrElements) {
  if (Array.isArray(sceneOrElements)) return sceneOrElements;
  return Array.isArray(sceneOrElements?.elements) ? sceneOrElements.elements : [];
}

/** Map of id -> element for elements that are not deleted. */
export function liveElements(sceneOrElements) {
  const map = new Map();
  for (const element of elementsOf(sceneOrElements)) {
    if (element && typeof element.id === "string" && !element.isDeleted) map.set(element.id, element);
  }
  return map;
}

function sameValue(a, b) {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 1e-6;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, i) => sameValue(value, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) if (!sameValue(a[key], b[key])) return false;
    return true;
  }
  // Treat null and undefined as the same "unset" value.
  return a === b || (a == null && b == null);
}

/** Kinds of change between two versions of one element, ordered by importance. Empty = unchanged. */
export function changeKinds(before, after) {
  const kinds = new Set();
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (IGNORED_KEYS.has(key)) continue;
    if (!sameValue(before[key], after[key])) kinds.add(KEY_TO_KIND.get(key) || "other");
  }
  return KIND_ORDER.filter((kind) => kinds.has(kind));
}

/**
 * Compares two scenes. Text bound inside a container (e.g. a label in a rectangle) is folded into
 * its container's entry so one edit shows up once.
 * Returns { added, removed, changed: [{ id, before, after, kinds }], unchanged }.
 */
export function diffScenes(beforeScene, afterScene) {
  const before = liveElements(beforeScene);
  const after = liveElements(afterScene);
  const added = [];
  const removed = [];
  const changed = new Map();
  let unchanged = 0;

  for (const [id, element] of after) {
    if (!before.has(id)) added.push(element);
  }
  for (const [id, element] of before) {
    if (!after.has(id)) {
      removed.push(element);
      continue;
    }
    const kinds = changeKinds(element, after.get(id));
    if (kinds.length) changed.set(id, { id, before: element, after: after.get(id), kinds });
    else unchanged += 1;
  }

  // Fold bound text into its container when the container is also part of the diff.
  const containerIdOf = (element) => (element.type === "text" && element.containerId ? element.containerId : null);
  const touched = new Set([...added.map((e) => e.id), ...removed.map((e) => e.id), ...changed.keys()]);
  for (const [id, change] of [...changed]) {
    const containerId = containerIdOf(change.after);
    if (!containerId || !touched.has(containerId)) continue;
    changed.delete(id);
    const container = changed.get(containerId);
    if (container && change.kinds.includes("text") && !container.kinds.includes("text")) {
      container.kinds = KIND_ORDER.filter((kind) => kind === "text" || container.kinds.includes(kind));
    }
  }
  const foldAway = (list) => list.filter((element) => {
    const containerId = containerIdOf(element);
    return !containerId || !list.some((other) => other.id === containerId);
  });

  return { added: foldAway(added), removed: foldAway(removed), changed: [...changed.values()], unchanged };
}

export function isEmptyDiff(diff) {
  return diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0;
}

function snippet(text, max = 40) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Human label for an element, e.g. 'Rectangle "Login"' or 'Text "Hello"'. */
export function elementLabel(element, elementsById = new Map()) {
  const type = TYPE_LABELS[element.type] || element.type;
  let text = element.type === "text" ? element.text : "";
  if (!text && Array.isArray(element.boundElements)) {
    const bound = element.boundElements.find((ref) => ref?.type === "text");
    if (bound) text = elementsById.get(bound.id)?.text || "";
  }
  if (!text && (element.type === "frame" || element.type === "magicframe")) text = element.name || "";
  const label = snippet(text);
  return label ? `${type} "${label}"` : type;
}

export function describeKinds(kinds) {
  const words = kinds.map((kind) => KIND_LABELS[kind] || kind);
  if (words.length === 0) return "";
  const sentence = words.length === 1 ? words[0] : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** Flat, display-ready list of changes for a diff. */
export function summarizeDiff(diff, beforeScene, afterScene) {
  const beforeById = liveElements(beforeScene);
  const afterById = liveElements(afterScene);
  return [
    ...diff.added.map((element) => ({ id: element.id, status: "added", label: elementLabel(element, afterById), detail: "Added" })),
    ...diff.changed.map((change) => ({ id: change.id, status: "changed", label: elementLabel(change.after, afterById), detail: describeKinds(change.kinds) })),
    ...diff.removed.map((element) => ({ id: element.id, status: "removed", label: elementLabel(element, beforeById), detail: "Removed" })),
  ];
}

/** Axis-aligned bounding box in scene coordinates (accounts for rotation and line points). */
export function elementBounds(element) {
  const x = Number(element.x) || 0;
  const y = Number(element.y) || 0;
  if (Array.isArray(element.points) && element.points.length > 0) {
    const xs = element.points.map((point) => x + (Number(point?.[0]) || 0));
    const ys = element.points.map((point) => y + (Number(point?.[1]) || 0));
    return box(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
  }
  const width = Math.abs(Number(element.width) || 0);
  const height = Math.abs(Number(element.height) || 0);
  const angle = Number(element.angle) || 0;
  if (!angle) return box(x, y, x + width, y + height);
  const cx = x + width / 2;
  const cy = y + height / 2;
  const corners = [[x, y], [x + width, y], [x, y + height], [x + width, y + height]].map(([px, py]) => [
    cx + (px - cx) * Math.cos(angle) - (py - cy) * Math.sin(angle),
    cy + (px - cx) * Math.sin(angle) + (py - cy) * Math.cos(angle),
  ]);
  return box(
    Math.min(...corners.map((c) => c[0])), Math.min(...corners.map((c) => c[1])),
    Math.max(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[1])),
  );
}

function box(minX, minY, maxX, maxY) {
  return { x: minX, y: minY, width: Math.max(maxX - minX, 1), height: Math.max(maxY - minY, 1) };
}

/** Cheap fingerprint of scene content, used to detect unsaved changes in the editor. */
export function sceneFingerprint(elements) {
  let sum = 0;
  let count = 0;
  for (const element of elements || []) {
    if (element.isDeleted) continue;
    count += 1;
    sum += Number(element.version) || 0;
  }
  return `${count}:${sum}`;
}
