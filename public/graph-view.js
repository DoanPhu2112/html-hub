// Layout, clustering and filtering for the graph page (public/graph.html).
// Pure functions (no DOM) so they are unit-tested in tests/graph-view.test.js.

export const NODE_W = 210;
export const NODE_H = 62;
export const GAP_X = 180;
export const GAP_Y = 44;
export const FRAME_PAD = 22;
export const FRAME_LABEL_H = 30;
const CLUSTER_GAP = 100;
const MAX_ROW_WIDTH = 1700;
export const UNTAGGED = "__untagged";

/** Lower-cased tag names of a node. */
export function nodeTags(node) {
  return (node.tags || []).map((tag) => String(tag).toLowerCase());
}

/** The tag that decides a node's colour and frame: its first one. */
export function primaryTag(node) {
  return nodeTags(node)[0] ?? null;
}

/**
 * Whether a node passes the tag filter. An empty filter shows everything; otherwise a node passes
 * when it has any selected tag (OR), and untagged nodes pass when UNTAGGED is selected.
 */
export function matchesTagFilter(node, selected) {
  if (!selected || selected.size === 0) return true;
  const tags = nodeTags(node);
  if (tags.length === 0) return selected.has(UNTAGGED);
  return tags.some((tag) => selected.has(tag));
}

/**
 * Column (rank) of every node: the longest chain of links leading to it, so content that came
 * first sits on the left. Cycles are broken by taking the earliest remaining node in input order.
 */
export function rankNodes(ids, links) {
  const known = new Set(ids);
  const out = new Map(ids.map((id) => [id, []]));
  const indegree = new Map(ids.map((id) => [id, 0]));
  for (const link of links) {
    if (!known.has(link.fromId) || !known.has(link.toId) || link.fromId === link.toId) continue;
    out.get(link.fromId).push(link.toId);
    indegree.set(link.toId, indegree.get(link.toId) + 1);
  }
  const rank = new Map(ids.map((id) => [id, 0]));
  const done = new Set();
  const order = [];
  const queue = ids.filter((id) => indegree.get(id) === 0);
  while (done.size < ids.length) {
    if (queue.length === 0) queue.push(ids.find((id) => !done.has(id)));
    const id = queue.shift();
    if (done.has(id)) continue;
    done.add(id);
    order.push(id);
    for (const to of out.get(id)) {
      if (done.has(to)) continue;
      rank.set(to, Math.max(rank.get(to), rank.get(id) + 1));
      indegree.set(to, indegree.get(to) - 1);
      if (indegree.get(to) === 0) queue.push(to);
    }
  }
  // Pull nodes right, next to what they lead to, so links stay short (a file that only feeds the
  // last column should not sit in the first one). Ranks only grow, so links still point right.
  const position = new Map(order.map((id, index) => [id, index]));
  for (const id of [...order].reverse()) {
    const next = out.get(id).filter((to) => position.get(to) > position.get(id)).map((to) => rank.get(to));
    if (next.length) rank.set(id, Math.max(rank.get(id), Math.min(...next) - 1));
  }
  return rank;
}

/** Layered layout of some nodes, top-left at (0, 0). Returns { positions, width, height }. */
export function layeredLayout(nodes, links, compare = defaultCompare) {
  const ids = nodes.map((node) => node.id);
  if (ids.length === 0) return { positions: {}, width: 0, height: 0 };
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const rank = rankNodes(ids, links);
  const columns = [];
  for (const node of [...nodes].sort(compare)) {
    const column = rank.get(node.id);
    (columns[column] ||= []).push(node.id);
  }
  const dense = columns.filter(Boolean);

  // Order each column by the average row of its predecessors so links cross less.
  const row = new Map();
  dense.forEach((column, index) => {
    if (index > 0) {
      const score = (id) => {
        const rows = links.filter((link) => link.toId === id && row.has(link.fromId)).map((link) => row.get(link.fromId));
        return rows.length ? rows.reduce((sum, value) => sum + value, 0) / rows.length : Infinity;
      };
      column.sort((a, b) => score(a) - score(b) || compare(byId.get(a), byId.get(b)));
    }
    column.forEach((id, position) => row.set(id, position));
  });

  const tallest = Math.max(...dense.map((column) => column.length));
  const height = tallest * NODE_H + (tallest - 1) * GAP_Y;
  const positions = {};
  dense.forEach((column, index) => {
    const columnHeight = column.length * NODE_H + (column.length - 1) * GAP_Y;
    const top = (height - columnHeight) / 2;
    column.forEach((id, position) => {
      positions[id] = { x: index * (NODE_W + GAP_X), y: top + position * (NODE_H + GAP_Y) };
    });
  });
  return { positions, width: dense.length * NODE_W + (dense.length - 1) * GAP_X, height };
}

