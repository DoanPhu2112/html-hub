// Board layout and geometry helpers (pure functions, no DOM).

export const NODE_W = 220;
export const NODE_H = 72;
export const LINK_NODE_H = 82;
export const GAP_X = 60;
export const GAP_Y = 40;

export function boxAnchor(cx, cy, tx, ty, w = NODE_W, h = NODE_H) {
  const dx = tx - cx;
  const dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const scale = Math.min(dx ? (w / 2) / Math.abs(dx) : Infinity, dy ? (h / 2) / Math.abs(dy) : Infinity);
  return { x: cx + dx * scale, y: cy + dy * scale };
}

export function edgeGeometry(from, to, fromH = NODE_H, toH = NODE_H, bend = 0) {
  const a = { x: from.x + NODE_W / 2, y: from.y + fromH / 2 };
  const b = { x: to.x + NODE_W / 2, y: to.y + toH / 2 };
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const control = {
    x: (a.x + b.x) / 2 - ((b.y - a.y) / length) * bend,
    y: (a.y + b.y) / 2 + ((b.x - a.x) / length) * bend,
  };
  const start = boxAnchor(a.x, a.y, control.x, control.y, NODE_W, fromH);
  const end = boxAnchor(b.x, b.y, control.x, control.y, NODE_W, toH);
  const label = {
    x: 0.25 * start.x + 0.5 * control.x + 0.25 * end.x,
    y: 0.25 * start.y + 0.5 * control.y + 0.25 * end.y,
  };
  const r = (v) => Math.round(v * 10) / 10;
  return {
    path: `M ${r(start.x)} ${r(start.y)} Q ${r(control.x)} ${r(control.y)} ${r(end.x)} ${r(end.y)}`,
    label,
  };
}

export function graphBounds(nodes) {
  if (nodes.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const h = n.type === 'link' ? LINK_NODE_H : NODE_H;
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + NODE_W);
    maxY = Math.max(maxY, n.y + h);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function gridSnap(x, y, grid = 20) {
  return { x: Math.round(x / grid) * grid, y: Math.round(y / grid) * grid };
}

const COLORS = ['#1971c2', '#2f9e44', '#e8590c', '#9c36b5', '#c2255c', '#0c8599', '#f08c00', '#5f3dc4'];

export function nodeColor(node, index) {
  if (node.color) return node.color;
  if (node.type === 'link') return '#1971c2';
  if (node.type === 'file') return '#2f9e44';
  if (node.type === 'note') return '#f08c00';
  return COLORS[index % COLORS.length];
}

export function faviconUrl(url) {
  try {
    const u = new URL(url);
    return `https://www.google.com/s2/favicons?domain=${u.hostname}&sz=32`;
  } catch {
    return null;
  }
}

export function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

export function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
