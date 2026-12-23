// Quick view of PowerPoint (.pptx) decks: every slide becomes static HTML + inline SVG, no scripts.
// Covers text, pictures, shapes, groups, tables, SmartArt, and theme/layout/master inheritance.
// Not drawn: charts (labelled box), EMF/WMF pictures, effects, animations. Hidden slides are skipped.
//
// All lengths are written in cqw (1% of the slide's width), so slides scale without scripts.

import JSZip from "jszip";
import { DOMParser } from "@xmldom/xmldom";
import { PreviewError, escapeHtml } from "./document-preview.js";

const EMU_PER_POINT = 12700;
// Limits for one deck: a small zip can expand to gigabytes, and pictures are inlined in the page.
const MAX_XML_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const IMAGE_TYPES = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml",
};

export const PPTX_CSS = `
  main.pptx { padding: 24px 24px 80px; }
  .slide-wrap { margin: 0 auto 28px; }
  .slide-wrap figcaption { margin-top: 6px; color: var(--muted); font-size: 13px; text-align: center; }
  .slide { container-type: inline-size; position: relative; overflow: hidden; width: 100%; background-color: #fff; color: #000; box-shadow: 0 0 0 1px var(--line), 0 2px 8px rgba(0,0,0,.12); line-height: 1.2; }
  .slide .n, .slide .im, .slide .tx { position: absolute; }
  .slide .im { inset: 0; background-repeat: no-repeat; background-size: 100% 100%; }
  .slide svg { position: absolute; overflow: visible; pointer-events: none; }
  .slide .tx { inset: 0; display: flex; flex-direction: column; }
  .slide .tx > div { flex: none; }
  .slide p { margin: 0; white-space: pre-wrap; overflow-wrap: break-word; }
  .slide .bu { display: inline-block; text-indent: 0; }
  .slide table { display: table; table-layout: fixed; margin: 0; max-width: none; overflow: visible; }
  .slide td { border: 0; }
  .slide .na { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center; border: 1px dashed #8c959f; background-color: #f6f8fa; color: #59636e; font-size: max(10px, 1.3cqw); }
`;

/** Returns { css, body } for the preview page. Throws PreviewError when the file is not a readable deck. */
export async function renderPptx(buffer) {
  const deck = await openDeck(buffer);
  const slides = [];
  deck.slidePaths.forEach((slidePath, index) => {
    const root = deck.xml(slidePath);
    if (!root || root.getAttribute("show") === "0") return;
    slides.push(`<figure class="slide-wrap"><div class="slide" role="group" aria-label="Slide ${index + 1}" style="aspect-ratio:${deck.width}/${deck.height};${renderSlide(deck, slidePath, root)}</div><figcaption>${index + 1} / ${deck.slidePaths.length}</figcaption></figure>`);
  });
  const ratio = num(deck.width / deck.height);
  // A whole slide fits in the window, below the header.
  const css = `${PPTX_CSS}  main.pptx { max-width: calc(48px + max(280px, min(1200px, (100vh - 120px) * ${ratio}))); }\n${await imageCss(deck)}`;
  return { css, body: slides.join("\n") || "<p><em>This presentation has no visible slides.</em></p>" };
}

// ---------------------------------------------------------------------------
// Package: zip parts, relationships, pictures
// ---------------------------------------------------------------------------

async function openDeck(buffer) {
  let zip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw new PreviewError("This file is not a readable PowerPoint (.pptx) presentation. It may be damaged or password-protected.");
  }
  const texts = new Map();
  let xmlBytes = 0;
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir || !/\.(xml|rels)$/i.test(name) || /^(docProps|customXml)\/|\/(notesSlides|notesMasters|handoutMasters|charts|embeddings|comments)\//i.test(name)) continue;
    xmlBytes += sizeOf(entry);
    if (xmlBytes > MAX_XML_BYTES) throw new PreviewError("This presentation is too large to preview.");
    texts.set(name, entry);
  }
  try {
    for (const [name, entry] of texts) texts.set(name, await entry.async("string"));
  } catch {
    throw new PreviewError("This presentation is damaged and cannot be read.");
  }

  const parsed = new Map();
  const relations = new Map();
  const deck = {
    zip,
    images: new Map(), // zip path -> CSS class
    nextId: 0,
    xml(name) {
      if (!parsed.has(name)) parsed.set(name, texts.has(name) ? parseXml(texts.get(name)) : null);
      return parsed.get(name);
    },
    rels(part) {
      if (!relations.has(part)) relations.set(part, readRels(deck, part));
      return relations.get(part);
    },
    related: (part, type) => [...deck.rels(part).values()].find((rel) => rel.type === type)?.target,
  };

  const main = deck.related("", "officeDocument") || "ppt/presentation.xml";
  const presentation = deck.xml(main);
  if (presentation?.localName !== "presentation") throw new PreviewError("This file is not a readable PowerPoint (.pptx) presentation.");
  const size = kid(presentation, "sldSz");
  deck.width = Math.max(1, int(size, "cx", 9144000));
  deck.height = Math.max(1, int(size, "cy", 6858000));
  deck.defaultText = kid(presentation, "defaultTextStyle");
  const stylesPath = deck.related(main, "tableStyles");
  deck.tableStyles = stylesPath ? deck.xml(stylesPath) : null;
  deck.slidePaths = kids(kid(presentation, "sldIdLst"), "sldId")
    .map((item) => deck.rels(main).get(relId(item, "id"))?.target)
    .filter(Boolean);
  return deck;
}

/** Uncompressed size from the zip directory (JSZip has no public accessor for it). */
const sizeOf = (entry) => entry._data?.uncompressedSize || 0;

function parseXml(source) {
  const fail = (message) => { throw new Error(message); };
  try {
    return new DOMParser({ errorHandler: { warning() {}, error: fail, fatalError: fail } }).parseFromString(source.replace(/^\ufeff/, ""), "text/xml").documentElement;
  } catch {
    return null;
  }
}

function readRels(deck, part) {
  const slash = part.lastIndexOf("/") + 1;
  const root = deck.xml(`${part.slice(0, slash)}_rels/${part.slice(slash)}.rels`);
  const rels = new Map();
  for (const rel of kids(root, "Relationship")) {
    const external = rel.getAttribute("TargetMode") === "External";
    const target = rel.getAttribute("Target");
    rels.set(rel.getAttribute("Id"), {
      type: rel.getAttribute("Type").split("/").pop(),
      external,
      target: external ? target : resolvePath(part.slice(0, slash), target),
    });
  }
  return rels;
}

function resolvePath(base, target) {
  let decoded = target;
  try { decoded = decodeURIComponent(target); } catch {}
  const out = [];
  for (const piece of (decoded.startsWith("/") ? decoded : base + decoded).split("/")) {
    if (piece === "..") out.pop();
    else if (piece && piece !== ".") out.push(piece);
  }
  return out.join("/");
}

/** CSS class that paints the picture; each picture is embedded once however often it is used. */
function imageClass(deck, part, blip) {
  const rel = deck.rels(part).get(relId(blip, "embed"));
  if (!rel || rel.external || !deck.zip.files[rel.target] || !IMAGE_TYPES[extensionOf(rel.target)]) return null;
  if (!deck.images.has(rel.target)) deck.images.set(rel.target, `m${deck.images.size}`);
  return deck.images.get(rel.target);
}

const extensionOf = (name) => name.slice(name.lastIndexOf(".") + 1).toLowerCase();

async function imageCss(deck) {
  const rules = [];
  let total = 0;
  for (const [name, className] of deck.images) {
    const entry = deck.zip.files[name];
    let data = null;
    if (total + sizeOf(entry) <= MAX_IMAGE_BYTES) {
      total += sizeOf(entry);
      data = await entry.async("base64").catch(() => null);
    }
    rules.push(data
      ? `.${className}{background-image:url("data:${IMAGE_TYPES[extensionOf(name)]};base64,${data}")}`
      : `.slide .${className}{background:repeating-linear-gradient(45deg,#eaeef2 0 8px,#f6f8fa 8px 16px)}`);
  }
  return rules.join("\n");
}