function defaultCompare(a, b) {
  return String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.title).localeCompare(String(b.title));
}

/**
 * Positions for every node. Without `clusterOf` it is one layered layout. With it, nodes sharing a
 * cluster key (a tag or a group) are laid out together in a block so their frame does not overlap
 * others; blocks are placed left to right (earliest content first) and wrap into rows.
 * Nodes whose key is null form a last, unframed block.
 */
export function layoutGraph({ nodes, links, clusterOf = null, compare = defaultCompare }) {
  if (!clusterOf) return layeredLayout(nodes, links, compare).positions;

  const globalRank = rankNodes(nodes.map((node) => node.id), links);
  const clusters = new Map();
  for (const node of nodes) {
    const key = clusterOf(node) ?? null;
    if (!clusters.has(key)) clusters.set(key, []);
    clusters.get(key).push(node);
  }
  const minRank = (members) => Math.min(...members.map((node) => globalRank.get(node.id)));
  const ordered = [...clusters.entries()].sort(([keyA, a], [keyB, b]) => {
    if ((keyA === null) !== (keyB === null)) return keyA === null ? 1 : -1;
    return minRank(a) - minRank(b) || String(keyA).localeCompare(String(keyB));
  });

  const positions = {};
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  for (const [key, members] of ordered) {
    const ids = new Set(members.map((node) => node.id));
    const inner = layeredLayout(members, links.filter((link) => ids.has(link.fromId) && ids.has(link.toId)), compare);
    const padX = key === null ? 0 : FRAME_PAD;
    const padTop = key === null ? 0 : FRAME_PAD + FRAME_LABEL_H;
    const blockWidth = inner.width + padX * 2;
    const blockHeight = inner.height + padTop + (key === null ? 0 : FRAME_PAD);
    if (x > 0 && x + blockWidth > MAX_ROW_WIDTH) {
      x = 0;
      y += rowHeight + CLUSTER_GAP;
      rowHeight = 0;
    }
    for (const [id, point] of Object.entries(inner.positions)) positions[id] = { x: x + padX + point.x, y: y + padTop + point.y };
    x += blockWidth + CLUSTER_GAP;
    rowHeight = Math.max(rowHeight, blockHeight);
  }
  return positions;
}

/** Frames around nodes sharing a cluster key, from their current positions. */
export function computeFrames({ nodes, positions, clusterOf }) {
  const boxes = new Map();
  for (const node of nodes) {
    const key = clusterOf(node);
    const point = positions[node.id];
    if (key === null || key === undefined || !point) continue;
    const box = boxes.get(key) || { key, minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, count: 0 };
    box.minX = Math.min(box.minX, point.x);
    box.minY = Math.min(box.minY, point.y);
    box.maxX = Math.max(box.maxX, point.x + NODE_W);
    box.maxY = Math.max(box.maxY, point.y + NODE_H);
    box.count += 1;
    boxes.set(key, box);
  }
  return [...boxes.values()].map((box) => ({
    key: box.key,
    count: box.count,
    x: box.minX - FRAME_PAD,
    y: box.minY - FRAME_PAD - FRAME_LABEL_H,
    width: box.maxX - box.minX + FRAME_PAD * 2,
    height: box.maxY - box.minY + FRAME_PAD * 2 + FRAME_LABEL_H,
  }));
}

/** Where the line from a box's centre towards (tx, ty) leaves the box. */
export function boxAnchor(cx, cy, tx, ty, width = NODE_W, height = NODE_H) {
  const dx = tx - cx;
  const dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const scale = Math.min(dx ? (width / 2) / Math.abs(dx) : Infinity, dy ? (height / 2) / Math.abs(dy) : Infinity);
  return { x: cx + dx * scale, y: cy + dy * scale };
}

