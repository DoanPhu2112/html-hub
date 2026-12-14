// Converts a normalized Figma document into a Penpot 2.19.5 v3 `.penpot` archive (ZIP entries)
// plus a structured ConversionReport covering Level 2 fidelity:
// - Pages, Sections, Frames, Groups, Masks, Rects, Circles, Ellipses (with arcData), Paths/Vectors, Booleans
// - Auto Layout (Flex + Wrap + Padding + Gap + Alignment + Sizing) & Constraints
// - Rich Text (paragraphs + styled runs) & missing-font detection
// - Fills (solid, linear/radial gradient, embedded images), Strokes, Drop/Inner Shadows, Layer Blur
// - Native Components (components/v2), Component Sets (variants/v1), linked Instances + external detach fallback
// - Variables -> W3C DTCG Design Tokens (tokens.json), Paint/Text Styles -> Library colors/typographies
// - Prototype Interactions
import crypto from "node:crypto";
import { decodeCommandsBlob, decodeVectorNetworkBlob, ellipseArcToCommands, vectorNetworkToCommands } from "./blobs.js";
import {
  IDENTITY_AFFINE,
  computePenpotGeometry,
  figmaGradientEndpoints,
  figmaTransformToAffine,
  finite,
  multiplyAffine,
  roundNum,
  transformPathCommands,
} from "./penpot-math.js";
import { guidKey, hashBytesToHex } from "./normalize.js";
import { sanitizeSvg } from "../mcp/assets.js";

export const ROOT_FRAME_ID = "00000000-0000-0000-0000-000000000000";

const PENPOT_2195_FEATURES = [
  "fdata/path-data",
  "design-tokens/v1",
  "variants/v1",
  "layout/grid",
  "components/v2",
  "fdata/shape-data-type",
];

// Matches Penpot 2.19.5's canonical export migration list so import-binfile accepts v3 cleanly.
const PENPOT_2195_MIGRATIONS = [
  "legacy-2", "legacy-3", "legacy-5", "legacy-6", "legacy-7", "legacy-8", "legacy-9", "legacy-10",
  "legacy-11", "legacy-12", "legacy-13", "legacy-14", "legacy-16", "legacy-17", "legacy-18", "legacy-19",
  "legacy-25", "legacy-26", "legacy-27", "legacy-28", "legacy-29", "legacy-31", "legacy-32", "legacy-33",
  "legacy-34", "legacy-37", "legacy-38", "legacy-39", "legacy-40", "legacy-41", "legacy-42", "legacy-43",
  "legacy-44", "legacy-45", "legacy-46", "legacy-47", "legacy-48", "legacy-49", "legacy-50", "legacy-51",
  "legacy-52", "legacy-53", "legacy-54", "legacy-55", "legacy-56", "legacy-57", "legacy-59", "legacy-62",
  "legacy-65", "legacy-66", "legacy-67",
  "0001-remove-tokens-from-groups",
  "0002-normalize-bool-content-v2",
  "0002-clean-shape-interactions",
  "0003-fix-root-shape",
  "0003-convert-path-content-v2",
  "0005-deprecate-image-type",
  "0006-fix-old-texts-fills",
  "0008-fix-library-colors-v4",
  "0009-clean-library-colors",
  "0009-add-partial-text-touched-flags",
  "0010-fix-swap-slots-pointing-non-existent-shapes",
  "0011-fix-invalid-text-touched-flags",
  "0012-fix-position-data",
  "0013-fix-component-path",
  "0013-clear-invalid-strokes-and-fills",
  "0014-fix-tokens-lib-duplicate-ids",
  "0014-clear-components-nil-objects",
  "0015-fix-text-attrs-blank-strings",
  "0015-clean-shadow-color",
  "0016-copy-fills-from-position-data-to-text-node",
  "0017-fix-layout-flex-dir",
  "0018-remove-unneeded-objects-from-components",
  "0019-fix-missing-swap-slots",
  "0020-sync-component-id-with-near-main",
  "0021-fix-shape-svg-attrs",
  "0022-normalize-component-root-and-resync",
  "0023-repair-token-themes-with-inexistent-sets",
  "0024b-fix-stroke-cap-placement",
  "0025-repair-empty-text-content",
  "0026-fix-svg-raw-shapes-uuids",
  "0027-separate-tokens-status",
  "0028-normalize-constrained-values",
  "0029-move-background-blur-out-of-blur",
  "0030-remove-stroke-per-side-attr",
  "0031-migrate-stroke-width-token-attr",
  "0032-fix-children-not-in-parent",
  "0033-normalize-main-instance-names",
  "0034-fix-path-content-offset",
  "0035-fix-dangling-children",
  "0036-clear-nil-keys-in-objects",
];

// Common Google Fonts & built-in Penpot font families (lowercase -> Penpot fontId).
const KNOWN_GOOGLE_FONTS = new Set([
  "inter", "be vietnam pro", "roboto", "open sans", "lato", "montserrat", "poppins", "nunito",
  "nunito sans", "plus jakarta sans", "dm sans", "manrope", "work sans", "source sans 3",
  "source sans pro", "noto sans", "ibm plex sans", "ibm plex mono", "jetbrains mono", "fira code",
  "fira sans", "ubuntu", "rubik", "raleway", "merriweather", "playfair display", "oswald",
  "quicksand", "mulish", "barlow", "karla", "outfit", "space grotesk", "public sans", "lexend",
  "figtree", "geist", "sora", "urbanist", "archivo", "bitter", "cabin", "cairo", "comfortaa",
  "crimson pro", "exo 2", "heebo", "hind", "inconsolata", "josefin sans", "kanit", "libre baskerville",
  "lora", "maven pro", "mukta", "overpass", "oxygen", "pt sans", "pt serif", "red hat display",
  "roboto condensed", "roboto mono", "roboto slab", "signika", "titillium web", "varela round",
]);

function uuid() {
  return crypto.randomUUID();
}

function clamp01(v, fallback = 1) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