// ---------------------------------------------------------------------------
// XML helpers (by local name: prefixes vary, and SmartArt repeats the shape names in its own namespace)
// ---------------------------------------------------------------------------

function kids(el, name) {
  const out = [];
  for (let node = el?.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && (!name || node.localName === name)) out.push(node);
  }
  return out;
}

function kid(el, ...names) {
  let current = el;
  for (const name of names) {
    let node = current?.firstChild;
    while (node && !(node.nodeType === 1 && node.localName === name)) node = node.nextSibling;
    if (!node) return null;
    current = node;
  }
  return current || null;
}

function find(el, name) {
  for (const child of kids(el)) {
    const hit = child.localName === name ? child : find(child, name);
    if (hit) return hit;
  }
  return null;
}

const attr = (el, name) => (el?.hasAttribute(name) ? el.getAttribute(name) : null);

function int(el, name, fallback = 0) {
  const value = Number.parseInt(attr(el, name), 10);
  return Number.isNaN(value) ? fallback : value;
}

function relId(el, name) {
  for (const item of Array.from(el?.attributes || [])) {
    if (item.localName === name && /relationships/.test(item.namespaceURI || "")) return item.value;
  }
  return null;
}

/** First non-null result of fn over a list (inheritance: own value first, then what it inherits from). */
function first(list, fn) {
  for (const item of list) {
    const value = item ? fn(item) : null;
    if (value !== null && value !== undefined) return value;
  }
  return null;
}

const isOn = (value) => value === "1" || value === "true" || value === "on";
const num = (value) => String(Math.round((Number.isFinite(value) ? value : 0) * 1000) / 1000);

// ---------------------------------------------------------------------------
// Colours and fills
// ---------------------------------------------------------------------------

const PRESET_COLORS = {
  black: "000000", white: "FFFFFF", red: "FF0000", green: "008000", blue: "0000FF", yellow: "FFFF00", orange: "FFA500",
  gray: "808080", grey: "808080", ltGray: "D3D3D3", dkGray: "A9A9A9", purple: "800080", navy: "000080", teal: "008080",
  cyan: "00FFFF", magenta: "FF00FF", lime: "00FF00", maroon: "800000", silver: "C0C0C0", dkBlue: "00008B", ltBlue: "ADD8E6",
};
const COLOR_NAMES = new Set(["srgbClr", "schemeClr", "sysClr", "prstClr", "scrgbClr", "hslClr"]);
const FILL_NAMES = new Set(["noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill"]);

const hexToRgb = (hex) => (/^[0-9a-f]{6}$/i.test(hex || "") ? [0, 2, 4].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) : [0, 0, 0]);

/** The colour given by a child of el, as { rgb, alpha }; null when there is none. */
function colorIn(el, ctx) {
  const node = kids(el).find((child) => COLOR_NAMES.has(child.localName));
  if (!node) return null;
  let base;
  const value = attr(node, "val");
  if (node.localName === "schemeClr") {
    if (value === "phClr") base = ctx.phClr || { rgb: [0, 0, 0], alpha: 1 };
    else base = { rgb: hexToRgb(ctx.theme.colors[ctx.colorMap[value] || value]), alpha: 1 };
  } else if (node.localName === "sysClr") {
    base = { rgb: hexToRgb(attr(node, "lastClr") || (value === "window" ? "FFFFFF" : "000000")), alpha: 1 };
  } else if (node.localName === "prstClr") {
    base = { rgb: hexToRgb(PRESET_COLORS[value]), alpha: 1 };
  } else if (node.localName === "scrgbClr") {
    base = { rgb: ["r", "g", "b"].map((name) => clamp(int(node, name) / 100000) * 255), alpha: 1 };
  } else if (node.localName === "hslClr") {
    base = { rgb: hslToRgb([int(node, "hue") / 21600000, int(node, "sat") / 100000, int(node, "lum") / 100000]), alpha: 1 };
  } else {
    base = { rgb: hexToRgb(value), alpha: 1 };
  }
  let { rgb, alpha } = base;
  for (const mod of kids(node)) {
    const amount = int(mod, "val", 100000) / 100000;
    if (mod.localName === "alpha") alpha = clamp(amount);
    else if (mod.localName === "alphaMod") alpha = clamp(alpha * amount);
    else if (mod.localName === "tint") rgb = rgb.map((c) => fromLinear(toLinear(c) * amount + 1 - amount));
    else if (mod.localName === "shade") rgb = rgb.map((c) => fromLinear(toLinear(c) * amount));
    else if (["lumMod", "lumOff", "satMod", "satOff"].includes(mod.localName)) {
      const hsl = rgbToHsl(rgb);
      const at = mod.localName.startsWith("lum") ? 2 : 1;
      hsl[at] = clamp(mod.localName.endsWith("Mod") ? hsl[at] * amount : hsl[at] + amount);
      rgb = hslToRgb(hsl);
    }
  }
  return { rgb, alpha };
}

const clamp = (value) => Math.min(1, Math.max(0, value));

