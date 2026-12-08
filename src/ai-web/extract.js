// Deterministic HTML extraction for the AI web research tools: logo candidates and a short page
// summary. Regex based on purpose (no DOM dependency); the output is data for the model, capped.

const SUMMARY_MAX_CHARS = 6 * 1024;
const MAX_CANDIDATES = 10;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

function attributes(tag) {
  const attrs = {};
  for (const match of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    attrs[match[1].toLowerCase()] = decodeEntities(match[3] ?? match[4] ?? match[5] ?? "");
  }
  return attrs;
}

function absolute(href, baseUrl) {
  if (!href || /^\s*(data|javascript|blob):/i.test(href)) return null;
  try {
    const url = new URL(href.trim(), baseUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Code (scripts, styles, comments, templates) removed, so text and tags come from the page itself. */
function withoutCode(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, " ");
}

/**
 * Candidate logo URLs, best first: <img> whose src/class/alt/id mentions "logo" (page order),
 * then apple-touch-icon, og:image, and icons. → [{ url, kind, alt? }] (≤ 10, no duplicates).
 */
export function findLogoCandidates(html, baseUrl) {
  const page = withoutCode(String(html || ""));
  const found = [];
  for (const match of page.matchAll(/<img\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    const haystack = `${attrs.src || ""} ${attrs.class || ""} ${attrs.alt || ""} ${attrs.id || ""}`.toLowerCase();
    if (!haystack.includes("logo") && !haystack.includes("brand")) continue;
    found.push({ rank: haystack.includes("logo") ? 0 : 1, url: absolute(attrs.src || attrs["data-src"], baseUrl), kind: "img", alt: attrs.alt || undefined });
  }
  for (const match of page.matchAll(/<(link|meta)\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    const rel = (attrs.rel || "").toLowerCase();
    const property = (attrs.property || attrs.name || "").toLowerCase();
    if (rel.includes("apple-touch-icon")) found.push({ rank: 2, url: absolute(attrs.href, baseUrl), kind: "apple-touch-icon" });
    else if (property === "og:image" || property === "og:logo") found.push({ rank: 3, url: absolute(attrs.content, baseUrl), kind: "og:image" });
    else if (/(^|\s)icon(\s|$)/.test(rel)) found.push({ rank: 4, url: absolute(attrs.href, baseUrl), kind: "icon" });
  }
  const seen = new Set();
  return found
    .map((entry, index) => ({ ...entry, index }))
    .filter((entry) => entry.url && !seen.has(entry.url) && seen.add(entry.url))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, MAX_CANDIDATES)
    .map(({ rank, index, alt, ...entry }) => (alt ? { ...entry, alt: alt.slice(0, 100) } : entry));
}

function normalizeColor(raw) {
  const hex = raw.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((d) => d + d).join("") : hex[1];
    return `#${digits.toLowerCase()}`;
  }
  const rgb = raw.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i);
  if (rgb && rgb.slice(1, 4).every((n) => Number(n) <= 255)) {
    return `#${rgb.slice(1, 4).map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`;
  }
  return null;
}

/** Colors used in the page's CSS (style blocks and style attributes), most frequent first. */
function cssColors(html) {
  const css = [
    ...[...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)].map((m) => m[1]),
    ...[...html.matchAll(/\bstyle\s*=\s*("([^"]*)"|'([^']*)')/gi)].map((m) => m[2] ?? m[3]),
    ...[...html.matchAll(/<meta\b[^>]*name\s*=\s*["']theme-color["'][^>]*>/gi)].map((m) => attributes(m[0]).content || ""),
  ].join("\n");
  const counts = new Map();
  for (const match of css.matchAll(/#[0-9a-f]{6}\b|#[0-9a-f]{3}\b|rgba?\([^)]*\)/gi)) {
    const color = normalizeColor(match[0]);
    if (color) counts.set(color, (counts.get(color) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([color]) => color).slice(0, 12);
}

const clean = (text) => decodeEntities(text.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

/** { url, title, headings[], text, colors[] }, about 6 KB at most as JSON. */
export function pageSummary(html, baseUrl) {
  const source = String(html || "");
  const page = withoutCode(source);
  const title = clean(page.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] || "").slice(0, 200);
  const headings = [...page.matchAll(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi)].map((m) => clean(m[2]).slice(0, 120)).filter(Boolean).slice(0, 20);
  const body = page.match(/<body\b[^>]*>([\s\S]*)/i)?.[1] ?? page;
  const summary = { url: baseUrl, title, headings, text: "", colors: cssColors(source) };
  const room = SUMMARY_MAX_CHARS - JSON.stringify(summary).length - 16;
  let text = clean(body.replace(/<\/(p|div|li|h\d|section|header|footer|br)\s*>/gi, ". "));
  text = text.replace(/(\.\s*){2,}/g, ". ");
  // JSON escaping can grow the text (quotes, control characters): shrink until it fits.
  while (text && JSON.stringify(text).length > room) text = text.slice(0, Math.max(0, Math.floor(text.length * 0.9)));
  summary.text = text;
  return summary;
}