export function rgbaToHex(c) {
  if (!c) return "#000000";
  const r = Math.round(clamp01(c.r, 0) * 255);
  const g = Math.round(clamp01(c.g, 0) * 255);
  const b = Math.round(clamp01(c.b, 0) * 255);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

function resolveFontInfo(fontName, missingFonts) {
  const family = String(fontName?.family || "Inter").trim() || "Inter";
  const styleStr = String(fontName?.style || "Regular").trim();
  const lowerFamily = family.toLowerCase();
  const isItalic = /italic|oblique/i.test(styleStr);

  let weight = "400";
  if (/thin|hairline/i.test(styleStr)) weight = "100";
  else if (/extra\s*light|ultra\s*light/i.test(styleStr)) weight = "200";
  else if (/light/i.test(styleStr)) weight = "300";
  else if (/medium/i.test(styleStr)) weight = "500";
  else if (/semi\s*bold|demi\s*bold/i.test(styleStr)) weight = "600";
  else if (/extra\s*bold|ultra\s*bold/i.test(styleStr)) weight = "800";
  else if (/black|heavy/i.test(styleStr)) weight = "900";
  else if (/bold/i.test(styleStr)) weight = "700";

  let fontId;
  let penpotFamily = family;
  if (lowerFamily === "source sans pro" || lowerFamily === "sourcesanspro") {
    fontId = "sourcesanspro";
    penpotFamily = "sourcesanspro";
  } else if (KNOWN_GOOGLE_FONTS.has(lowerFamily)) {
    fontId = `gfont-${lowerFamily.replace(/\s+/g, "-")}`;
  } else {
    missingFonts.add(family);
    fontId = "gfont-inter";
    penpotFamily = "Inter";
  }

  const fontStyle = isItalic ? "italic" : "normal";
  let fontVariantId = weight === "400" ? (isItalic ? "italic" : "regular") : (isItalic ? `${weight}italic` : weight);
  if (fontId === "sourcesanspro") {
    fontVariantId = weight === "400" ? (isItalic ? "italic" : "regular") : (isItalic ? `${weight}italic` : weight);
  }

  return { fontId, fontFamily: penpotFamily, fontWeight: weight, fontStyle, fontVariantId };
}

function inspectImageBytes(bytes) {
  if (!bytes || bytes.length < 4) return null;
  // PNG
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes.length >= 24) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { mime: "image/png", ext: "png", width: v.getUint32(16, false), height: v.getUint32(20, false) };
  }
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let w = 100, h = 100;
    let off = 2;
    while (off + 4 < bytes.length) {
      if (bytes[off] !== 0xff) break;
      const marker = bytes[off + 1];
      const len = (bytes[off + 2] << 8) | bytes[off + 3];
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb)) {
        if (off + 9 <= bytes.length) {
          h = (bytes[off + 5] << 8) | bytes[off + 6];
          w = (bytes[off + 7] << 8) | bytes[off + 8];
        }
        break;
      }
      if (len < 2) break;
      off += 2 + len;
    }
    return { mime: "image/jpeg", ext: "jpg", width: Math.max(1, w), height: Math.max(1, h) };
  }
  // GIF
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes.length >= 10) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { mime: "image/gif", ext: "gif", width: Math.max(1, v.getUint16(6, true)), height: Math.max(1, v.getUint16(8, true)) };
  }
  // WebP
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes.length >= 30) {
    const fourcc = new TextDecoder().decode(bytes.subarray(8, 12));
    if (fourcc === "WEBP") {
      return { mime: "image/webp", ext: "webp", width: 256, height: 256 };
    }
  }
  // SVG
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, Math.min(512, bytes.length))).trimStart();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
    const rawSvg = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const sanitized = sanitizeSvg(rawSvg);
    if (!sanitized || sanitized.error) return null;
    return {
      mime: sanitized.info?.mime || "image/svg+xml",
      ext: "svg",
      width: Math.max(1, Math.round(Number(sanitized.info?.width) || 100)),
      height: Math.max(1, Math.round(Number(sanitized.info?.height) || 100)),
      sanitizedBytes: sanitized.bytes || new TextEncoder().encode(sanitized.svg),
    };
  }
  return null;
}

function mapBlendMode(mode) {
  const table = {
    PASS_THROUGH: "normal",
    NORMAL: "normal",
    DARKEN: "darken",
    MULTIPLY: "multiply",
    COLOR_BURN: "color-burn",
    LIGHTEN: "lighten",
    SCREEN: "screen",
    COLOR_DODGE: "color-dodge",
    OVERLAY: "overlay",
    SOFT_LIGHT: "soft-light",
    HARD_LIGHT: "hard-light",
    DIFFERENCE: "difference",
    EXCLUSION: "exclusion",
    HUE: "hue",
    SATURATION: "saturation",
    COLOR: "color",
    LUMINOSITY: "luminosity",
  };
  return table[mode] || "normal";
}

function mapConstraintH(c) {
  const table = { MIN: "left", MAX: "right", STRETCH: "leftright", CENTER: "center", SCALE: "scale" };
  return table[c] || "left";
}

function mapConstraintV(c) {
  const table = { MIN: "top", MAX: "bottom", STRETCH: "topbottom", CENTER: "center", SCALE: "scale" };
  return table[c] || "top";
}

function mapFlexAlign(v) {
  const table = {
    MIN: "start",
    CENTER: "center",
    MAX: "end",
    SPACE_BETWEEN: "space-between",
    SPACE_EVENLY: "space-evenly",
    BASELINE: "start",
    STRETCH: "stretch",
  };
  return table[v] || "start";
}

function mapTextAlign(v) {
  const table = { LEFT: "left", CENTER: "center", RIGHT: "right", JUSTIFIED: "justify" };
  return table[v] || "left";
}

function mapVerticalAlign(v) {
  const table = { TOP: "top", CENTER: "center", BOTTOM: "bottom" };
  return table[v] || "top";
}

function mapTextCase(v) {
  const table = { UPPER: "uppercase", LOWER: "lowercase", TITLE: "capitalize", ORIGINAL: "none" };
  return table[v] || "none";
}

function mapTextDecoration(v) {
  const table = { UNDERLINE: "underline", STRIKETHROUGH: "line-through", NONE: "none" };
  return table[v] || "none";
}

function mapGrowType(v) {
  if (v === "WIDTH_AND_HEIGHT") return "auto-width";
  if (v === "HEIGHT") return "auto-height";
  return "fixed";
}

function computeLineHeight(lh, fontSize) {
  if (!lh || typeof lh !== "object") return "1.2";
  const val = finite(lh.value, 0);
  if (lh.units === "PERCENT" || lh.units === "RAW") {
    const ratio = lh.units === "PERCENT" ? val / 100 : val;
    if (ratio > 0.1 && ratio < 10) return String(roundNum(ratio, 3));
  } else if (lh.units === "PIXELS" && val > 0 && fontSize > 0) {
    return String(roundNum(val / fontSize, 3));
  }
  return "1.2";
}

function computeLetterSpacing(ls, fontSize) {
  if (!ls || typeof ls !== "object") return "0";
  const val = finite(ls.value, 0);
  if (val === 0) return "0";
  if (ls.units === "PERCENT") return String(roundNum((val / 100) * fontSize, 3));
  return String(roundNum(val, 3));
}

function mapBoolType(op) {
  const table = { UNION: "union", SUBTRACT: "difference", INTERSECT: "intersection", XOR: "exclusion", EXCLUDE: "exclusion" };
  return table[op] || "union";
}

function sanitizeTokenKey(raw) {
  return String(raw || "token")
    .trim()
    .replace(/[^A-Za-z0-9_./-]/g, "-")
    .replace(/\/+/g, ".")
    .replace(/^\.+|\.+$/g, "") || "token";
}

function inferDtcgTokenType(variable) {
  if (variable.resolvedType === "COLOR") return "color";
  if (variable.resolvedType === "STRING") {
    if (variable.scopes.includes("FONT_FAMILY") || /font/i.test(variable.name)) return "fontFamilies";
    return "other";
  }
  if (variable.resolvedType === "FLOAT") {
    const s = new Set(variable.scopes || []);
    const n = variable.name.toLowerCase();
    if (s.has("CORNER_RADIUS") || n.includes("radius")) return "borderRadius";
    if (s.has("GAP") || n.includes("space") || n.includes("spacing") || n.includes("gap") || n.includes("padding")) return "spacing";
    if (s.has("FONT_SIZE") || n.includes("font-size") || n.includes("fontsize")) return "fontSizes";
    if (s.has("LINE_HEIGHT") || n.includes("line-height")) return "lineHeights";
    if (s.has("LETTER_SPACING") || n.includes("letter-spacing")) return "letterSpacing";
    if (s.has("OPACITY") || n.includes("opacity")) return "opacity";
    if (s.has("STROKE_FLOAT") || n.includes("border") || n.includes("stroke")) return "borderWidth";
    if (s.has("WIDTH_HEIGHT") || n.includes("size") || n.includes("width") || n.includes("height")) return "sizing";
    return "dimension";
  }
  return null;
}

