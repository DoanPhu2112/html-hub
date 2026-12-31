// Board layout and geometry helpers (pure functions, no DOM).

export const NODE_W = 220;
export const NODE_H = 72;
export const LINK_NODE_H = 82;
export const GAP_X = 60;
export const GAP_Y = 40;

// A website shown with its content: title bar on top, a strip with the resize grip at the bottom.
export const PANEL_W = 560;
export const PANEL_H = 420;
export const PANEL_MIN_W = 280;
export const PANEL_MIN_H = 200;
export const PANEL_HEAD = 48;
export const PANEL_FOOT = 20;
export const PANEL_SIDE = 10;

/** Whether a node shows the website's content. Links from before this option stay plain links. */
export function isPanel(node) {
  return node.type === 'link' && node.display === 'content' && isWebUrl(node.url);
}

export function isWebUrl(url) {
  try { return ['http:', 'https:'].includes(new URL(url).protocol); } catch { return false; }
}

export function nodeSize(node) {
  if (isPanel(node)) return { w: node.w || PANEL_W, h: node.h || PANEL_H };
  return { w: NODE_W, h: node.type === 'link' ? LINK_NODE_H : NODE_H };
}

export function boxAnchor(cx, cy, tx, ty, w = NODE_W, h = NODE_H) {
  const dx = tx - cx;
  const dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const scale = Math.min(dx ? (w / 2) / Math.abs(dx) : Infinity, dy ? (h / 2) / Math.abs(dy) : Infinity);
  return { x: cx + dx * scale, y: cy + dy * scale };
}

export function edgeGeometry(from, to, bend = 0) {
  const fromSize = nodeSize(from);
  const toSize = nodeSize(to);
  const a = { x: from.x + fromSize.w / 2, y: from.y + fromSize.h / 2 };
  const b = { x: to.x + toSize.w / 2, y: to.y + toSize.h / 2 };
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const control = {
    x: (a.x + b.x) / 2 - ((b.y - a.y) / length) * bend,
    y: (a.y + b.y) / 2 + ((b.x - a.x) / length) * bend,
  };
  const start = boxAnchor(a.x, a.y, control.x, control.y, fromSize.w, fromSize.h);
  const end = boxAnchor(b.x, b.y, control.x, control.y, toSize.w, toSize.h);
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
    const { w, h } = nodeSize(n);
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + w);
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

/** Hosts that only exist on a private network: IP addresses and names without a public domain. */
function isInternalHost(hostname) {
  return /^[\d.]+$/.test(hostname) || hostname.startsWith('[') || !hostname.includes('.') || /\.(local|internal|lan|home|localhost)$/.test(hostname);
}

export function faviconUrl(url) {
  try {
    const u = new URL(url);
    if (isInternalHost(u.hostname)) return null; // do not tell Google about internal servers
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
