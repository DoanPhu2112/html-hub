// Safe asset ingestion, SVG sanitization, base64 decoding, and content hashing for Penpot MCP.
import crypto from "node:crypto";
import { imageInfo } from "../ai-web/image-info.js";

export const MAX_RASTER_BYTES = 5 * 1024 * 1024;
export const MAX_SVG_BYTES = 1 * 1024 * 1024;
const MAX_DIMENSION = 20_000;

export function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function parseSvgLength(raw) {
  if (typeof raw !== "string") return null;
  const match = raw.trim().match(/^([0-9]+(?:\.[0-9]+)?)(?:px)?$/i);
  if (!match) return null;
  const n = Math.round(parseFloat(match[1]));
  return Number.isFinite(n) && n > 0 && n <= MAX_DIMENSION ? n : null;
}

/**
 * Validates and sanitizes an SVG document so untrusted icons/illustrations cannot carry scripts,
 * event handlers, foreignObject payloads, or external network references.
 * @returns {{ svg: string, bytes: Uint8Array, info: { mime: string, ext: string, width: number, height: number } } | { error: string }}
 */
export function sanitizeSvg(rawInput) {
  const raw = typeof rawInput === "string"
    ? rawInput
    : new TextDecoder("utf-8", { fatal: false }).decode(rawInput);

  if (!raw || typeof raw !== "string") return { error: "Empty SVG content" };
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (Buffer.byteLength(trimmed, "utf8") > MAX_SVG_BYTES) {
    return { error: `SVG exceeds maximum allowed size (${Math.round(MAX_SVG_BYTES / 1024)} KB)` };
  }

  // Strip XML prolog, DOCTYPE (prevents XXE/entity expansion), and HTML comments before checking root tag.
  let clean = trimmed
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();

  if (!/^<svg[\s>]/i.test(clean) || !/<\/svg>\s*$/i.test(clean)) {
    return { error: "Invalid SVG document: expected a root <svg>...</svg> element" };
  }

  // Remove dangerous elements completely (both paired and self-closing forms).
  const FORBIDDEN_TAGS = [
    "script", "foreignObject", "iframe", "object", "embed", "applet",
    "meta", "link", "base", "form", "input", "button", "textarea", "audio", "video",
  ];
  for (const tag of FORBIDDEN_TAGS) {
    clean = clean.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"), "");
    clean = clean.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi"), "");
  }

  // Remove dangerous <style> rules (@import, external url(...), expression, javascript:)
  clean = clean.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (full, css) => {
    if (/@import|expression\s*\(|javascript:|vbscript:|url\s*\(\s*['"]?\s*(?:https?:|\/\/|data:text)/i.test(css)) {
      return "";
    }
    return full;
  });

  // Remove <animate*> / <set> elements attempting to mutate href/xlink:href.
  clean = clean.replace(/<(?:set|animate[a-z]*)\b[^>]*attributeName\s*=\s*["'](?:xlink:)?href["'][^>]*\/?>/gi, "");

  // Strip inline event handlers (on*="..." or on*='...' or unquoted on*=...)
  clean = clean.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");

  // Strip dangerous URI schemes and external http(s) references in href / xlink:href / src / style.
  clean = clean.replace(/\s+(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (match, d, s) => {
    const val = (d ?? s ?? "").trim();
    // Only allow safe local fragment references like "#grad1".
    if (/^#[A-Za-z0-9_.:-]+$/.test(val)) return match;
    return "";
  });
  clean = clean.replace(/\s+src\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  clean = clean.replace(/\b(?:javascript|vbscript)\s*:/gi, "");
  clean = clean.replace(/data\s*:\s*text\/html/gi, "");
  clean = clean.replace(/url\s*\(\s*['"]?\s*(?:https?:|\/\/)[^)]*\)/gi, "none");

  // Extract dimensions from opening <svg ...> tag.
  const openTagMatch = clean.match(/^<svg\b([^>]*)>/i);
  const attrs = openTagMatch ? openTagMatch[1] : "";
  const wAttr = attrs.match(/\bwidth\s*=\s*["']([^"']+)["']/i)?.[1];
  const hAttr = attrs.match(/\bheight\s*=\s*["']([^"']+)["']/i)?.[1];
  let width = parseSvgLength(wAttr);
  let height = parseSvgLength(hAttr);

  if (!width || !height) {
    const vbMatch = attrs.match(/\bviewBox\s*=\s*["']\s*[-0-9.]+\s+[-0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s*["']/i);
    if (vbMatch) {
      const vbW = Math.round(parseFloat(vbMatch[1]));
      const vbH = Math.round(parseFloat(vbMatch[2]));
      if (!width && vbW > 0 && vbW <= MAX_DIMENSION) width = vbW;
      if (!height && vbH > 0 && vbH <= MAX_DIMENSION) height = vbH;
    }
  }
  width = width || 24;
  height = height || 24;

  const bytes = new TextEncoder().encode(clean);
  return {
    svg: clean,
    bytes,
    info: { mime: "image/svg+xml", ext: "svg", width, height },
  };
}

/** Decodes raw base64 or a data: URL into bytes and an optional mime hint. */
export function decodeAssetBase64(input) {
  if (typeof input !== "string" || !input.trim()) {
    return { error: "base64 data is required" };
  }
  let raw = input.trim();
  let mimeHint = "";
  const dataUrl = raw.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]+)$/i);
  if (dataUrl) {
    mimeHint = (dataUrl[1] || "").trim().toLowerCase();
    raw = dataUrl[2];
  }
  const compact = raw.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) {
    return { error: "Invalid base64 encoding" };
  }
  const bytes = new Uint8Array(Buffer.from(compact, "base64"));
  if (!bytes.byteLength) return { error: "Decoded base64 payload is empty" };
  return { bytes, mimeHint };
}

/**
 * Validates raster (PNG, JPEG, WebP, GIF) or SVG bytes and returns normalized info + sanitized bytes.
 * @returns {{ bytes: Uint8Array, info: { mime: string, ext: string, width: number, height: number }, sha256: string, svg?: string } | { error: string }}
 */
export function inspectAssetBytes(bytes, { mimeHint = "", allowSvg = true } = {}) {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength) {
    return { error: "Asset payload is empty" };
  }

  const raster = imageInfo(bytes);
  if (raster) {
    if (bytes.byteLength > MAX_RASTER_BYTES) {
      return { error: `Image exceeds ${Math.round(MAX_RASTER_BYTES / 1024 / 1024)} MB limit` };
    }
    return { bytes, info: raster, sha256: sha256Hex(bytes) };
  }

  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 512)).trimStart();
  const looksLikeSvg = mimeHint.includes("svg") || /^<\?xml|^<!--|^<!doctype\s+svg|^<svg[\s>]/i.test(head.replace(/^\uFEFF/, ""));
  if (looksLikeSvg) {
    if (!allowSvg) {
      return { error: "SVG assets are disabled for this operation" };
    }
    const sanitized = sanitizeSvg(bytes);
    if (sanitized.error) return { error: sanitized.error };
    return {
      bytes: sanitized.bytes,
      info: sanitized.info,
      sha256: sha256Hex(sanitized.bytes),
      svg: sanitized.svg,
    };
  }

  return { error: "Unsupported asset format: only PNG, JPEG, WebP, GIF, and SVG are supported" };
}