function insertNestedToken(target, dottedPath, leaf) {
  const parts = dottedPath.split(".").filter(Boolean);
  if (!parts.length) return;
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (!cur[key] || typeof cur[key] !== "object" || "$value" in cur[key]) {
      cur[key] = {};
    }
    cur = cur[key];
  }
  cur[parts[parts.length - 1]] = leaf;
}

/**
 * Converts a normalized Figma document into Penpot 2.19.5 v3 ZIP entries + ConversionReport.
 */
export function buildPenpotArchive(normalizedDoc, { figmaSchemaVersion = 0, startedAt = performance.now() } = {}) {
  const fileId = uuid();
  const nowIso = new Date().toISOString();
  const entries = [];
  const missingFonts = new Set();
  const warningMap = new Map();

  function warn(code, message, nodeName = null) {
    let entry = warningMap.get(code);
    if (!entry) {
      entry = { code, count: 0, message, sampleNodes: [] };
      warningMap.set(code, entry);
    }
    entry.count++;
    if (nodeName && entry.sampleNodes.length < 5 && !entry.sampleNodes.includes(nodeName)) {
      entry.sampleNodes.push(nodeName);
    }
  }

  const stats = {
    pages: 0,
    frames: 0,
    shapes: 0,
    vectors: 0,
    booleans: 0,
    texts: 0,
    images: 0,
    components: 0,
    variants: 0,
    instances: 0,
    tokens: 0,
    tokenSets: 0,
    interactions: 0,
    colors: 0,
    typographies: 0,
    prunedHiddenNodes: normalizedDoc.stats?.prunedHiddenInstanceNodes || 0,
    unnestedSections: 0,
  };

  // --- 1. Embedded media registry (deduplicated by image hash) ---
  const mediaByHash = new Map();
  function registerImage(hashHex, fallbackName = "Image") {
    if (!hashHex) return null;
    if (mediaByHash.has(hashHex)) return mediaByHash.get(hashHex);
    const imgEntry = normalizedDoc.images.get(hashHex);
    if (!imgEntry) {
      warn("MISSING_IMAGE_ASSET", "Some image fills reference hashes absent from the .fig images/ folder", fallbackName);
      return null;
    }
    const info = inspectImageBytes(imgEntry.bytes);
    if (!info) {
      warn("UNSUPPORTED_IMAGE_FORMAT", "Unsupported or corrupt embedded image skipped", fallbackName);
      return null;
    }
    const mediaRecordId = uuid();
    const storageObjId = uuid();
    const payload = info.sanitizedBytes || imgEntry.bytes;
    const sha = crypto.createHash("sha256").update(payload).digest("hex");

    entries.push({
      name: `objects/${storageObjId}.json`,
      data: JSON.stringify({
        id: storageObjId,
        bucket: "file-media-object",
        contentType: info.mime,
        size: payload.length,
        hash: `sha256:${sha}`,
      }, null, 2),
    });
    entries.push({
      name: `objects/${storageObjId}.${info.ext}`,
      data: payload,
      compress: info.ext === "svg",
    });
    entries.push({
      name: `files/${fileId}/media/${mediaRecordId}.json`,
      data: JSON.stringify({
        id: mediaRecordId,
        name: fallbackName,
        width: info.width,
        height: info.height,
        mtype: info.mime,
        mediaId: storageObjId,
        isLocal: false,
        createdAt: nowIso,
      }, null, 2),
    });

    const record = {
      id: mediaRecordId,
      name: fallbackName,
      width: info.width,
      height: info.height,
      mtype: info.mime,
    };
    mediaByHash.set(hashHex, record);
    stats.images++;
    return record;
  }

  // --- 2. Paint / Stroke / Effects mappers ---
  function mapPaints(paints, nodeName) {
    if (!Array.isArray(paints) || !paints.length) return [];
    const fills = [];
    for (const p of paints) {
      if (!p || p.visible === false) continue;
      const opacity = clamp01(p.opacity ?? 1, 1);
      if (p.type === "SOLID") {
        const alpha = clamp01(p.color?.a ?? 1, 1);
        fills.push({
          fillColor: rgbaToHex(p.color),
          fillOpacity: roundNum(opacity * alpha, 4),
        });
      } else if (
        p.type === "GRADIENT_LINEAR"
        || p.type === "GRADIENT_RADIAL"
        || p.type === "GRADIENT_ANGULAR"
        || p.type === "GRADIENT_DIAMOND"
      ) {
        if (p.type === "GRADIENT_ANGULAR" || p.type === "GRADIENT_DIAMOND") {
          warn("GRADIENT_FALLBACK", `${p.type} is not natively supported in Penpot; approximated as linear/radial gradient`, nodeName);
        }
        const geom = figmaGradientEndpoints(p);
        const stops = (p.stops || []).map((s) => ({
          color: rgbaToHex(s.color),
          opacity: roundNum(clamp01(s.color?.a ?? 1, 1), 4),
          offset: roundNum(clamp01(s.position, 0), 4),
        }));
        if (stops.length >= 2) {
          fills.push({
            fillOpacity: roundNum(opacity, 4),
            fillColorGradient: {
              type: geom.type,
              startX: geom.startX,
              startY: geom.startY,
              endX: geom.endX,
              endY: geom.endY,
              width: geom.width,
              stops,
            },
          });
        }
      } else if (p.type === "IMAGE") {
        const hashHex = hashBytesToHex(p.image?.hash) || hashBytesToHex(p.imageHash);
        const media = registerImage(hashHex, nodeName);
        if (media) {
          fills.push({
            fillOpacity: roundNum(opacity, 4),
            fillImage: {
              id: media.id,
              name: media.name,
              width: media.width,
              height: media.height,
              mtype: media.mtype,
              keepAspectRatio: p.imageScaleMode === "FIT",
            },
          });
        }
      }
    }
    // Penpot stacks fills bottom-to-top in reverse of Figma's top-to-bottom UI list
    return fills.reverse();
  }

  function mapStrokes(raw, nodeName) {
    const paints = raw.strokePaints;
    if (!Array.isArray(paints) || !paints.length) return [];
    const visiblePaints = paints.filter((p) => p && p.visible !== false);
    if (!visiblePaints.length) return [];

    const weight = finite(raw.strokeWeight, 1);
    const alignMap = { INSIDE: "inner", CENTER: "center", OUTSIDE: "outer" };
    const alignment = alignMap[raw.strokeAlign] || "center";
    const dash = Array.isArray(raw.dashPattern) && raw.dashPattern.some((n) => n > 0);
    const strokeStyle = dash ? "dashed" : "solid";

    const strokes = [];
    for (const p of visiblePaints) {
      const opacity = clamp01(p.opacity ?? 1, 1);
      if (p.type === "SOLID") {
        strokes.push({
          strokeColor: rgbaToHex(p.color),
          strokeOpacity: roundNum(opacity * clamp01(p.color?.a ?? 1, 1), 4),
          strokeWidth: roundNum(Math.max(0.1, weight), 2),
          strokeStyle,
          strokeAlignment: alignment,
        });
      } else if (p.type === "GRADIENT_LINEAR" || p.type === "GRADIENT_RADIAL") {
        const geom = figmaGradientEndpoints(p);
        const stops = (p.stops || []).map((s) => ({
          color: rgbaToHex(s.color),
          opacity: roundNum(clamp01(s.color?.a ?? 1, 1), 4),
          offset: roundNum(clamp01(s.position, 0), 4),
        }));
        if (stops.length >= 2) {
          strokes.push({
            strokeOpacity: roundNum(opacity, 4),
            strokeColorGradient: {
              type: geom.type,
              startX: geom.startX,
              startY: geom.startY,
              endX: geom.endX,
              endY: geom.endY,
              width: geom.width,
              stops,
            },
            strokeWidth: roundNum(Math.max(0.1, weight), 2),
            strokeStyle,
            strokeAlignment: alignment,
          });
        }
      } else {
        warn("STROKE_PAINT_SKIPPED", `Stroke paint type ${p.type} simplified`, nodeName);
      }
    }
    return strokes;
  }

  function mapEffects(raw, nodeName) {
    const effects = Array.isArray(raw.effects) ? raw.effects : [];
    const shadows = [];
    let blur = null;
    for (const ef of effects) {
      if (!ef || ef.visible === false) continue;
      if (ef.type === "DROP_SHADOW" || ef.type === "INNER_SHADOW") {
        shadows.push({
          id: uuid(),
          style: ef.type === "INNER_SHADOW" ? "inner-shadow" : "drop-shadow",
          color: {
            color: rgbaToHex(ef.color),
            opacity: roundNum(clamp01(ef.color?.a ?? 0.25, 0.25), 4),
          },
          offsetX: roundNum(finite(ef.offset?.x, 0), 2),
          offsetY: roundNum(finite(ef.offset?.y, 4), 2),
          blur: roundNum(Math.max(0, finite(ef.radius, 4)), 2),
          spread: roundNum(finite(ef.spread, 0), 2),
          hidden: false,
        });
      } else if (ef.type === "FOREGROUND_BLUR" || ef.type === "LAYER_BLUR") {
        blur = {
          id: uuid(),
          type: "layer-blur",
          value: roundNum(Math.max(0, finite(ef.radius, 4)), 2),
          hidden: false,
        };
      } else if (ef.type === "BACKGROUND_BLUR") {
        warn("BACKGROUND_BLUR_FALLBACK", "Background blur is not natively represented in Penpot v3; recorded in report", nodeName);
      }
    }
    return { shadows, blur };
  }

  // --- 3. Text content builder (supports per-character styleOverrideTable runs) ---
  function buildTextContent(raw, nodeName) {
    const textData = raw.textData || {};
    const characters = String(textData.characters ?? "");
    const baseFont = resolveFontInfo(raw.fontName, missingFonts);
    const baseFontSize = Math.max(1, finite(raw.fontSize, 14));
    const baseFills = mapPaints(raw.fillPaints, nodeName);
    const defaultFills = baseFills.length ? baseFills : [{ fillColor: "#000000", fillOpacity: 1 }];
    const baseAlign = mapTextAlign(raw.textAlignHorizontal);
    const baseLineHeight = computeLineHeight(raw.lineHeight, baseFontSize);
    const baseLetterSpacing = computeLetterSpacing(raw.letterSpacing, baseFontSize);
    const baseTransform = mapTextCase(raw.textCase);
    const baseDecoration = mapTextDecoration(raw.textDecoration);

    const styleTable = new Map();
    for (const ov of textData.styleOverrideTable || []) {
      if (ov && ov.styleID !== undefined) styleTable.set(ov.styleID, ov);
    }
    const charStyles = textData.characterStyleIDs || [];

    function spanPropsFor(styleId) {
      const ov = styleId ? styleTable.get(styleId) : null;
      const font = ov?.fontName ? resolveFontInfo(ov.fontName, missingFonts) : baseFont;
      const size = ov?.fontSize ? Math.max(1, finite(ov.fontSize, baseFontSize)) : baseFontSize;
      const fills = ov?.fillPaints ? mapPaints(ov.fillPaints, nodeName) : defaultFills;
      return {
        fontId: font.fontId,
        fontFamily: font.fontFamily,
        fontWeight: font.fontWeight,
        fontStyle: font.fontStyle,
        fontVariantId: font.fontVariantId,
        fontSize: String(roundNum(size, 2)),
        lineHeight: ov?.lineHeight ? computeLineHeight(ov.lineHeight, size) : baseLineHeight,
        letterSpacing: ov?.letterSpacing ? computeLetterSpacing(ov.letterSpacing, size) : baseLetterSpacing,
        textAlign: ov?.textAlignHorizontal ? mapTextAlign(ov.textAlignHorizontal) : baseAlign,
        textTransform: ov?.textCase ? mapTextCase(ov.textCase) : baseTransform,
        textDecoration: ov?.textDecoration ? mapTextDecoration(ov.textDecoration) : baseDecoration,
        textDirection: "ltr",
        fills: fills.length ? fills : defaultFills,
      };
    }

    const paragraphs = [];
    let pos = 0;
    const lines = characters.split(/\r?\n/);
    for (const line of lines) {
      const runs = [];
      if (!line.length) {
        runs.push({ ...spanPropsFor(0), text: "" });
      } else {
        let runStart = 0;
        let runStyle = charStyles[pos] ?? 0;
        for (let i = 1; i <= line.length; i++) {
          const nextStyle = i < line.length ? (charStyles[pos + i] ?? 0) : -1;
          if (i === line.length || nextStyle !== runStyle) {
            runs.push({ ...spanPropsFor(runStyle), text: line.slice(runStart, i) });
            runStart = i;
            runStyle = nextStyle;
          }
        }
      }
      pos += line.length + 1;
      const pBase = runs[0] || spanPropsFor(0);
      paragraphs.push({
        type: "paragraph",
        fontId: pBase.fontId,
        fontFamily: pBase.fontFamily,
        fontWeight: pBase.fontWeight,
        fontStyle: pBase.fontStyle,
        fontVariantId: pBase.fontVariantId,
        fontSize: pBase.fontSize,
        lineHeight: pBase.lineHeight,
        letterSpacing: pBase.letterSpacing,
        textAlign: pBase.textAlign,
        textTransform: pBase.textTransform,
        textDecoration: pBase.textDecoration,
        textDirection: "ltr",
        fills: pBase.fills,
        children: runs,
      });
    }

    return {
      type: "root",
      verticalAlign: mapVerticalAlign(raw.textAlignVertical),
      children: [
        {
          type: "paragraph-set",
          children: paragraphs.length ? paragraphs : [{
            type: "paragraph",
            ...spanPropsFor(0),
            children: [{ ...spanPropsFor(0), text: "" }],
          }],
        },
      ],
    };
  }

  // --- 4. Extract path commands from Figma geometry blobs ---
  function extractLocalPathCommands(raw) {
    const blobs = normalizedDoc.blobs || [];
    const fromGeo = [];
    for (const geo of raw.fillGeometry || []) {
      const idx = geo?.commandsBlob;
      if (idx !== undefined && blobs[idx]?.bytes) {
        const cmds = decodeCommandsBlob(blobs[idx].bytes);
        if (cmds.length) fromGeo.push(...cmds);
      }
    }
    if (fromGeo.length) return fromGeo;

    for (const geo of raw.strokeGeometry || []) {
      const idx = geo?.commandsBlob;
      if (idx !== undefined && blobs[idx]?.bytes) {
        const cmds = decodeCommandsBlob(blobs[idx].bytes);
        if (cmds.length) fromGeo.push(...cmds);
      }
    }
    if (fromGeo.length) return fromGeo;

    const netIdx = raw.vectorData?.vectorNetworkBlob;
    if (netIdx !== undefined && blobs[netIdx]?.bytes) {
      const net = decodeVectorNetworkBlob(blobs[netIdx].bytes);
      const cmds = vectorNetworkToCommands(net);
      if (cmds.length) return cmds;
    }
    return [];
  }

  // --- 5. Map Figma Auto Layout (Flex) properties onto a Penpot frame ---
  function applyAutoLayout(shape, raw) {
    if (!raw.stackMode || raw.stackMode === "NONE") return;
    shape.layout = "flex";
    shape.layoutFlexDir = raw.stackMode === "HORIZONTAL" ? "row" : "column";
    shape.layoutWrapType = raw.stackWrap === "WRAP" ? "wrap" : "nowrap";
    const gap = Math.max(0, roundNum(finite(raw.stackSpacing, 0), 2));
    const counterGap = raw.stackCounterSpacing !== undefined
      ? Math.max(0, roundNum(finite(raw.stackCounterSpacing, gap), 2))
      : gap;
    shape.layoutGapType = "multiple";
    shape.layoutGap = raw.stackMode === "HORIZONTAL"
      ? { rowGap: counterGap, columnGap: gap }
      : { rowGap: gap, columnGap: counterGap };

    const pTop = Math.max(0, roundNum(finite(raw.stackVerticalPadding, 0), 2));
    const pRight = Math.max(0, roundNum(finite(raw.stackPaddingRight ?? raw.stackHorizontalPadding, 0), 2));
    const pBottom = Math.max(0, roundNum(finite(raw.stackPaddingBottom ?? raw.stackVerticalPadding, 0), 2));
    const pLeft = Math.max(0, roundNum(finite(raw.stackHorizontalPadding, 0), 2));
    shape.layoutPaddingType = (pTop === pBottom && pLeft === pRight && pTop === pLeft) ? "simple" : "multiple";
    shape.layoutPadding = { p1: pTop, p2: pRight, p3: pBottom, p4: pLeft };

    shape.layoutJustifyContent = mapFlexAlign(raw.stackPrimaryAlignItems);
    shape.layoutAlignItems = mapFlexAlign(raw.stackCounterAlignItems);
    shape.layoutAlignContent = mapFlexAlign(raw.stackCounterAlignContent || "STRETCH");
  }

  function applyLayoutChildProps(shape, raw, parentFlexDir) {
    if (!parentFlexDir) return;
    if (raw.stackPositioning === "ABSOLUTE") {
      shape.layoutItemAbsolute = true;
    }

    // Own sizing (hug/auto vs fixed) depends on this node's own stackMode or textAutoResize
    let hSizing = "fix";
    let vSizing = "fix";
    if (raw.type === "TEXT") {
      if (raw.textAutoResize === "WIDTH_AND_HEIGHT") {
        hSizing = "auto";
        vSizing = "auto";
      } else if (raw.textAutoResize === "HEIGHT") {
        vSizing = "auto";
      }
    } else if (raw.stackMode === "HORIZONTAL") {
      if (raw.stackPrimarySizing === "RESIZE_TO_FIT") hSizing = "auto";
      if (raw.stackCounterSizing === "RESIZE_TO_FIT") vSizing = "auto";
    } else if (raw.stackMode === "VERTICAL") {
      if (raw.stackPrimarySizing === "RESIZE_TO_FIT") vSizing = "auto";
      if (raw.stackCounterSizing === "RESIZE_TO_FIT") hSizing = "auto";
    }

    // Parent-axis fill rules: PrimaryGrow stretches along parent's main axis; AlignSelf=STRETCH stretches along cross axis!
    const grow = finite(raw.stackChildPrimaryGrow, 0) > 0;
    const stretch = raw.stackChildAlignSelf === "STRETCH";
    if (parentFlexDir === "row") {
      if (grow) hSizing = "fill";
      if (stretch) vSizing = "fill";
    } else {
      if (grow) vSizing = "fill";
      if (stretch) hSizing = "fill";
    }

    shape.layoutItemHSizing = hSizing;
    shape.layoutItemVSizing = vSizing;
    if (Number.isFinite(raw.minWidth)) shape.layoutItemMinW = roundNum(raw.minWidth, 2);
    if (Number.isFinite(raw.maxWidth)) shape.layoutItemMaxW = roundNum(raw.maxWidth, 2);
    if (Number.isFinite(raw.minHeight)) shape.layoutItemMinH = roundNum(raw.minHeight, 2);
    if (Number.isFinite(raw.maxHeight)) shape.layoutItemMaxH = roundNum(raw.maxHeight, 2);
  }

  // --- 6. Build Pages & Shapes (with two-pass ID mapping for Prototype Interactions & Components) ---
  const figmaGuidToPenpotId = new Map();
  const pendingInteractions = []; // { shapeObj, rawInteractions, pageId }
  const componentRecords = []; // { id, name, path, mainInstanceId, mainInstancePage, variantId? }
  const symbolComponentMeta = new Map(); // figmaSymbolGuid -> { componentId, mainShapeId, pageId }

  // Pre-assign Penpot UUIDs for top-level / non-instance nodes so prototype targets resolve across pages
  function preAssignIds(node) {
    if (!node.insideInstance && !figmaGuidToPenpotId.has(node.guid)) {
      figmaGuidToPenpotId.set(node.guid, uuid());
    }
    for (const c of node.children) preAssignIds(c);
  }
  for (const page of normalizedDoc.pages) {
    for (const child of page.children) preAssignIds(child);
  }

  const pageSummaries = [];

  for (let pIdx = 0; pIdx < normalizedDoc.pages.length; pIdx++) {
    const page = normalizedDoc.pages[pIdx];
    const pageId = uuid();
    stats.pages++;

    const pageShapes = new Map(); // shapeId -> penpotShapeObj
    const topLevelIds = [];

    function emitNode(node, {
      parentId,
      frameId,
      parentMatrix,
      parentFlexDir = null,
      variantContainerId = null,
      depth = 0,
    }) {
      if (depth > 128) return null;
      const raw = node.raw;
      const shapeId = (!node.insideInstance && figmaGuidToPenpotId.get(node.guid)) || uuid();
      const localMatrix = figmaTransformToAffine(raw.transform);
      const worldMatrix = multiplyAffine(parentMatrix, localMatrix);
      const rawW = finite(raw.size?.x, 100);
      const rawH = finite(raw.size?.y, 100);
      const geom = computePenpotGeometry(worldMatrix, rawW, rawH);

      const opacity = clamp01(raw.opacity ?? 1, 1);
      const hidden = raw.visible === false;
      const locked = Boolean(raw.locked);
      const blendMode = mapBlendMode(raw.blendMode);
      const { shadows, blur } = mapEffects(raw, node.name);

      const base = {
        id: shapeId,
        name: node.name,
        ...geom,
        parentId,
        frameId,
        pageId,
        proportionLock: false,
        proportion: roundNum(geom.width / Math.max(0.01, geom.height), 4),
        constraintsH: mapConstraintH(raw.horizontalConstraint),
        constraintsV: mapConstraintV(raw.verticalConstraint),
        fills: [],
        strokes: [],
      };
      if (opacity < 1) base.opacity = roundNum(opacity, 4);
      if (hidden) base.hidden = true;
      if (locked) base.blocked = true;
      if (blendMode !== "normal") base.blendMode = blendMode;
      if (shadows.length) base.shadow = shadows;
      if (blur) base.blur = blur;
      applyLayoutChildProps(base, raw, parentFlexDir);

      const figType = node.type;
      let shapeObj = null;

      // Corner radii helper
      const defaultR = Math.max(0, roundNum(finite(raw.cornerRadius, 0), 2));
      const r1 = Math.max(0, roundNum(finite(raw.rectangleTopLeftCornerRadius ?? defaultR, defaultR), 2));
      const r2 = Math.max(0, roundNum(finite(raw.rectangleTopRightCornerRadius ?? defaultR, defaultR), 2));
      const r3 = Math.max(0, roundNum(finite(raw.rectangleBottomRightCornerRadius ?? defaultR, defaultR), 2));
      const r4 = Math.max(0, roundNum(finite(raw.rectangleBottomLeftCornerRadius ?? defaultR, defaultR), 2));

      if (figType === "FRAME" || figType === "SECTION" || figType === "SYMBOL" || figType === "INSTANCE") {
        const isContainerFrame = true;
        const fills = mapPaints(raw.fillPaints, node.name);
        const strokes = mapStrokes(raw, node.name);
        const isFlex = Boolean(raw.stackMode && raw.stackMode !== "NONE");
        const thisFlexDir = isFlex ? (raw.stackMode === "HORIZONTAL" ? "row" : "column") : null;
        const isStateGroup = Boolean(node.isStateGroup && !node.insideInstance);
        const thisVariantId = isStateGroup ? uuid() : null;

        shapeObj = {
          ...base,
          type: "frame",
          fills,
          strokes,
          r1, r2, r3, r4,
          hideFillOnExport: false,
          showContent: figType === "SECTION" ? true : Boolean(raw.frameMaskDisabled),
          shapes: [],
        };
        applyAutoLayout(shapeObj, raw);

        if (isStateGroup) {
          shapeObj.isVariantContainer = true;
          shapeObj.variantId = thisVariantId;
          stats.variants++;
        }

        if (figType === "SYMBOL" && !node.insideInstance) {
          const compId = uuid();
          shapeObj.componentId = compId;
          shapeObj.componentFile = fileId;
          shapeObj.componentRoot = true;
          shapeObj.mainInstance = true;
          if (variantContainerId) {
            shapeObj.variantId = variantContainerId;
            shapeObj.variantName = node.name;
          }
          symbolComponentMeta.set(node.guid, { componentId: compId, mainShapeId: shapeId, pageId });
          componentRecords.push({
            id: compId,
            name: node.name,
            path: variantContainerId ? "" : "",
            mainInstanceId: shapeId,
            mainInstancePage: pageId,
            variantId: variantContainerId || undefined,
          });
          stats.components++;
        } else if (figType === "INSTANCE") {
          stats.instances++;
          if (node.isDetachedExternal) {
            warn("EXTERNAL_COMPONENT_DETACHED", "External Figma library instance detached to editable frame to preserve visual layout", node.name);
          }
        }

        const childIds = [];
        for (const child of node.children) {
          const cid = emitNode(child, {
            parentId: shapeId,
            frameId: shapeId,
            parentMatrix: worldMatrix,
            parentFlexDir: thisFlexDir,
            variantContainerId: thisVariantId,
            depth: depth + 1,
          });
          if (cid) childIds.push(cid);
        }
        // Penpot flex layouts render children in reverse array order (last element = first flex item).
        shapeObj.shapes = isFlex ? childIds.reverse() : childIds;
        stats.frames++;
      } else if (figType === "GROUP") {
        const hasMaskChild = node.children.some((c) => Boolean(c.raw?.mask));
        shapeObj = {
          ...base,
          type: "group",
          maskedGroup: hasMaskChild,
          shapes: [],
        };
        const childIds = [];
        for (const child of node.children) {
          const cid = emitNode(child, {
            parentId: shapeId,
            frameId,
            parentMatrix: worldMatrix,
            parentFlexDir: null,
            depth: depth + 1,
          });
          if (cid) childIds.push(cid);
        }
        shapeObj.shapes = childIds;
      } else if (figType === "BOOLEAN_OPERATION") {
        const fills = mapPaints(raw.fillPaints, node.name);
        const strokes = mapStrokes(raw, node.name);
        const localCmds = extractLocalPathCommands(raw);
        const { commands: worldCmds } = transformPathCommands(localCmds, worldMatrix);
        shapeObj = {
          ...base,
          type: "bool",
          boolType: mapBoolType(raw.booleanOperation),
          fills,
          strokes,
          content: worldCmds,
          shapes: [],
        };
        const childIds = [];
        for (const child of node.children) {
          const cid = emitNode(child, {
            parentId: shapeId,
            frameId,
            parentMatrix: worldMatrix,
            parentFlexDir: null,
            depth: depth + 1,
          });
          if (cid) childIds.push(cid);
        }
        shapeObj.shapes = childIds;
        stats.booleans++;
      } else if (figType === "TEXT") {
        shapeObj = {
          ...base,
          type: "text",
          growType: mapGrowType(raw.textAutoResize),
          content: buildTextContent(raw, node.name),
          fills: [],
          strokes: mapStrokes(raw, node.name),
        };
        stats.texts++;
      } else if (figType === "ELLIPSE") {
        const arc = raw.arcData;
        const hasPartialArc = arc && (
          finite(arc.innerRadius, 0) > 0.001
          || Math.abs(finite(arc.endingAngle, Math.PI * 2) - finite(arc.startingAngle, 0)) < Math.PI * 2 - 0.01
        );
        const fills = mapPaints(raw.fillPaints, node.name);
        const strokes = mapStrokes(raw, node.name);
        if (hasPartialArc) {
          const localCmds = extractLocalPathCommands(raw);
          const cmds = localCmds.length ? localCmds : ellipseArcToCommands(rawW, rawH, arc);
          const { commands: worldCmds, bounds } = transformPathCommands(cmds, worldMatrix);
          shapeObj = {
            ...base,
            ...(bounds || {}),
            type: "path",
            content: worldCmds,
            fills,
            strokes,
          };
          stats.vectors++;
        } else {
          shapeObj = {
            ...base,
            type: "circle",
            fills,
            strokes,
          };
        }
      } else if (figType === "VECTOR" || figType === "LINE" || figType === "STAR" || figType === "REGULAR_POLYGON") {
        const fills = mapPaints(raw.fillPaints, node.name);
        const strokes = mapStrokes(raw, node.name);
        let localCmds = extractLocalPathCommands(raw);
        if (!localCmds.length && figType === "LINE") {
          localCmds = [
            { command: "move-to", params: { x: 0, y: 0 } },
            { command: "line-to", params: { x: Math.max(0.01, rawW), y: 0 } },
          ];
        }
        if (localCmds.length) {
          const { commands: worldCmds, bounds } = transformPathCommands(localCmds, worldMatrix);
          shapeObj = {
            ...base,
            ...(bounds || {}),
            type: "path",
            content: worldCmds,
            fills,
            strokes,
          };
          stats.vectors++;
        } else {
          // Graceful fallback to rect when no vector blob is embedded
          shapeObj = {
            ...base,
            type: "rect",
            r1, r2, r3, r4,
            fills,
            strokes,
          };
        }
      } else {
        // RECTANGLE, ROUNDED_RECTANGLE, or fallback for unknown/FigJam widgets
        if (figType !== "RECTANGLE" && figType !== "ROUNDED_RECTANGLE") {
          warn("UNSUPPORTED_NODE_FALLBACK", `Figma node type ${figType} converted as editable rectangle`, node.name);
        }
        shapeObj = {
          ...base,
          type: "rect",
          r1, r2, r3, r4,
          fills: mapPaints(raw.fillPaints, node.name),
          strokes: mapStrokes(raw, node.name),
        };
      }

      // Queue prototype interactions for second pass (after all destination frame UUIDs exist)
      if (Array.isArray(raw.prototypeInteractions) && raw.prototypeInteractions.length) {
        pendingInteractions.push({ shapeObj, rawInteractions: raw.prototypeInteractions, nodeName: node.name });
      } else if (raw.transitionNodeID) {
        pendingInteractions.push({
          shapeObj,
          rawInteractions: [{
            event: { interactionType: "ON_CLICK" },
            actions: [{
              transitionNodeID: raw.transitionNodeID,
              transitionType: raw.transitionType || "INSTANT",
              transitionDuration: raw.transitionDuration || 0.3,
              navigationType: "NAVIGATE",
            }],
          }],
          nodeName: node.name,
        });
      }

      pageShapes.set(shapeId, shapeObj);
      stats.shapes++;
      return shapeId;
    }

    function emitTopLevelNode(node, parentMatrix = IDENTITY_AFFINE, depth = 0) {
      if (depth > 16) return;
      // Un-nest top-level Figma SECTIONs so every screen/frame inside becomes an independent Penpot
      // top-level board, enabling per-board viewport culling and thumbnail caching on large pages.
      if (node.type === "SECTION" && node.children.length > 0 && node.raw?.visible !== false) {
        const raw = node.raw;
        const localMatrix = figmaTransformToAffine(raw.transform);
        const worldMatrix = multiplyAffine(parentMatrix, localMatrix);
        const rawW = finite(raw.size?.x, 100);
        const rawH = finite(raw.size?.y, 100);
        const fills = mapPaints(raw.fillPaints, node.name);
        const strokes = mapStrokes(raw, node.name);
        if (fills.length || strokes.length) {
          const geom = computePenpotGeometry(worldMatrix, rawW, rawH);
          const backdropId = uuid();
          const defaultR = Math.max(0, roundNum(finite(raw.cornerRadius, 0), 2));
          const r1 = Math.max(0, roundNum(finite(raw.rectangleTopLeftCornerRadius ?? defaultR, defaultR), 2));
          const r2 = Math.max(0, roundNum(finite(raw.rectangleTopRightCornerRadius ?? defaultR, defaultR), 2));
          const r3 = Math.max(0, roundNum(finite(raw.rectangleBottomRightCornerRadius ?? defaultR, defaultR), 2));
          const r4 = Math.max(0, roundNum(finite(raw.rectangleBottomLeftCornerRadius ?? defaultR, defaultR), 2));
          pageShapes.set(backdropId, {
            id: backdropId,
            name: `[Section] ${node.name}`,
            type: "rect",
            ...geom,
            parentId: ROOT_FRAME_ID,
            frameId: ROOT_FRAME_ID,
            pageId,
            proportionLock: false,
            proportion: roundNum(geom.width / Math.max(0.01, geom.height), 4),
            constraintsH: "left",
            constraintsV: "top",
            r1, r2, r3, r4,
            fills,
            strokes,
            blocked: true,
          });
          topLevelIds.push(backdropId);
          stats.shapes++;
        }
        stats.unnestedSections++;
        for (const child of node.children) {
          emitTopLevelNode(child, worldMatrix, depth + 1);
        }
        return;
      }

      const cid = emitNode(node, {
        parentId: ROOT_FRAME_ID,
        frameId: ROOT_FRAME_ID,
        parentMatrix,
        parentFlexDir: null,
        depth: 0,
      });
      if (cid) topLevelIds.push(cid);
    }

    for (const child of page.children) {
      emitTopLevelNode(child, IDENTITY_AFFINE, 0);
    }

    // Root Frame (mandatory Penpot anchor 00000000-0000-0000-0000-000000000000)
    const rootFrame = {
      id: ROOT_FRAME_ID,
      name: "Root Frame",
      type: "frame",
      x: 0,
      y: 0,
      width: 0.01,
      height: 0.01,
      rotation: 0,
      selrect: { x: 0, y: 0, width: 0.01, height: 0.01, x1: 0, y1: 0, x2: 0.01, y2: 0.01 },
      points: [{ x: 0, y: 0 }, { x: 0.01, y: 0 }, { x: 0.01, y: 0.01 }, { x: 0, y: 0.01 }],
      transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
      transformInverse: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
      parentId: ROOT_FRAME_ID,
      frameId: ROOT_FRAME_ID,
      pageId,
      flipX: null,
      flipY: null,
      hideFillOnExport: false,
      r1: 0, r2: 0, r3: 0, r4: 0,
      proportionLock: false,
      proportion: 1,
      strokes: [],
      fills: [{ fillColor: "#FFFFFF", fillOpacity: 1 }],
      shapes: topLevelIds,
    };
    pageShapes.set(ROOT_FRAME_ID, rootFrame);

    pageSummaries.push({
      id: pageId,
      name: page.name,
      index: pIdx,
      backgroundColor: page.backgroundColor ? rgbaToHex(page.backgroundColor) : null,
      shapes: pageShapes,
    });
  }

  // --- 7. Resolve Prototype Interactions (second pass) ---
  for (const item of pendingInteractions) {
    const interactions = [];
    for (const inter of item.rawInteractions) {
      if (!inter || inter.isDeleted) continue;
      const evType = inter.event?.interactionType || "ON_CLICK";
      const eventMap = {
        ON_CLICK: "click",
        ON_HOVER: "mouse-enter",
        ON_PRESS: "mouse-press",
        MOUSE_ENTER: "mouse-enter",
        MOUSE_LEAVE: "mouse-leave",
        AFTER_TIMEOUT: "after-delay",
      };
      const eventType = eventMap[evType] || "click";

      for (const act of inter.actions || []) {
        if (!act) continue;
        const nav = act.navigationType || (act.connectionType === "URL" ? "URL" : "NAVIGATE");
        const destGuid = guidKey(act.transitionNodeID);
        const destId = destGuid ? figmaGuidToPenpotId.get(destGuid) : null;

        let actionType = null;
        const out = { eventType };
        if (eventType === "after-delay") {
          out.delay = Math.max(0, Math.round(finite(inter.event?.timeout, 0.3) * 1000));
        }

        if (nav === "URL" && act.connectionURL) {
          actionType = "open-url";
          out.url = String(act.connectionURL);
        } else if (nav === "BACK") {
          actionType = "prev-screen";
        } else if (nav === "CLOSE") {
          actionType = "close-overlay";
        } else if (destId) {
          if (nav === "OVERLAY" || nav === "OPEN_OVERLAY") actionType = "open-overlay";
          else if (nav === "SWAP_OVERLAY") actionType = "toggle-overlay";
          else actionType = "navigate";
          out.destination = destId;
          out.preserveScroll = !act.transitionResetScrollPosition;
        }

        if (!actionType) continue;
        out.actionType = actionType;

        if (act.transitionType && act.transitionType !== "INSTANT") {
          if (act.transitionType === "SMART_ANIMATE") {
            warn("SMART_ANIMATE_FALLBACK", "Figma Smart Animate approximated as Dissolve transition in Penpot", item.nodeName);
          }
          const animMap = {
            DISSOLVE: "dissolve",
            SMART_ANIMATE: "dissolve",
            PUSH: "push",
            SLIDE_FROM_LEFT: "slide",
            SLIDE_FROM_RIGHT: "slide",
            SLIDE_FROM_TOP: "slide",
            SLIDE_FROM_BOTTOM: "slide",
          };
          out.animation = {
            animationType: animMap[act.transitionType] || "dissolve",
            duration: Math.max(50, Math.round(finite(act.transitionDuration, 0.3) * 1000)),
            easing: "ease-in-out",
          };
        }

        interactions.push(out);
        stats.interactions++;
      }
    }
    if (interactions.length) {
      item.shapeObj.interactions = interactions;
    }
  }

  // Write page & shape JSON entries now that interactions are resolved
  for (const page of pageSummaries) {
    const pageMeta = { id: page.id, name: page.name, index: page.index };
    if (page.backgroundColor) pageMeta.background = page.backgroundColor;
    entries.push({
      name: `files/${fileId}/pages/${page.id}.json`,
      data: JSON.stringify(pageMeta, null, 2),
    });
    for (const [shapeId, shapeObj] of page.shapes.entries()) {
      entries.push({
        name: `files/${fileId}/pages/${page.id}/${shapeId}.json`,
        data: JSON.stringify(shapeObj),
      });
    }
  }

  // --- 8. Emit Native Components (`components/v2`) ---
  for (const comp of componentRecords) {
    const compJson = {
      id: comp.id,
      name: comp.name,
      path: comp.path || "",
      mainInstanceId: comp.mainInstanceId,
      mainInstancePage: comp.mainInstancePage,
      modifiedAt: nowIso,
    };
    if (comp.variantId) compJson.variantId = comp.variantId;
    entries.push({
      name: `files/${fileId}/components/${comp.id}.json`,
      data: JSON.stringify(compJson, null, 2),
    });
  }

  // --- 9. Emit Library Paint & Text Styles ---
  for (const style of normalizedDoc.styles.all) {
    if (style.styleType === "FILL") {
      const mapped = mapPaints(style.fillPaints, style.name);
      const first = mapped[0];
      if (!first) continue;
      const colorId = uuid();
      const parts = String(style.name || "Color").split("/");
      const leafName = parts.pop() || "Color";
      const colorPath = parts.join(" / ");
      const colorJson = {
        id: colorId,
        name: leafName.trim(),
        path: colorPath,
        modifiedAt: nowIso,
      };
      if (first.fillColor) {
        colorJson.color = first.fillColor;
        colorJson.opacity = first.fillOpacity ?? 1;
      } else if (first.fillColorGradient) {
        colorJson.gradient = first.fillColorGradient;
      } else {
        continue;
      }
      entries.push({
        name: `files/${fileId}/colors/${colorId}.json`,
        data: JSON.stringify(colorJson, null, 2),
      });
      stats.colors++;
    } else if (style.styleType === "TEXT" && style.fontName) {
      const typoId = uuid();
      const font = resolveFontInfo(style.fontName, missingFonts);
      const fontSize = Math.max(1, finite(style.fontSize, 14));
      const parts = String(style.name || "Typography").split("/");
      const leafName = parts.pop() || "Typography";
      const typoPath = parts.join(" / ");
      entries.push({
        name: `files/${fileId}/typographies/${typoId}.json`,
        data: JSON.stringify({
          id: typoId,
          name: leafName.trim(),
          path: typoPath,
          fontId: font.fontId,
          fontFamily: font.fontFamily,
          fontWeight: font.fontWeight,
          fontStyle: font.fontStyle,
          fontVariantId: font.fontVariantId,
          fontSize: String(roundNum(fontSize, 2)),
          lineHeight: computeLineHeight(style.lineHeight, fontSize),
          letterSpacing: computeLetterSpacing(style.letterSpacing, fontSize),
          textTransform: mapTextCase(style.textCase),
          modifiedAt: nowIso,
        }, null, 2),
      });
      stats.typographies++;
    }
  }

  // --- 10. Emit W3C DTCG Design Tokens (`tokens.json` — `design-tokens/v1`) ---
  const tokensDoc = {};
  const setOrder = [];
  const themes = [];

  for (const set of normalizedDoc.variableSets) {
    if (!set.variables.length) continue;
    for (const mode of set.modes) {
      const setName = set.modes.length > 1 ? `${set.name}/${mode.name}` : set.name;
      const tokenTree = {};
      let countInSet = 0;

      for (const v of set.variables) {
        const dtcgType = inferDtcgTokenType(v);
        if (!dtcgType) {
          warn("VARIABLE_TYPE_SKIPPED", `Figma variable type ${v.resolvedType} has no direct Penpot token type`, v.name);
          continue;
        }
        const modeVal = v.valuesByMode.get(mode.id) || v.valuesByMode.values().next().value;
        if (!modeVal) continue;

        let value = null;
        if (modeVal.dataType === "ALIAS") {
          const refKey = modeVal.value?.alias?.assetRef?.key || guidKey(modeVal.value?.alias?.guid);
          const target = refKey ? normalizedDoc.varByRef.get(refKey) : null;
          if (target) {
            value = `{${sanitizeTokenKey(target.variable.name)}}`;
          }
        } else if (v.resolvedType === "COLOR" && modeVal.value?.colorValue) {
          const c = modeVal.value.colorValue;
          const hex = rgbaToHex(c);
          const a = clamp01(c.a ?? 1, 1);
          value = a < 0.999 ? `${hex}${Math.round(a * 255).toString(16).padStart(2, "0")}` : hex;
        } else if (v.resolvedType === "FLOAT" && modeVal.value?.floatValue !== undefined) {
          const num = roundNum(finite(modeVal.value.floatValue, 0), 3);
          value = dtcgType === "opacity" ? `${Math.round(num)}%` : `${num}px`;
        } else if (v.resolvedType === "STRING" && modeVal.value?.textValue !== undefined) {
          value = String(modeVal.value.textValue);
        }

        if (value === null) continue;
        const leaf = { $value: value, $type: dtcgType };
        if (v.description) leaf.$description = v.description;
        insertNestedToken(tokenTree, sanitizeTokenKey(v.name), leaf);
        countInSet++;
        stats.tokens++;
      }

      if (countInSet > 0) {
        tokensDoc[setName] = tokenTree;
        setOrder.push(setName);
        stats.tokenSets++;
      }
    }
    if (set.modes.length > 1) {
      for (const mode of set.modes) {
        const setName = `${set.name}/${mode.name}`;
        if (tokensDoc[setName]) {
          themes.push({
            id: uuid(),
            name: mode.name,
            group: set.name,
            description: "",
            isSource: false,
            selectedTokenSets: { [setName]: "enabled" },
          });
        }
      }
    }
  }

  if (setOrder.length > 0) {
    tokensDoc.$themes = themes;
    tokensDoc.$metadata = {
      tokenSetOrder: setOrder,
      activeThemes: themes.length ? [themes[0].id] : [],
      activeSets: [setOrder[0]],
    };
    entries.push({
      name: `files/${fileId}/tokens.json`,
      data: JSON.stringify(tokensDoc, null, 2),
    });
  }

  // --- 11. Emit File Metadata & Root Manifest ---
  const activeFeatures = [...PENPOT_2195_FEATURES];
  entries.push({
    name: `files/${fileId}.json`,
    data: JSON.stringify({
      id: fileId,
      name: normalizedDoc.fileName,
      features: activeFeatures,
      hasMediaTrimmed: false,
      revn: 0,
      vern: 0,
      version: 67,
      isShared: false,
      options: {
        componentsV2: true,
        baseFontSize: "16px",
      },
      migrations: PENPOT_2195_MIGRATIONS,
      createdAt: nowIso,
      modifiedAt: nowIso,
    }, null, 2),
  });

  entries.push({
    name: "manifest.json",
    data: JSON.stringify({
      type: "penpot/export-files",
      version: 1,
      generatedBy: "penpot/2.19.5",
      referer: "html-hub-figma-importer",
      files: [
        {
          id: fileId,
          name: normalizedDoc.fileName,
          features: activeFeatures,
        },
      ],
      relations: [],
    }, null, 2),
  });

  const report = {
    source: "figma",
    sourceFileName: normalizedDoc.fileName,
    figmaSchemaVersion,
    convertedAt: nowIso,
    durationMs: Math.round(performance.now() - startedAt),
    stats,
    missingFonts: [...missingFonts].sort(),
    warnings: [...warningMap.values()],
  };

  return { fileId, entries, report };
}