/**
 * A link drawn as a quadratic curve between two node boxes (top-left positions). `bend` pushes the
 * curve sideways so two opposite links between the same files do not overlap.
 * Returns the path and the point where its label goes.
 */
export function edgeGeometry(from, to, bend = 0) {
  const a = { x: from.x + NODE_W / 2, y: from.y + NODE_H / 2 };
  const b = { x: to.x + NODE_W / 2, y: to.y + NODE_H / 2 };
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const control = { x: (a.x + b.x) / 2 - ((b.y - a.y) / length) * bend, y: (a.y + b.y) / 2 + ((b.x - a.x) / length) * bend };
  const start = boxAnchor(a.x, a.y, control.x, control.y);
  const end = boxAnchor(b.x, b.y, control.x, control.y);
  const label = { x: 0.25 * start.x + 0.5 * control.x + 0.25 * end.x, y: 0.25 * start.y + 0.5 * control.y + 0.25 * end.y };
  return { path: `M ${round(start.x)} ${round(start.y)} Q ${round(control.x)} ${round(control.y)} ${round(end.x)} ${round(end.y)}`, label };
}

/**
 * Picks the bend of a link so its curve (and label) goes around other nodes instead of through
 * them: tries the preferred bend, then larger ones on either side, and keeps the first clear one
 * (or the one touching the fewest nodes). `obstacles` are top-left positions of the other nodes.
 */
export function routeEdge(from, to, obstacles, preferred = 0) {
  const candidates = [preferred];
  for (let step = 1; step <= 24; step += 1) candidates.push(preferred + step * 15, preferred - step * 15);
  let best = null;
  for (const bend of candidates) {
    const geometry = edgeGeometry(from, to, bend);
    const hits = countHits(geometry, obstacles);
    if (hits === 0) return { ...geometry, bend };
    if (!best || hits < best.hits) best = { ...geometry, bend, hits };
  }
  return best;
}

function countHits({ path, label }, obstacles) {
  const [, x1, y1, cx, cy, x2, y2] = path.match(/M (\S+) (\S+) Q (\S+) (\S+) (\S+) (\S+)/).map(Number);
  const margin = 5;
  let hits = 0;
  for (const box of obstacles) {
    const inside = (x, y) => x > box.x - margin && x < box.x + NODE_W + margin && y > box.y - margin && y < box.y + NODE_H + margin;
    let hit = inside(label.x - 40, label.y) || inside(label.x + 40, label.y);
    for (let t = 0.02; !hit && t < 0.99; t += 0.02) {
      const u = 1 - t;
      hit = inside(u * u * x1 + 2 * u * t * cx + t * t * x2, u * u * y1 + 2 * u * t * cy + t * t * y2);
    }
    if (hit) hits += 1;
  }
  return hits;
}

function round(value) {
  return Math.round(value * 10) / 10;
}

/**
 * Final positions: saved ones (someone arranged the graph) win. With nothing saved, the automatic
 * layout is used as is; otherwise nodes without a saved position (new files, new links from other
 * categories) are stacked in a column to the right of the arranged ones so they never overlap.
 */
export function mergePositions(ids, saved, auto) {
  const kept = Object.fromEntries(ids.filter((id) => saved[id]).map((id) => [id, saved[id]]));
  if (Object.keys(kept).length === 0) return Object.fromEntries(ids.map((id) => [id, auto[id]]));
  const bounds = graphBounds(kept);
  const missing = ids.filter((id) => !saved[id]);
  const result = { ...kept };
  missing.forEach((id, index) => {
    result[id] = { x: bounds.x + bounds.width + GAP_X, y: bounds.y + index * (NODE_H + GAP_Y) };
  });
  return result;
}

/** Bounding box of all positioned nodes (for "fit to screen"). */
export function graphBounds(positions) {
  const points = Object.values(positions);
  if (points.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  const minX = Math.min(...points.map((point) => point.x));
  const minY = Math.min(...points.map((point) => point.y));
  const maxX = Math.max(...points.map((point) => point.x + NODE_W));
  const maxY = Math.max(...points.map((point) => point.y + NODE_H));
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}