// PowerPoint mixes tints and shades in linear light, not in sRGB.
const toLinear = (c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
const fromLinear = (value) => 255 * (value <= 0.0031308 ? value * 12.92 : 1.055 * clamp(value) ** (1 / 2.4) - 0.055);

function rgbToHsl(rgb) {
  const [r, g, b] = rgb.map((c) => c / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb([h, s, l]) {
  const a = s * Math.min(l, 1 - l);
  return [0, 8, 4].map((n) => {
    const k = (n + h * 12) % 12;
    return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  });
}

const cssColor = ({ rgb, alpha }) => `rgba(${rgb.map((c) => Math.round(c)).join(",")},${num(alpha)})`;

/** The fill among el's children: null (not set, so inherit) or { type: none | solid | gradient | image }. */
function fillIn(el, ctx) {
  const node = kids(el).find((child) => FILL_NAMES.has(child.localName));
  return node ? fillOf(node, ctx) : null;
}

function fillOf(node, ctx) {
  if (node.localName === "grpFill") return ctx.groupFill || { type: "none" };
  if (node.localName === "solidFill") {
    const color = colorIn(node, ctx);
    return color ? { type: "solid", color } : { type: "none" };
  }
  if (node.localName === "pattFill") {
    const color = colorIn(kid(node, "bgClr"), ctx) || colorIn(kid(node, "fgClr"), ctx);
    return color ? { type: "solid", color } : { type: "none" };
  }
  if (node.localName === "gradFill") {
    const stops = kids(kid(node, "gsLst"), "gs")
      .map((stop) => ({ at: int(stop, "pos") / 1000, color: colorIn(stop, ctx) }))
      .filter((stop) => stop.color)
      .sort((a, b) => a.at - b.at);
    if (stops.length === 0) return { type: "none" };
    return { type: "gradient", stops, radial: Boolean(kid(node, "path")), angle: int(kid(node, "lin"), "ang") / 60000 };
  }
  if (node.localName === "blipFill") {
    const className = imageClass(ctx.deck, ctx.part, kid(node, "blip"));
    return className ? { type: "image", className, style: cropStyle(kid(node, "srcRect")) } : { type: "none" };
  }
  return { type: "none" };
}

/** Fill number idx of a theme style list, in the referencing element's colour. */
function themeFill(ref, ctx) {
  const idx = int(ref, "idx");
  if (idx === 0) return null;
  const list = kids(kid(ctx.theme.format, idx > 1000 ? "bgFillStyleLst" : "fillStyleLst"));
  const node = list[(idx > 1000 ? idx - 1000 : idx) - 1];
  const phClr = colorIn(ref, ctx);
  if (!node) return phClr ? { type: "solid", color: phClr } : null;
  return fillOf(node, { ...ctx, phClr, part: ctx.theme.part });
}

function cropStyle(rect) {
  const [l, t, r, b] = ["l", "t", "r", "b"].map((name) => int(rect, name) / 100000);
  if (!(l || t || r || b) || l + r >= 1 || t + b >= 1) return "";
  const position = (before, after) => num(before + after === 0 ? 0 : (before / (before + after)) * 100);
  return `background-size:${num(100 / (1 - l - r))}% ${num(100 / (1 - t - b))}%;background-position:${position(l, r)}% ${position(t, b)}%;`;
}

const gradientStops = (fill) => fill.stops.map((stop) => `${cssColor(stop.color)} ${num(stop.at)}%`).join(",");

function cssBackground(fill) {
  if (fill?.type === "solid") return `background-color:${cssColor(fill.color)};`;
  if (fill?.type === "gradient") {
    if (fill.stops.length === 1) return `background-color:${cssColor(fill.stops[0].color)};`;
    return fill.radial ? `background-image:radial-gradient(${gradientStops(fill)});` : `background-image:linear-gradient(${num(fill.angle + 90)}deg,${gradientStops(fill)});`;
  }
  return "";
}

/** SVG paint for a fill: { defs, value }. */
function svgPaint(fill, ctx) {
  if (fill?.type === "solid") return { defs: "", value: cssColor(fill.color) };
  if (fill?.type !== "gradient") return { defs: "", value: "none" };
  const id = `g${ctx.deck.nextId++}`;
  const stops = fill.stops.map((stop) => `<stop offset="${num(stop.at)}%" stop-color="${cssColor(stop.color)}"/>`).join("");
  const defs = fill.radial
    ? `<radialGradient id="${id}">${stops}</radialGradient>`
    : `<linearGradient id="${id}" gradientTransform="rotate(${num(fill.angle)} .5 .5)">${stops}</linearGradient>`;
  return { defs, value: `url(#${id})` };
}

// ---------------------------------------------------------------------------
// Slides
// ---------------------------------------------------------------------------

function readTheme(deck, part) {
  const root = part ? deck.xml(part) : null;
  const elements = kid(root, "themeElements");
  const colors = { dk1: "000000", lt1: "FFFFFF", dk2: "44546A", lt2: "E7E6E6", accent1: "4472C4", accent2: "ED7D31", accent3: "A5A5A5", accent4: "FFC000", accent5: "5B9BD5", accent6: "70AD47", hlink: "0563C1", folHlink: "954F72" };
  for (const item of kids(kid(elements, "clrScheme"))) {
    const color = kids(item)[0];
    const hex = attr(color, "lastClr") || attr(color, "val");
    if (/^[0-9a-f]{6}$/i.test(hex || "")) colors[item.localName] = hex;
  }
  const font = (name) => attr(kid(elements, "fontScheme", name, "latin"), "typeface") || "";
  return { part, colors, major: font("majorFont"), minor: font("minorFont"), format: kid(elements, "fmtScheme") };
}

/** Rest of the slide's style attribute (background), the closing `">`, and the slide's content. */
function renderSlide(deck, slidePath, slide) {
  const layoutPath = deck.related(slidePath, "slideLayout");
  const layout = layoutPath ? deck.xml(layoutPath) : null;
  const masterPath = layoutPath ? deck.related(layoutPath, "slideMaster") : null;
  const master = masterPath ? deck.xml(masterPath) : null;

  const colorMap = { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" };
  const mapping = kid(slide, "clrMapOvr", "overrideClrMapping") || kid(layout, "clrMapOvr", "overrideClrMapping") || kid(master, "clrMap");
  for (const item of Array.from(mapping?.attributes || [])) colorMap[item.name] = item.value;

  const shared = { deck, layout, master, colorMap, theme: readTheme(deck, masterPath && deck.related(masterPath, "theme")) };
  const layers = [
    { ...shared, kind: "slide", part: slidePath, root: slide },
    { ...shared, kind: "layout", part: layoutPath, root: layout },
    { ...shared, kind: "master", part: masterPath, root: master },
  ].filter((layer) => layer.root);

  const background = first(layers, (layer) => {
    const bg = kid(layer.root, "cSld", "bg");
    if (!bg) return null;
    return fillIn(kid(bg, "bgPr"), layer) || themeFill(kid(bg, "bgRef"), layer);
  });

  const visible = [layers[0]];
  if (attr(slide, "showMasterSp") !== "0") {
    if (layout) visible.unshift(layers.find((layer) => layer.kind === "layout"));
    if (master && attr(layout, "showMasterSp") !== "0") visible.unshift(layers.find((layer) => layer.kind === "master"));
  }
  const image = background?.type === "image" ? `<div class="im ${background.className}" style="${background.style}"></div>` : "";
  const content = visible.map((layer) => renderTree(kid(layer.root, "cSld", "spTree"), layer, { x: 0, y: 0, sx: 1, sy: 1 })).join("");
  return `${cssBackground(background)}">${image}${content}`;
}

function renderTree(tree, ctx, frame) {
  return kids(tree).map((node) => {
    try {
      return renderNode(node, ctx, frame);
    } catch (error) {
      // One odd shape must not take the whole deck down.
      console.warn(`[pptx-preview] skipped ${node.localName} in ${ctx.part}: ${error.message}`);
      return "";
    }
  }).join("");
}

function renderNode(node, ctx, frame) {
  switch (node.localName) {
    case "sp":
    case "cxnSp": return renderShape(node, ctx, frame);
    case "pic": return renderPicture(node, ctx, frame);
    case "grpSp": return renderGroup(node, ctx, frame);
    case "graphicFrame": return renderGraphicFrame(node, ctx, frame);
    case "AlternateContent":
      // The fallback uses plain shapes or a picture; the choice needs newer features.
      return renderTree(kid(node, "Fallback"), ctx, frame) || renderTree(kid(node, "Choice"), ctx, frame);
    default: return "";
  }
}

/** Position of an xfrm on the slide, in EMU, with the scale of the surrounding groups applied. */
function boxOf(xfrm, frame) {
  const off = kid(xfrm, "off");
  const ext = kid(xfrm, "ext");
  if (!off || !ext) return null;
  return {
    x: (int(off, "x") - frame.x) * frame.sx,
    y: (int(off, "y") - frame.y) * frame.sy,
    w: Math.max(0, int(ext, "cx") * frame.sx),
    h: Math.max(0, int(ext, "cy") * frame.sy),
    rot: int(xfrm, "rot") / 60000,
    flipH: isOn(attr(xfrm, "flipH")),
    flipV: isOn(attr(xfrm, "flipV")),
  };
}

const unit = (emu, ctx) => `${num((emu / ctx.deck.width) * 100)}cqw`;
const pointUnit = (points, ctx) => unit(points * EMU_PER_POINT, ctx);
const flipStyle = (box) => (box.flipH || box.flipV ? `transform:scale(${box.flipH ? -1 : 1},${box.flipV ? -1 : 1});` : "");

function boxStyle(box, ctx, extra = "") {
  const rotate = box.rot ? `transform:rotate(${num(box.rot)}deg)${extra};` : extra ? `transform:${extra};` : "";
  return `left:${unit(box.x, ctx)};top:${unit(box.y, ctx)};width:${unit(box.w, ctx)};height:${unit(box.h, ctx)};${rotate}`;
}

function renderGroup(node, ctx, frame) {
  const props = kid(node, "grpSpPr");
  const xfrm = kid(props, "xfrm");
  const groupCtx = { ...ctx, groupFill: fillIn(props, ctx) || ctx.groupFill };
  const box = boxOf(xfrm, frame);
  if (!box) return renderTree(node, groupCtx, frame);
  const childOff = kid(xfrm, "chOff");
  const childExt = kid(xfrm, "chExt");
  const inner = {
    x: int(childOff, "x"),
    y: int(childOff, "y"),
    sx: int(childExt, "cx") ? box.w / int(childExt, "cx") : frame.sx,
    sy: int(childExt, "cy") ? box.h / int(childExt, "cy") : frame.sy,
  };
  const flip = box.flipH || box.flipV ? ` scale(${box.flipH ? -1 : 1},${box.flipV ? -1 : 1})` : "";
  // Text in a mirrored group stays readable.
  groupCtx.mirrored = Boolean(ctx.mirrored) !== box.flipH;
  return `<div class="n" style="${boxStyle(box, ctx, flip)}">${renderTree(node, groupCtx, inner)}</div>`;
}

/** The layout's and master's placeholders this shape inherits from. */
function placeholderChain(ph, ctx) {
  if (!ph || ctx.kind !== "slide") return [];
  const type = attr(ph, "type") || "obj";
  const idx = attr(ph, "idx") || "0";
  const placeholders = (root) => kids(kid(root, "cSld", "spTree"), "sp")
    .map((sp) => ({ sp, ph: kid(sp, "nvSpPr", "nvPr", "ph") }))
    .filter((item) => item.ph)
    .map((item) => ({ sp: item.sp, type: attr(item.ph, "type") || "obj", idx: attr(item.ph, "idx") || "0" }));
  const isTitle = (value) => value === "title" || value === "ctrTitle";
  const same = (a, b) => a === b || (isTitle(a) && isTitle(b));

  const inLayout = placeholders(ctx.layout);
  const layoutMatch = (idx !== "0" && inLayout.find((item) => item.idx === idx)) || inLayout.find((item) => same(item.type, type));
  const masterType = layoutMatch && type === "obj" ? layoutMatch.type : type;
  const wanted = isTitle(masterType) ? "title" : ["dt", "ftr", "sldNum"].includes(masterType) ? masterType : "body";
  const masterMatch = placeholders(ctx.master).find((item) => item.type === wanted);
  return [layoutMatch?.sp, masterMatch?.sp].filter(Boolean);
}

function renderShape(node, ctx, frame) {
  const ph = kids(node).map((child) => kid(child, "nvPr", "ph")).find(Boolean);
  // Placeholders of layouts and masters are prompts, not content.
  if (ph && ctx.kind !== "slide") return "";
  const chain = [node, ...placeholderChain(ph, ctx)];
  const props = chain.map((sp) => kid(sp, "spPr"));
  const box = boxOf(first(props, (item) => kid(item, "xfrm")), frame);
  if (!box) return "";
  const style = kid(node, "style");
  const fill = node.localName === "cxnSp" ? null : first(props, (item) => fillIn(item, ctx)) || themeFill(kid(style, "fillRef"), ctx);
  const line = lineOf(props, style, ctx);
  const geometry = first(props, (item) => kid(item, "prstGeom") || kid(item, "custGeom"));

  const image = fill?.type === "image" ? `<div class="im ${fill.className}" style="${fill.style}${clipStyle(geometry, box, ctx)}${flipStyle(box)}"></div>` : "";
  const outline = geometrySvg(geometry, box, fill, line, ctx);
  const text = kid(node, "txBody") ? renderTextBox(node, chain, ph, box, attr(geometry, "prst"), ctx) : "";
  if (!image && !outline && !text) return "";
  return `<div class="n" style="${boxStyle(box, ctx)}">${image}${outline}${text}</div>`;
}

function renderPicture(node, ctx, frame) {
  const ph = kid(node, "nvPicPr", "nvPr", "ph");
  const props = [node, ...placeholderChain(ph, ctx)].map((sp) => kid(sp, "spPr"));
  const box = boxOf(first(props, (item) => kid(item, "xfrm")), frame);
  if (!box) return "";
  const blip = kid(node, "blipFill", "blip");
  const className = imageClass(ctx.deck, ctx.part, blip);
  const label = attr(kid(node, "nvPicPr", "cNvPr"), "descr") || "Picture";
  if (!className) return placeholder(box, ctx, "Picture (format not supported in quick view)");
  const geometry = kid(props[0], "prstGeom");
  const opacity = attr(kid(blip, "alphaModFix"), "amt");
  const css = `${cropStyle(kid(node, "blipFill", "srcRect"))}${clipStyle(geometry, box, ctx)}${flipStyle(box)}${opacity ? `opacity:${num(clamp(Number(opacity) / 100000))};` : ""}`;
  const outline = geometrySvg(geometry, box, null, lineOf([props[0]], kid(node, "style"), ctx), ctx);
  return `<div class="n" style="${boxStyle(box, ctx)}${cssBackground(fillIn(props[0], ctx))}"><div class="im ${className}" role="img" aria-label="${escapeHtml(label)}" style="${css}"></div>${outline}</div>`;
}

function clipStyle(geometry, box, ctx) {
  const preset = attr(geometry, "prst");
  if (preset === "ellipse") return "border-radius:50%;";
  if (preset === "roundRect") return `border-radius:${unit(Math.min(box.w, box.h) * Math.min(0.5, adjust(geometry, "adj", 16667)), ctx)};`;
  return "";
}

const placeholder = (box, ctx, label) => `<div class="n" style="${boxStyle(box, ctx)}"><div class="na">${escapeHtml(label)}</div></div>`;

function renderGraphicFrame(node, ctx, frame) {
  const ph = kid(node, "nvGraphicFramePr", "nvPr", "ph");
  const box = boxOf(kid(node, "xfrm"), frame) || boxOf(first(placeholderChain(ph, ctx), (sp) => kid(sp, "spPr", "xfrm")), frame);
  const data = kid(node, "graphic", "graphicData");
  if (!box || !data) return "";
  const table = kid(data, "tbl");
  if (table) return `<div class="n" style="${boxStyle(box, ctx)}">${renderTable(table, box, ctx)}</div>`;

  const diagram = kid(data, "relIds");
  if (diagram) {
    // PowerPoint stores the finished SmartArt drawing as ordinary shapes in a separate part.
    const dataPart = ctx.deck.rels(ctx.part).get(relId(diagram, "dm"))?.target;
    const extension = dataPart ? find(ctx.deck.xml(dataPart), "dataModelExt") : null;
    const part = ctx.deck.rels(ctx.part).get(attr(extension, "relId"))?.target;
    const tree = part ? kid(ctx.deck.xml(part), "spTree") : null;
    if (tree) return `<div class="n" style="${boxStyle(box, ctx)}">${renderTree(tree, { ...ctx, part }, { x: 0, y: 0, sx: frame.sx, sy: frame.sy })}</div>`;
    return placeholder(box, ctx, "SmartArt (download the file to see it)");
  }
  if (find(data, "chart") || /chart/.test(attr(data, "uri") || "")) return placeholder(box, ctx, "Chart (download the file to see it)");
  const picture = find(data, "pic"); // preview picture of an embedded object
  return picture ? renderPicture(picture, ctx, frame) : placeholder(box, ctx, "Embedded object");
}

// ---------------------------------------------------------------------------
// Shape outlines
// ---------------------------------------------------------------------------

const DASHES = { dot: [1, 1], sysDot: [1, 1], dash: [4, 3], sysDash: [3, 1], lgDash: [8, 3], dashDot: [4, 3, 1, 3], sysDashDot: [3, 1, 1, 1], lgDashDot: [8, 3, 1, 3], lgDashDotDot: [8, 3, 1, 3, 1, 3], sysDashDotDot: [3, 1, 1, 1, 1, 1] };

/** { fill, width (points), dash, head, tail } or null for no outline. */
function lineOf(props, style, ctx) {
  const lines = props.map((item) => kid(item, "ln")).filter(Boolean);
  const ref = kid(style, "lnRef");
  const refIndex = int(ref, "idx");
  const themeLine = refIndex > 0 ? kids(kid(ctx.theme.format, "lnStyleLst"), "ln")[refIndex - 1] : null;
  let fill = first(lines, (item) => fillIn(item, ctx));
  if (!fill && refIndex > 0) {
    const color = colorIn(ref, ctx);
    if (color) fill = { type: "solid", color };
  }
  if (!fill || fill.type === "none" || fill.type === "image") return null;
  const all = [...lines, themeLine];
  const end = (name) => { const type = first(lines, (item) => attr(kid(item, name), "type")); return Boolean(type) && type !== "none"; };
  return {
    fill,
    width: Number(first(all, (item) => attr(item, "w")) ?? 9525) / EMU_PER_POINT,
    dash: DASHES[first(all, (item) => attr(kid(item, "prstDash"), "val"))],
    head: end("headEnd"),
    tail: end("tailEnd"),
  };
}

function geometrySvg(geometry, box, fill, line, ctx) {
  const painted = fill && fill.type !== "none" && fill.type !== "image";
  if (!painted && !line) return "";
  const w = box.w / EMU_PER_POINT;
  const h = box.h / EMU_PER_POINT;
  const paths = geometry?.localName === "custGeom" ? customPaths(geometry, w, h) : [presetPath(geometry, w, h)];
  const paint = svgPaint(painted ? fill : null, ctx);
  let defs = paint.defs;
  let stroke = "";
  if (line) {
    const ink = svgPaint(line.fill, ctx);
    const width = Math.max(0.25, line.width);
    defs += ink.defs;
    stroke = ` stroke="${ink.value}" stroke-width="${num(width)}"${line.dash ? ` stroke-dasharray="${line.dash.map((part) => num(part * width)).join(" ")}"` : ""}`;
    if (line.head || line.tail) {
      const id = `a${ctx.deck.nextId++}`;
      const color = line.fill.type === "solid" ? line.fill.color : line.fill.stops[0].color;
      defs += `<marker id="${id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="${cssColor(color)}"/></marker>`;
      stroke += `${line.head ? ` marker-start="url(#${id})"` : ""}${line.tail ? ` marker-end="url(#${id})"` : ""}`;
    }
  }
  // Padded by 1pt: an SVG with zero width or height (straight lines) would not be drawn at all.
  const size = `left:${pointUnit(-1, ctx)};top:${pointUnit(-1, ctx)};width:${pointUnit(w + 2, ctx)};height:${pointUnit(h + 2, ctx)};`;
  return `<svg aria-hidden="true" viewBox="-1 -1 ${num(w + 2)} ${num(h + 2)}" preserveAspectRatio="none" style="${size}${flipStyle(box)}">${defs ? `<defs>${defs}</defs>` : ""}${paths.map((path) => `<path d="${path.d}" fill="${path.open ? "none" : paint.value}" fill-rule="evenodd"${path.noStroke ? "" : stroke}/>`).join("")}</svg>`;
}

function adjust(geometry, name, fallback) {
  const guide = kids(kid(geometry, "avLst"), "gd").find((item) => attr(item, "name") === name);
  const value = Number(/^val (-?\d+)$/.exec(attr(guide, "fmla") || "")?.[1] ?? fallback);
  return value / 100000;
}

const polygon = (points) => ({ d: `M${points.map(([x, y]) => `${num(x)} ${num(y)}`).join("L")}z` });

const ellipsePath = (cx, cy, rx, ry) => `M${num(cx - rx)} ${num(cy)}A${num(rx)} ${num(ry)} 0 1 1 ${num(cx + rx)} ${num(cy)}A${num(rx)} ${num(ry)} 0 1 1 ${num(cx - rx)} ${num(cy)}z`;

function roundedRect(w, h, [tl, tr, br, bl]) {
  const arc = (r, x, y) => (r ? `A${num(r)} ${num(r)} 0 0 1 ${num(x)} ${num(y)}` : "");
  return { d: `M${num(tl)} 0L${num(w - tr)} 0${arc(tr, w, tr)}L${num(w)} ${num(h - br)}${arc(br, w - br, h)}L${num(bl)} ${num(h)}${arc(bl, 0, h - bl)}L0 ${num(tl)}${arc(tl, tl, 0)}z` };
}

function presetPath(geometry, w, h) {
  const preset = attr(geometry, "prst") || "rect";
  const s = Math.min(w, h);
  const adj = (name, fallback) => adjust(geometry, name, fallback);
  const scaled = (points) => polygon(points.map(([x, y]) => [x * w, y * h]));
  switch (preset) {
    case "line":
    case "straightConnector1": return { d: `M0 0L${num(w)} ${num(h)}`, open: true };
    case "bentConnector2": return { d: `M0 0L${num(w)} 0L${num(w)} ${num(h)}`, open: true };
    case "bentConnector3":
    case "bentConnector4":
    case "bentConnector5": {
      const x = num(w * adj("adj1", 50000));
      return { d: `M0 0L${x} 0L${x} ${num(h)}L${num(w)} ${num(h)}`, open: true };
    }
    case "curvedConnector2": return { d: `M0 0Q${num(w)} 0 ${num(w)} ${num(h)}`, open: true };
    case "curvedConnector3":
    case "curvedConnector4":
    case "curvedConnector5": {
      const x = num(w * adj("adj1", 50000));
      return { d: `M0 0C${x} 0 ${x} ${num(h)} ${num(w)} ${num(h)}`, open: true };
    }
    case "arc": {
      const start = (adj("adj1", 16200000) * 100000) / 60000;
      const end = (adj("adj2", 0) * 100000) / 60000;
      const at = (deg) => `${num(w / 2 + (w / 2) * Math.cos((deg * Math.PI) / 180))} ${num(h / 2 + (h / 2) * Math.sin((deg * Math.PI) / 180))}`;
      return { d: `M${at(start)}A${num(w / 2)} ${num(h / 2)} 0 ${(end - start + 360) % 360 > 180 ? 1 : 0} 1 ${at(end)}`, open: true };
    }
    case "leftBracket": return { d: `M${num(w)} 0Q0 0 0 ${num(s / 6)}L0 ${num(h - s / 6)}Q0 ${num(h)} ${num(w)} ${num(h)}`, open: true };
    case "rightBracket": return { d: `M0 0Q${num(w)} 0 ${num(w)} ${num(s / 6)}L${num(w)} ${num(h - s / 6)}Q${num(w)} ${num(h)} 0 ${num(h)}`, open: true };
    case "leftBrace": return { d: `M${num(w)} 0Q${num(w / 2)} 0 ${num(w / 2)} ${num(h * 0.1)}L${num(w / 2)} ${num(h * 0.4)}Q${num(w / 2)} ${num(h / 2)} 0 ${num(h / 2)}Q${num(w / 2)} ${num(h / 2)} ${num(w / 2)} ${num(h * 0.6)}L${num(w / 2)} ${num(h * 0.9)}Q${num(w / 2)} ${num(h)} ${num(w)} ${num(h)}`, open: true };
    case "rightBrace": return { d: `M0 0Q${num(w / 2)} 0 ${num(w / 2)} ${num(h * 0.1)}L${num(w / 2)} ${num(h * 0.4)}Q${num(w / 2)} ${num(h / 2)} ${num(w)} ${num(h / 2)}Q${num(w / 2)} ${num(h / 2)} ${num(w / 2)} ${num(h * 0.6)}L${num(w / 2)} ${num(h * 0.9)}Q${num(w / 2)} ${num(h)} 0 ${num(h)}`, open: true };
    case "ellipse":
    case "cloud":
    case "teardrop":
    case "wedgeEllipseCallout":
    case "flowChartConnector": return { d: ellipsePath(w / 2, h / 2, w / 2, h / 2) };
    case "donut": {
      const ring = s * adj("adj", 25000);
      return { d: ellipsePath(w / 2, h / 2, w / 2, h / 2) + ellipsePath(w / 2, h / 2, Math.max(0, w / 2 - ring), Math.max(0, h / 2 - ring)) };
    }
    case "roundRect":
    case "wedgeRoundRectCallout":
    case "flowChartAlternateProcess": {
      const r = s * Math.min(0.5, adj(preset === "wedgeRoundRectCallout" ? "adj3" : "adj", 16667));
      return roundedRect(w, h, [r, r, r, r]);
    }
    case "flowChartTerminator": return roundedRect(w, h, [s / 2, s / 2, s / 2, s / 2]);
    case "can": return roundedRect(w, h, [s / 6, s / 6, s / 6, s / 6]);
    case "round1Rect": return roundedRect(w, h, [0, s * Math.min(0.5, adj("adj", 16667)), 0, 0]);
    case "round2SameRect": {
      const top = s * Math.min(0.5, adj("adj1", 16667));
      const bottom = s * Math.min(0.5, adj("adj2", 0));
      return roundedRect(w, h, [top, top, bottom, bottom]);
    }
    case "round2DiagRect": {
      const a = s * Math.min(0.5, adj("adj1", 16667));
      const b = s * Math.min(0.5, adj("adj2", 0));
      return roundedRect(w, h, [a, b, a, b]);
    }
    case "triangle":
    case "flowChartExtract": return scaled([[adj("adj", 50000), 0], [1, 1], [0, 1]]);
    case "rtTriangle": return scaled([[0, 0], [1, 1], [0, 1]]);
    case "diamond":
    case "flowChartDecision": return scaled([[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]]);
    case "parallelogram":
    case "flowChartInputOutput": {
      const x = Math.min(w, s * adj("adj", 25000));
      return polygon([[x, 0], [w, 0], [w - x, h], [0, h]]);
    }
    case "trapezoid": {
      const x = Math.min(w / 2, s * adj("adj", 25000));
      return polygon([[x, 0], [w - x, 0], [w, h], [0, h]]);
    }
    case "pentagon": return scaled([[0.5, 0], [1, 0.382], [0.809, 1], [0.191, 1], [0, 0.382]]);
    case "hexagon": {
      const x = Math.min(w / 2, s * adj("adj", 25000));
      return polygon([[x, 0], [w - x, 0], [w, h / 2], [w - x, h], [x, h], [0, h / 2]]);
    }
    case "octagon": {
      const c = s * adj("adj", 29289);
      return polygon([[c, 0], [w - c, 0], [w, c], [w, h - c], [w - c, h], [c, h], [0, h - c], [0, c]]);
    }
    case "homePlate": {
      const x = w - Math.min(w, s * adj("adj", 50000));
      return polygon([[0, 0], [x, 0], [w, h / 2], [x, h], [0, h]]);
    }
    case "chevron": {
      const x = Math.min(w, s * adj("adj", 50000));
      return polygon([[0, 0], [w - x, 0], [w, h / 2], [w - x, h], [0, h], [x, h / 2]]);
    }
    case "plus": {
      const c = s * adj("adj", 25000);
      return polygon([[c, 0], [w - c, 0], [w - c, c], [w, c], [w, h - c], [w - c, h - c], [w - c, h], [c, h], [c, h - c], [0, h - c], [0, c], [c, c]]);
    }
    case "star5": return scaled([[0.5, 0], [0.618, 0.382], [1, 0.382], [0.691, 0.618], [0.809, 1], [0.5, 0.764], [0.191, 1], [0.309, 0.618], [0, 0.382], [0.382, 0.382]]);
    case "rightArrow":
    case "leftArrow":
    case "upArrow":
    case "downArrow": {
      // Drawn pointing right along its length, then turned.
      const vertical = preset === "upArrow" || preset === "downArrow";
      const [length, breadth] = vertical ? [h, w] : [w, h];
      const neck = length - Math.min(length, s * adj("adj2", 50000));
      const edge = (breadth * (1 - Math.min(1, adj("adj1", 50000)))) / 2;
      const points = [[0, edge], [neck, edge], [neck, 0], [length, breadth / 2], [neck, breadth], [neck, breadth - edge], [0, breadth - edge]];
      const mirrored = preset === "leftArrow" || preset === "upArrow";
      return polygon(points.map(([along, across]) => {
        const position = mirrored ? length - along : along;
        return vertical ? [across, position] : [position, across];
      }));
    }
    case "leftRightArrow": {
      const x = Math.min(w / 2, s * adj("adj2", 50000));
      const edge = (h * (1 - Math.min(1, adj("adj1", 50000)))) / 2;
      return polygon([[0, h / 2], [x, 0], [x, edge], [w - x, edge], [w - x, 0], [w, h / 2], [w - x, h], [w - x, h - edge], [x, h - edge], [x, h]]);
    }
    default: return scaled([[0, 0], [1, 0], [1, 1], [0, 1]]);
  }
}

function customPaths(geometry, w, h) {
  const paths = kids(kid(geometry, "pathLst"), "path").map((path) => {
    const sx = int(path, "w") ? w / int(path, "w") : 1 / EMU_PER_POINT;
    const sy = int(path, "h") ? h / int(path, "h") : 1 / EMU_PER_POINT;
    let current = [0, 0];
    let d = "";
    for (const step of kids(path)) {
      const points = kids(step, "pt").map((point) => [Number(attr(point, "x")) * sx, Number(attr(point, "y")) * sy]);
      // Points computed from named guides are not supported: fall back to the bounding box.
      if (points.some((point) => point.some(Number.isNaN))) return presetPath(null, w, h);
      if (step.localName === "arcTo") {
        const [rx, ry] = [int(step, "wR") * sx, int(step, "hR") * sy];
        const start = (int(step, "stAng") / 60000 / 180) * Math.PI;
        const sweep = (int(step, "swAng") / 60000 / 180) * Math.PI;
        const center = [current[0] - rx * Math.cos(start), current[1] - ry * Math.sin(start)];
        // Two halves, because one SVG arc cannot describe a full circle.
        for (const angle of [start + sweep / 2, start + sweep]) {
          current = [center[0] + rx * Math.cos(angle), center[1] + ry * Math.sin(angle)];
          d += `A${num(rx)} ${num(ry)} 0 0 ${sweep > 0 ? 1 : 0} ${num(current[0])} ${num(current[1])}`;
        }
        continue;
      }
      const command = { moveTo: "M", lnTo: "L", cubicBezTo: "C", quadBezTo: "Q", close: "z" }[step.localName];
      if (!command) continue;
      d += command + points.map(([x, y]) => `${num(x)} ${num(y)}`).join(" ");
      if (points.length) current = points.at(-1);
    }
    return { d, open: attr(path, "fill") === "none", noStroke: attr(path, "stroke") === "0" };
  });
  return paths.length ? paths : [presetPath(null, w, h)];
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

// Where text goes in shapes that do not fill their box: [left, top, right, bottom] insets, as shares of its size.
const TEXT_AREAS = {
  ellipse: [0.146, 0.146, 0.146, 0.146], donut: [0.146, 0.146, 0.146, 0.146], flowChartConnector: [0.146, 0.146, 0.146, 0.146],
  diamond: [0.25, 0.25, 0.25, 0.25], flowChartDecision: [0.25, 0.25, 0.25, 0.25], triangle: [0.25, 0.5, 0.25, 0],
  rtTriangle: [0.083, 0.583, 0.417, 0.083], chevron: [0.25, 0, 0.25, 0], homePlate: [0, 0, 0.15, 0], hexagon: [0.12, 0.12, 0.12, 0.12],
  parallelogram: [0.15, 0.1, 0.15, 0.1], trapezoid: [0.15, 0.2, 0.15, 0], rightArrow: [0, 0.25, 0.15, 0.25], leftArrow: [0.15, 0.25, 0, 0.25],
  upArrow: [0.25, 0.15, 0.25, 0], downArrow: [0.25, 0, 0.25, 0.15], can: [0, 0.2, 0, 0],
};

function renderTextBox(node, chain, ph, box, preset, ctx) {
  const body = kid(node, "txBody");
  const bodies = chain.map((sp) => kid(sp, "txBody"));
  const bodyProps = bodies.map((item) => kid(item, "bodyPr"));
  const type = attr(ph, "type") || "obj";
  const styleName = type === "title" || type === "ctrTitle" ? "titleStyle" : ["dt", "ftr", "sldNum"].includes(type) ? "otherStyle" : "bodyStyle";
  const fontRef = kid(node, "style", "fontRef");
  const html = renderParagraphs(body, {
    own: [kid(body, "lstStyle")],
    inherited: [...bodies.slice(1).map((item) => kid(item, "lstStyle")), ph ? kid(ctx.master, "txStyles", styleName) : null, ctx.deck.defaultText],
    color: fontRef ? colorIn(fontRef, ctx) : null,
    fontScale: int(kid(bodyProps[0], "normAutofit"), "fontScale", 100000) / 100000,
    lineReduction: int(kid(bodyProps[0], "normAutofit"), "lnSpcReduction") / 100000,
  }, ctx);
  if (!html) return "";

  const prop = (name, fallback) => first(bodyProps, (item) => attr(item, name)) ?? fallback;
  const area = TEXT_AREAS[preset] || [0, 0, 0, 0];
  const inset = (name, fallback, share) => unit((Number(prop(name, fallback)) || 0) + share, ctx);
  const justify = { ctr: "center", b: "flex-end" }[prop("anchor", "t")] || "flex-start";
  let style = `padding:${inset("tIns", 45720, area[1] * box.h)} ${inset("rIns", 91440, area[2] * box.w)} ${inset("bIns", 45720, area[3] * box.h)} ${inset("lIns", 91440, area[0] * box.w)};justify-content:${justify};`;
  const vertical = prop("vert", "horz");
  const transforms = [];
  if (vertical !== "horz") {
    // Lay the text out in a box with swapped sides, then turn it.
    style += `inset:auto;width:${unit(box.h, ctx)};height:${unit(box.w, ctx)};left:${unit((box.w - box.h) / 2, ctx)};top:${unit((box.h - box.w) / 2, ctx)};`;
    transforms.push(`rotate(${vertical === "vert270" ? -90 : 90}deg)`);
  }
  if (ctx.mirrored) transforms.push("scaleX(-1)");
  if (transforms.length) style += `transform:${transforms.join(" ")};`;
  let innerStyle = "";
  if (prop("wrap", "square") === "none") {
    const align = first(kids(body, "p"), (p) => attr(kid(p, "pPr"), "algn"));
    innerStyle = ` style="width:max-content;align-self:${{ ctr: "center", r: "flex-end" }[align] || "flex-start"}"`;
  }
  return `<div class="tx" style="${style}"><div${innerStyle}>${html}</div></div>`;
}

/**
 * Paragraphs of a text body; "" when there is no text at all.
 * text: { own, inherited } list styles, nearest first; color/bold apply between the two.
 */
function renderParagraphs(body, text, ctx) {
  const paragraphs = kids(body, "p");
  if (!paragraphs.some((p) => kids(p).some((item) => item.localName === "fld" || item.localName === "r"))) return "";
  const counters = [];
  return paragraphs.map((p, index) => renderParagraph(p, index, text, counters, ctx)).join("");
}

function renderParagraph(p, index, text, counters, ctx) {
  const own = kid(p, "pPr");
  const level = Math.min(8, Math.max(0, int(own, "lvl")));
  const levelOf = (list) => list.map((item) => kid(item, `lvl${level + 1}pPr`) || kid(item, "defPPr"));
  const near = levelOf(text.own);
  const far = levelOf(text.inherited);
  const props = [own, ...near, ...far];
  const run = (rPr) => runStyle([rPr, ...near.map((item) => kid(item, "defRPr"))], far.map((item) => kid(item, "defRPr")), text, ctx);

  const pieces = [];
  let size = null;
  for (const item of kids(p)) {
    if (item.localName === "br") { pieces.push("<br>"); continue; }
    if (item.localName !== "r" && item.localName !== "fld") continue;
    const style = run(kid(item, "rPr"));
    size ??= style.size;
    pieces.push(renderRun(item, style, ctx));
  }
  const empty = size === null;
  size ??= run(kid(p, "endParaRPr")).size;

  const spacing = (name) => {
    const node = first(props, (item) => kid(item, name));
    if (kid(node, "spcPts")) return { points: int(kid(node, "spcPts"), "val") / 100 };
    return kid(node, "spcPct") ? { ratio: int(kid(node, "spcPct"), "val") / 100000 } : {};
  };
  const line = spacing("lnSpc");
  const gap = (name) => { const { points, ratio } = spacing(name); return points ?? (ratio || 0) * size * 1.2; };
  const marginLeft = Number(first(props, (item) => attr(item, "marL")) ?? 0);
  const indent = Number(first(props, (item) => attr(item, "indent")) ?? 0);
  const align = { ctr: "center", r: "right", just: "justify", dist: "justify" }[first(props, (item) => attr(item, "algn"))];

  let style = `font-size:${pointUnit(size, ctx)};`;
  style += `line-height:${line.points !== undefined ? pointUnit(line.points, ctx) : num(1.2 * Math.max(0.5, (line.ratio ?? 1) - text.lineReduction))};`;
  if (index > 0 && gap("spcBef")) style += `margin-top:${pointUnit(gap("spcBef"), ctx)};`;
  if (gap("spcAft")) style += `margin-bottom:${pointUnit(gap("spcAft"), ctx)};`;
  if (marginLeft) style += `margin-left:${unit(marginLeft, ctx)};`;
  if (indent) style += `text-indent:${unit(indent, ctx)};`;
  if (align) style += `text-align:${align};`;
  if (isOn(first(props, (item) => attr(item, "rtl")))) style += "direction:rtl;";

  const bullet = empty ? "" : renderBullet(props, level, indent, size, counters, run(kid(kids(p).find((item) => item.localName === "r"), "rPr")), ctx);
  return `<p style="${style}">${bullet}${pieces.join("") || "<br>"}</p>`;
}

/** Resolved character formatting: own properties, then the shape's/table's style, then inherited ones. */
function runStyle(own, inherited, text, ctx) {
  const all = [...own, ...inherited];
  const value = (name) => first(all, (item) => attr(item, name));
  const colorFrom = (list) => first(list, (item) => {
    const fill = fillIn(item, ctx);
    return fill?.type === "solid" ? fill.color : fill?.type === "gradient" ? fill.stops[0].color : null;
  });
  let font = first(all, (item) => attr(kid(item, "latin"), "typeface")) || "+mn-lt";
  if (font.startsWith("+")) font = font.startsWith("+mj") ? ctx.theme.major : ctx.theme.minor;
  const baseline = Number(value("baseline") || 0);
  const bold = first(own, (item) => attr(item, "b")) ?? (text.bold ? "1" : first(inherited, (item) => attr(item, "b")));
  let css = `color:${cssColor(colorFrom(own) || text.color || colorFrom(inherited) || { rgb: hexToRgb(ctx.theme.colors[ctx.colorMap.tx1]), alpha: 1 })};${fontCss(font)}`;
  if (isOn(bold)) css += "font-weight:700;";
  if (isOn(value("i"))) css += "font-style:italic;";
  const decoration = [value("u") && value("u") !== "none" ? "underline" : "", value("strike") && value("strike") !== "noStrike" ? "line-through" : ""].filter(Boolean).join(" ");
  if (decoration) css += `text-decoration:${decoration};`;
  if (value("cap") === "all") css += "text-transform:uppercase;";
  if (value("cap") === "small") css += "font-variant:small-caps;";
  if (Number(value("spc"))) css += `letter-spacing:${pointUnit(Number(value("spc")) / 100, ctx)};`;
  if (baseline) css += `vertical-align:${baseline > 0 ? "super" : "sub"};line-height:0;`;
  const highlight = colorIn(kid(own[0], "highlight"), ctx);
  if (highlight) css += `background-color:${cssColor(highlight)};`;
  const size = (Number(value("sz")) || 1800) / 100 * text.fontScale;
  return { size, css, scale: baseline ? 0.65 : 1 };
}

function fontCss(name) {
  const safe = name.replace(/[^\p{L}\p{N} _-]/gu, "").trim();
  const generic = /mono|courier|consol/i.test(safe) ? "monospace" : /times|georgia|garamond|cambria|(?<!sans )serif/i.test(safe) ? "serif" : "Arial,sans-serif";
  return `font-family:${safe ? `'${safe}',` : ""}${generic};`;
}

function renderRun(item, style, ctx) {
  const text = escapeHtml(kid(item, "t")?.textContent || "").replace(/\u000b/g, "<br>");
  const css = `font-size:${pointUnit(style.size * style.scale, ctx)};${style.css}`;
  const link = ctx.deck.rels(ctx.part).get(relId(kid(item, "rPr", "hlinkClick"), "id"));
  if (link?.external && /^(https?:|mailto:)/i.test(link.target)) {
    const color = `color:${cssColor({ rgb: hexToRgb(ctx.theme.colors[ctx.colorMap.hlink || "hlink"]), alpha: 1 })};text-decoration:underline;`;
    return `<a href="${escapeHtml(link.target)}" target="_blank" rel="noopener noreferrer" style="${css}${color}">${text}</a>`;
  }
  return `<span style="${css}">${text}</span>`;
}

// Bullets are often characters of a symbol font, which means something else in a normal font.
const SYMBOL_BULLETS = { "§": "▪", "ü": "✓", "Ø": "➢", "v": "❖", "q": "❑", "o": "○", "à": "→", "è": "→", "l": "●", "n": "■", "u": "◆", "·": "•" };

function renderBullet(props, level, indent, size, counters, style, ctx) {
  const kind = first(props, (item) => kids(item).find((child) => ["buNone", "buChar", "buAutoNum", "buBlip"].includes(child.localName)));
  counters.length = Math.min(counters.length, level + 1); // deeper lists start over
  if (kind?.localName !== "buAutoNum") counters[level] = undefined;
  if (!kind || kind.localName === "buNone") return "";
  let label = "•";
  let font = "";
  if (kind.localName === "buAutoNum") {
    counters[level] = counters[level] === undefined ? int(kind, "startAt", 1) : counters[level] + 1;
    label = autoNumber(attr(kind, "type") || "arabicPeriod", counters[level]);
  } else if (kind.localName === "buChar") {
    label = attr(kind, "char") || "•";
    font = first(props, (item) => attr(kid(item, "buFont"), "typeface")) || "";
    if (/wingdings|webdings|symbol/i.test(font) || /[\ue000-\uf8ff]/.test(label)) {
      const plain = label.replace(/[\uf000-\uf0ff]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xf000));
      label = SYMBOL_BULLETS[plain] || (/[\u2000-\u2bff]/.test(plain) ? plain : "•");
      font = "";
    }
  }
  const color = first(props, (item) => colorIn(kid(item, "buClr"), ctx));
  const percent = first(props, (item) => attr(kid(item, "buSzPct"), "val"));
  const css = `font-size:${pointUnit(size * (percent ? (Number.parseInt(percent, 10) || 100000) / 100000 : 1), ctx)};${style.css}${font && !font.startsWith("+") ? fontCss(font) : ""}${color ? `color:${cssColor(color)};` : ""}`;
  const width = indent < 0 ? `min-width:${unit(-indent, ctx)};` : "margin-right:.4em;";
  return `<span class="bu" style="${css}${width}">${escapeHtml(label)}</span>`;
}

function autoNumber(type, value) {
  let label = String(value);
  if (type.startsWith("alpha")) {
    label = "";
    for (let rest = value; rest > 0; rest = Math.floor((rest - 1) / 26)) label = String.fromCharCode(97 + ((rest - 1) % 26)) + label;
  } else if (type.startsWith("roman")) {
    label = "";
    let rest = Math.min(value, 3999);
    for (const [amount, letters] of [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]]) {
      while (rest >= amount) { label += letters; rest -= amount; }
    }
  }
  if (/Uc/.test(type)) label = label.toUpperCase();
  if (type.endsWith("ParenBoth")) return `(${label})`;
  if (type.endsWith("ParenR")) return `${label})`;
  return type.endsWith("Period") ? `${label}.` : label;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

// "Medium Style 2 - Accent 1", PowerPoint's default. Other tools use its id without defining it in the file.
const DEFAULT_TABLE_STYLE_ID = "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}";
const DEFAULT_TABLE_STYLE = (() => {
  const fill = (color) => `<fill><solidFill>${color}</solidFill></fill>`;
  const border = ["left", "right", "top", "bottom", "insideH", "insideV"].map((side) => `<${side}><ln w="12700"><solidFill><schemeClr val="lt1"/></solidFill></ln></${side}>`).join("");
  const header = `<tcTxStyle b="on"><schemeClr val="lt1"/></tcTxStyle><tcStyle>${fill('<schemeClr val="accent1"/>')}</tcStyle>`;
  return parseXml(`<tblStyle><wholeTbl><tcTxStyle><schemeClr val="dk1"/></tcTxStyle><tcStyle><tcBdr>${border}</tcBdr>${fill('<schemeClr val="accent1"><tint val="20000"/></schemeClr>')}</tcStyle></wholeTbl><band1H><tcStyle>${fill('<schemeClr val="accent1"><tint val="40000"/></schemeClr>')}</tcStyle></band1H><firstCol>${header}</firstCol><lastCol>${header}</lastCol><lastRow>${header}</lastRow><firstRow>${header}</firstRow></tblStyle>`);
})();

function renderTable(table, box, ctx) {
  const props = kid(table, "tblPr");
  const styleId = kid(props, "tableStyleId")?.textContent.trim();
  const style = kids(ctx.deck.tableStyles, "tblStyle").find((item) => attr(item, "styleId") === styleId)
    || (styleId === DEFAULT_TABLE_STYLE_ID ? DEFAULT_TABLE_STYLE : null);
  const flag = (name) => isOn(attr(props, name));
  const columns = kids(kid(table, "tblGrid"), "gridCol").map((column) => int(column, "w"));
  const total = columns.reduce((sum, width) => sum + width, 0) || 1;
  const scale = box.w / total;
  const rows = kids(table, "tr");

  const body = rows.map((row, rowIndex) => {
    const cells = kids(row, "tc").map((cell, columnIndex) => {
      if (isOn(attr(cell, "hMerge")) || isOn(attr(cell, "vMerge"))) return "";
      const band = (rowIndex - (flag("firstRow") ? 1 : 0)) % 2 === 0 ? "band1H" : "band2H";
      const parts = [
        flag("firstRow") && rowIndex === 0 && "firstRow",
        flag("lastRow") && rowIndex === rows.length - 1 && "lastRow",
        flag("firstCol") && columnIndex === 0 && "firstCol",
        flag("lastCol") && columnIndex === columns.length - 1 && "lastCol",
        flag("bandRow") && band,
        "wholeTbl",
      ].filter(Boolean).map((name) => kid(style, name));

      const tcPr = kid(cell, "tcPr");
      const fill = fillIn(tcPr, ctx) || first(parts, (part) => fillIn(kid(part, "tcStyle", "fill"), ctx));
      const span = Math.max(1, int(cell, "gridSpan", 1));
      const rowSpan = Math.max(1, int(cell, "rowSpan", 1));
      let css = cssBackground(fill);
      for (const [side, own, outer, inner, atEdge] of [
        ["left", "lnL", "left", "insideV", columnIndex === 0],
        ["right", "lnR", "right", "insideV", columnIndex + span >= columns.length],
        ["top", "lnT", "top", "insideH", rowIndex === 0],
        ["bottom", "lnB", "bottom", "insideH", rowIndex + rowSpan >= rows.length],
      ]) {
        const line = kid(tcPr, own) || first(parts, (part) => kid(part, "tcStyle", "tcBdr", atEdge ? outer : inner, "ln"));
        const ink = line && fillIn(line, ctx);
        if (ink?.type === "solid") css += `border-${side}:${pointUnit(int(line, "w", 12700) / EMU_PER_POINT, ctx)} solid ${cssColor(ink.color)};`;
      }
      const margin = (name, fallback) => unit(int(tcPr, name, fallback), ctx);
      css += `padding:${margin("marT", 45720)} ${margin("marR", 91440)} ${margin("marB", 45720)} ${margin("marL", 91440)};`;
      css += `vertical-align:${{ ctr: "middle", b: "bottom" }[attr(tcPr, "anchor")] || "top"};`;
      const text = renderParagraphs(kid(cell, "txBody"), {
        own: [kid(cell, "txBody", "lstStyle")],
        inherited: [ctx.deck.defaultText],
        color: first(parts, (part) => colorIn(kid(part, "tcTxStyle"), ctx)),
        bold: isOn(first(parts, (part) => attr(kid(part, "tcTxStyle"), "b"))),
        fontScale: 1,
        lineReduction: 0,
      }, ctx);
      return `<td${span > 1 ? ` colspan="${span}"` : ""}${rowSpan > 1 ? ` rowspan="${rowSpan}"` : ""} style="${css}">${text}</td>`;
    }).join("");
    return `<tr style="height:${unit(int(row, "h") * scale, ctx)}">${cells}</tr>`;
  }).join("");
  return `<table style="width:${unit(box.w, ctx)}"><colgroup>${columns.map((width) => `<col style="width:${unit(width * scale, ctx)}">`).join("")}</colgroup><tbody>${body}</tbody></table>`;
}
