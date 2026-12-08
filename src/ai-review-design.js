// Layout review for the design AI loop (counterpart of src/ai-review.js for drawings): applies a
// validated proposal to the page summary in memory and lists concrete layout problems the model can
// fix in another round. Pure and deterministic.
//
// Like the drawing review, only shapes the proposal adds or changes are judged; what the user
// designed is never nagged about. Coordinates are absolute. Text sizes are estimates.

const MAX_ISSUES = 20;
const TOLERANCE = 1; // px of slack on edges
const FIT_TOLERANCE = 1.15;
const CHAR_WIDTH = 0.55; // × fontSize
const LINE_HEIGHT = 1.3; // × fontSize
const DEFAULT_FONT_SIZE = 14;
const MOVE_FIELDS = ["x", "y", "width", "height", "parentId", "text", "fontSize"];

/**
 * @param summary  shapes the browser sent ({ id, type, name?, parentId?, x, y, width, height, text?, fontSize?, layout? })
 * @param changes  validated { add, update, delete }
 * @param extra    problems found earlier (e.g. entries dropped by validation), listed first
 * @returns string[] short problems, at most MAX_ISSUES
 */
export function reviewDesignProposal(summary, changes, extra = []) {
  const issues = [...extra];
  const deleted = new Set(changes.delete || []);

  const shapes = new Map();
  for (const shape of summary) {
    if (!deleted.has(shape.id)) shapes.set(shape.id, { ...shape, touched: false, fresh: false });
  }
  for (const change of changes.update || []) {
    const shape = shapes.get(change.id);
    if (!shape) continue;
    const changed = MOVE_FIELDS.some((key) => change[key] !== undefined && change[key] !== shape[key]);
    for (const [key, value] of Object.entries(change)) if (value !== "" || key !== "parentId") shape[key] = value;
    if (change.parentId === "") delete shape.parentId;
    shape.touched ||= changed;
  }
  for (const entry of changes.add || []) shapes.set(entry.id, { ...entry, touched: true, fresh: true });

  const all = [...shapes.values()].filter((shape) => [shape.x, shape.y, shape.width, shape.height].every(Number.isFinite));
  const name = (shape) => (shape.name && shape.name !== shape.id ? `"${shape.id}" (${oneLine(shape.name)})` : `"${shape.id}"`);
  const boardName = (shape) => (shape.name ? `${oneLine(shape.name)}` : shape.id);
  const reported = new Set();

  for (const shape of all) {
    if (!shape.touched) continue;

    // Sticking out of its board.
    const parent = shape.parentId ? shapes.get(shape.parentId) : null;
    if (parent?.type === "board") {
      const out = [];
      if (shape.x < parent.x - TOLERANCE) out.push(`${Math.round(parent.x - shape.x)} px past the left edge`);
      if (shape.y < parent.y - TOLERANCE) out.push(`${Math.round(parent.y - shape.y)} px past the top edge`);
      const right = shape.x + shape.width - (parent.x + parent.width);
      const bottom = shape.y + shape.height - (parent.y + parent.height);
      if (right > TOLERANCE) out.push(`${Math.round(right)} px past the right edge`);
      if (bottom > TOLERANCE) out.push(`${Math.round(bottom)} px past the bottom edge`);
      if (out.length) issues.push(`${name(shape)} sticks out of board "${boardName(parent)}": ${out.join(", ")}`);
    }

    // Text that cannot fit its box.
    if (shape.type === "text" && typeof shape.text === "string") {
      const size = Number.isFinite(shape.fontSize) ? shape.fontSize : DEFAULT_FONT_SIZE;
      const lines = shape.text.split("\n");
      const needWidth = Math.max(...lines.map((line) => line.length)) * size * CHAR_WIDTH;
      const needHeight = lines.length * size * LINE_HEIGHT;
      if (needWidth > shape.width * FIT_TOLERANCE || needHeight > shape.height * FIT_TOLERANCE) {
        issues.push(`text ${name(shape)} needs about ${Math.round(needWidth)}×${Math.round(needHeight)} px at font size ${size} but the box is ${Math.round(shape.width)}×${Math.round(shape.height)} px`);
      }
    }

    // Overlaps with siblings (same parent).
    const flex = parent?.type === "board" && parent.layout;
    for (const other of all) {
      if (other.id === shape.id || (other.parentId || null) !== (shape.parentId || null)) continue;
      const key = [shape.id, other.id].sort().join("|");
      if (reported.has(key)) continue;
      const overlapX = Math.min(shape.x + shape.width, other.x + other.width) - Math.max(shape.x, other.x);
      const overlapY = Math.min(shape.y + shape.height, other.y + other.height) - Math.max(shape.y, other.y);
      if (overlapX <= TOLERANCE || overlapY <= TOLERANCE) continue;
      if (shape.type === "board" && other.type === "board") {
        if (!shape.fresh && !other.fresh) continue;
        reported.add(key);
        const fresh = shape.fresh ? shape : other;
        const against = shape.fresh ? other : shape;
        issues.push(`new board ${name(fresh)} overlaps board ${name(against)} by ${Math.round(overlapX)}×${Math.round(overlapY)} px; move it clear of it`);
        continue;
      }
      if (flex || !parent || parent.type !== "board") continue;
      // A shape sitting wholly on top of a sibling (label on a button, card on a background) is layering, not a clash.
      if (contains(shape, other) || contains(other, shape)) continue;
      reported.add(key);
      issues.push(`${name(shape)} overlaps ${name(other)} by ${Math.round(overlapX)}×${Math.round(overlapY)} px inside "${boardName(parent)}"`);
    }
  }
  return issues.slice(0, MAX_ISSUES);
}

function contains(outer, inner) {
  return inner.x >= outer.x - TOLERANCE && inner.y >= outer.y - TOLERANCE
    && inner.x + inner.width <= outer.x + outer.width + TOLERANCE && inner.y + inner.height <= outer.y + outer.height + TOLERANCE;
}

function oneLine(text) {
  const line = String(text).replace(/\s+/g, " ").trim();
  return line.length > 40 ? `${line.slice(0, 37)}...` : line;
}
