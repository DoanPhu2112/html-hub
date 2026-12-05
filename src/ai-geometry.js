// Geometry shared by the editor (src/editor/ai-changes.js routes the arrows it draws) and the
// server (src/ai-review.js checks the model's layout), so both agree on where an arrow runs.
// Pure functions on plain { type, x, y, width, height } boxes.

export const ARROW_GAP = 8;

export function centerOf(element) {
  return { x: element.x + (element.width || 0) / 2, y: element.y + (element.height || 0) / 2 };
}

/** Point where a ray from the element's centre in `direction` leaves its outline, plus a gap. */
export function edgePoint(element, direction) {
  const center = centerOf(element);
  const length = Math.hypot(direction.x, direction.y);
  if (!length) return center;
  const ux = direction.x / length;
  const uy = direction.y / length;
  const hw = Math.max(1, (element.width || 0) / 2);
  const hh = Math.max(1, (element.height || 0) / 2);
  let t;
  if (element.type === "ellipse") t = 1 / Math.hypot(ux / hw, uy / hh);
  else if (element.type === "diamond") t = 1 / (Math.abs(ux) / hw + Math.abs(uy) / hh);
  else t = Math.min(ux ? hw / Math.abs(ux) : Infinity, uy ? hh / Math.abs(uy) : Infinity);
  return { x: center.x + ux * (t + ARROW_GAP), y: center.y + uy * (t + ARROW_GAP) };
}

/** Excalidraw keeps the first point at [0, 0] and width/height as the points' bounding box. */
export function normalizePoints(x, y, points) {
  const [ox, oy] = points[0];
  const shifted = points.map(([px, py]) => [px - ox, py - oy]);
  const xs = shifted.map(([px]) => px);
  const ys = shifted.map(([, py]) => py);
  return {
    x: x + ox,
    y: y + oy,
    points: shifted,
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}

/** A straight arrow from the edge of `from` to the edge of `to`. */
export function arrowGeometry(from, to) {
  const a = centerOf(from);
  const b = centerOf(to);
  const direction = { x: b.x - a.x, y: b.y - a.y };
  if (Math.hypot(direction.x, direction.y) < 1) return normalizePoints(a.x, a.y, [[0, 0], [100, 0]]);
  const start = edgePoint(from, direction);
  const end = edgePoint(to, { x: -direction.x, y: -direction.y });
  return normalizePoints(start.x, start.y, [[0, 0], [end.x - start.x, end.y - start.y]]);
}
