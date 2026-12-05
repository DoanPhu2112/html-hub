// Layout review for the AI edit loop: previews what a validated proposal would do to the diagram
// and lists concrete problems the model can fix in another round. Pure and deterministic.
//
// Only elements the proposal adds or changes are judged; what the user drew is never nagged about.
// Frames are regions that contain other elements, so they never count as overlaps or obstacles.
// Text widths are estimates (the server cannot measure fonts), so the thresholds are lenient.
import { arrowGeometry } from "./ai-geometry.js";

export const MIN_GAP = 60;
// Same padding the editor puts around a frame's children (src/editor/ai-changes.js).
const FRAME_PADDING = 24;
const CHAR_WIDTH = 10; // Excalifont at 20 px averages a bit more; leniency on purpose
const LINE_HEIGHT = 25;
const LABEL_PADDING = 20;
const FIT_TOLERANCE = 1.15;
const MAX_ISSUES = 20;
const SHAPE_TYPES = new Set(["rectangle", "ellipse", "diamond"]);
const SOLID_TYPES = new Set(["rectangle", "ellipse", "diamond", "image", "text"]);

/**
 * @param summary   elements the browser sent ({ id, type, x, y, width, height, text?, containerId?, startId?, endId? })
 * @param changes   validated { add, update, delete }
 * @param extra     problems found earlier (e.g. entries dropped by validation), listed first
 * @returns string[] human-readable problems, at most MAX_ISSUES
 */
export function reviewProposal(summary, changes, extra = []) {
  const issues = [...extra];
  const deleted = new Set(changes.delete || []);
  const labels = new Map(); // container id -> label text
  for (const element of summary) {
    if (element.containerId && typeof element.text === "string" && !deleted.has(element.containerId)) labels.set(element.containerId, element.text);
  }

  // Preview of the diagram after the proposal.
  const boxes = new Map();
  const arrows = [];
  for (const element of summary) {
    if (deleted.has(element.id) || element.containerId) continue;
    if (element.type === "arrow" || element.type === "line") {
      arrows.push({ id: element.id, startId: element.startId, endId: element.endId, fresh: false });
      continue;
    }
    if (!isFinite4(element)) continue;
    boxes.set(element.id, { ...element, label: labels.get(element.id), fresh: false, touched: false });
  }
  for (const change of changes.update || []) {
    const box = boxes.get(change.id);
    if (!box) continue;
    const moved = ["x", "y", "width", "height"].some((key) => typeof change[key] === "number" && change[key] !== box[key]);
    Object.assign(box, pick(change, ["x", "y", "width", "height"]));
    if (typeof change.text === "string") {
      if (box.type === "text") box.text = change.text;
      else box.label = change.text;
    }
    box.touched ||= moved || typeof change.text === "string";
  }
  for (const entry of changes.add || []) {
    // Frames size themselves around their children and are regions, not obstacles.
    if (entry.type === "frame") continue;
    if (entry.type === "arrow") {
      arrows.push({ id: entry.id, startId: entry.startId, endId: entry.endId, fresh: true });
    } else if (entry.type === "text") {
      boxes.set(entry.id, { ...entry, ...textSize(entry.text), fresh: true, touched: true });
    } else {
      boxes.set(entry.id, { ...entry, fresh: true, touched: true });
    }
  }

  const name = (box) => (box.label || box.text ? `"${box.id}" (${oneLine(box.label || box.text)})` : `"${box.id}"`);
  const judged = [...boxes.values()].filter((box) => box.touched);
  const solid = [...boxes.values()].filter((box) => SOLID_TYPES.has(box.type));

  // Overlaps and crowding.
  const reported = new Set();
  for (const box of judged) {
    if (!SOLID_TYPES.has(box.type)) continue;
    for (const other of solid) {
      if (other.id === box.id) continue;
      const key = [box.id, other.id].sort().join("|");
      if (reported.has(key)) continue;
      const overlapX = Math.min(box.x + box.width, other.x + other.width) - Math.max(box.x, other.x);
      const overlapY = Math.min(box.y + box.height, other.y + other.height) - Math.max(box.y, other.y);
      if (overlapX > 0 && overlapY > 0) {
        reported.add(key);
        if (box.type === "text" && SHAPE_TYPES.has(other.type)) issues.push(`text ${name(box)} sits on top of ${name(other)}; make it that shape's label instead`);
        else if (other.type === "text" && SHAPE_TYPES.has(box.type)) issues.push(`${name(box)} covers the text ${name(other)}`);
        else issues.push(`${name(box)} overlaps ${name(other)} by ${Math.round(overlapX)}×${Math.round(overlapY)} px`);
        continue;
      }
      if (box.type === "text" || other.type === "text") continue;
      const gap = Math.max(-overlapX, -overlapY);
      if (gap < MIN_GAP) {
        reported.add(key);
        issues.push(`${name(box)} is only ${Math.round(gap)} px from ${name(other)} (keep at least ${MIN_GAP} px)`);
      }
    }
  }

  // Labels that do not fit their box.
  for (const box of judged) {
    if (!SHAPE_TYPES.has(box.type) || !box.label) continue;
    const need = textSize(box.label);
    const needWidth = need.width + LABEL_PADDING * 2;
    const needHeight = need.height + LABEL_PADDING;
    // Ellipses and diamonds only have room for text in their middle part.
    const room = box.type === "rectangle" ? 1 : 0.7;
    if (needWidth > box.width * room * FIT_TOLERANCE || needHeight > box.height * room * FIT_TOLERANCE) {
      issues.push(`the label of ${name(box)} needs about ${Math.round(needWidth / room)}×${Math.round(needHeight / room)} px but the ${box.type} is ${Math.round(box.width)}×${Math.round(box.height)} px`);
    }
  }

  // Arrows that cut through other elements, for new arrows and arrows attached to moved shapes.
  for (const arrow of arrows) {
    const start = boxes.get(arrow.startId);
    const end = boxes.get(arrow.endId);
    if (!start || !end || !(arrow.fresh || start.touched || end.touched)) continue;
    const geometry = arrowGeometry(start, end);
    const from = { x: geometry.x, y: geometry.y };
    const to = { x: geometry.x + geometry.points[1][0], y: geometry.y + geometry.points[1][1] };
    for (const other of solid) {
      if (other.id === start.id || other.id === end.id) continue;
      if (segmentHitsShape(from, to, other)) issues.push(`arrow "${arrow.id}" from ${name(start)} to ${name(end)} crosses ${name(other)}`);
    }
  }

  // New frames (sized around their children) must not overlap other frames.
  const frameBoxes = [];
  for (const element of summary) {
    if (element.type === "frame" && !deleted.has(element.id) && isFinite4(element)) frameBoxes.push({ id: element.id, name: element.name, ...pick(element, ["x", "y", "width", "height"]) });
  }
  for (const entry of changes.add || []) {
    if (entry.type !== "frame") continue;
    const kids = (entry.children || []).map((id) => boxes.get(id)).filter(Boolean);
    if (kids.length === 0) continue;
    const x = Math.min(...kids.map((kid) => kid.x)) - FRAME_PADDING;
    const y = Math.min(...kids.map((kid) => kid.y)) - FRAME_PADDING;
    const right = Math.max(...kids.map((kid) => kid.x + kid.width)) + FRAME_PADDING;
    const bottom = Math.max(...kids.map((kid) => kid.y + kid.height)) + FRAME_PADDING;
    const frame = { id: entry.id, name: entry.name, x, y, width: right - x, height: bottom - y };
    for (const other of frameBoxes) {
      if (frame.x < other.x + other.width && other.x < frame.x + frame.width && frame.y < other.y + other.height && other.y < frame.y + frame.height) {
        issues.push(`new frame "${frame.id}" (${oneLine(frame.name || "")}) overlaps frame "${other.id}"${other.name ? ` (${oneLine(other.name)})` : ""}; frames must not overlap: move elements apart, or delete or reuse the other frame`);
      }
    }
    frameBoxes.push(frame);
  }

  // Re-adding something that is already there.
  const existingByLabel = new Map();
  for (const box of boxes.values()) {
    const text = box.fresh ? null : box.label || (box.type === "text" ? box.text : null);
    if (text) existingByLabel.set(normalize(text), box);
  }
  for (const box of judged) {
    if (!box.fresh) continue;
    const twin = existingByLabel.get(normalize(box.label || box.text || ""));
    if (twin) issues.push(`new ${name(box)} repeats the existing ${name(twin)}; reuse or update the existing element`);
  }

  return issues.slice(0, MAX_ISSUES);
}

function textSize(text) {
  const lines = String(text || "").split("\n");
  return { width: Math.max(...lines.map((line) => [...line].length)) * CHAR_WIDTH, height: lines.length * LINE_HEIGHT };
}

/**
 * Ellipses and diamonds are tested against their real outline (sampled along the segment), so an
 * arrow passing the empty corner of their bounding box is not reported.
 */
function segmentHitsShape(a, b, shape) {
  if (shape.type !== "ellipse" && shape.type !== "diamond") return segmentHitsBox(a, b, shape);
  if (!segmentHitsBox(a, b, shape)) return false;
  const cx = shape.x + shape.width / 2;
  const cy = shape.y + shape.height / 2;
  const hw = shape.width / 2 - 2;
  const hh = shape.height / 2 - 2;
  if (hw <= 0 || hh <= 0) return false;
  const steps = Math.min(400, Math.max(20, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 4)));
  for (let i = 0; i <= steps; i += 1) {
    const dx = (a.x + ((b.x - a.x) * i) / steps - cx) / hw;
    const dy = (a.y + ((b.y - a.y) * i) / steps - cy) / hh;
    if (shape.type === "ellipse" ? dx * dx + dy * dy < 1 : Math.abs(dx) + Math.abs(dy) < 1) return true;
  }
  return false;
}

/** Segment vs. box shrunk by 2 px (so touching an edge does not count). Liang–Barsky clipping. */
function segmentHitsBox(a, b, box) {
  const left = box.x + 2;
  const right = box.x + box.width - 2;
  const top = box.y + 2;
  const bottom = box.y + box.height - 2;
  if (right <= left || bottom <= top) return false;
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  for (const [p, q] of [[-dx, a.x - left], [dx, right - a.x], [-dy, a.y - top], [dy, bottom - a.y]]) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 > t1) return false;
  }
  return true;
}

function isFinite4(element) {
  return ["x", "y", "width", "height"].every((key) => Number.isFinite(element[key]));
}

function pick(object, keys) {
  return Object.fromEntries(keys.filter((key) => typeof object[key] === "number").map((key) => [key, object[key]]));
}

function normalize(text) {
  return String(text).toLowerCase().replace(/\s+/g, " ").trim();
}

function oneLine(text) {
  const line = String(text).replace(/\s+/g, " ").trim();
  return line.length > 40 ? `${line.slice(0, 39)}…` : line;
}
