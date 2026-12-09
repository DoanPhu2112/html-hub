// Public facade for importing Figma (.fig) and native Penpot (.penpot) files into HTML Hub.
import { isZipBytes, readZipEntries, writeZipEntries } from "./zip.js";
import { isFigKiwiBytes, parseFigKiwi } from "./kiwi.js";
import { normalizeFigmaDocument } from "./normalize.js";
import { buildPenpotArchive } from "./to-penpot.js";

/**
 * Detects whether an uploaded file should be routed through the design importer.
 * Returns "figma" | "penpot" | null.
 */
export function detectDesignUploadKind(fileName, bytes) {
  const lower = String(fileName || "").trim().toLowerCase();
  if (lower.endsWith(".fig")) return "figma";
  if (lower.endsWith(".penpot")) return "penpot";
  if (bytes && isFigKiwiBytes(bytes)) return "figma";
  return null;
}

/**
 * Validates an uploaded native `.penpot` archive (ZIP with manifest.json).
 * Returns `{ fileName, pageCount, report }`.
 */
export function validatePenpotArchive(input, { fallbackName = "Imported Design" } = {}) {
  const startedAt = performance.now();
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isZipBytes(bytes)) {
    throw new Error("Invalid .penpot file: expected a ZIP archive");
  }
  const entries = readZipEntries(bytes);
  const manifestBytes = entries.get("manifest.json");
  if (!manifestBytes) {
    throw new Error("Invalid .penpot file: missing manifest.json");
  }
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  } catch {
    throw new Error("Invalid .penpot file: unreadable manifest.json");
  }
  if (!manifest || (manifest.type !== "penpot/export-files" && !Array.isArray(manifest.files))) {
    throw new Error("Invalid .penpot file: unexpected manifest format");
  }
  const primary = Array.isArray(manifest.files) ? manifest.files[0] : null;
  const pageEntries = [...entries.keys()].filter((k) => /^files\/[^/]+\/pages\/[^/]+\.json$/.test(k));
  const fileName = primary?.name || fallbackName;

  return {
    fileName,
    pageCount: pageEntries.length,
    report: {
      source: "penpot",
      sourceFileName: fileName,
      convertedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startedAt),
      stats: { pages: pageEntries.length },
      missingFonts: [],
      warnings: [],
    },
  };
}

/**
 * Converts a Figma `.fig` file (ZIP archive or raw `fig-kiwi` stream) into a Penpot 2.19.5 v3 `.penpot` archive.
 * Returns `{ penpotBytes, report, meta }`.
 */
export function convertFigToPenpot(input, { fileName = null } = {}) {
  const startedAt = performance.now();
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let zipEntries = new Map();
  let canvasBytes = null;
  let meta = null;

  if (isZipBytes(bytes)) {
    zipEntries = readZipEntries(bytes);
    canvasBytes = zipEntries.get("canvas.fig") || null;
    if (!canvasBytes) {
      // Fallback: look for any fig-kiwi entry inside the archive
      for (const [k, data] of zipEntries.entries()) {
        if (k.endsWith(".fig") && isFigKiwiBytes(data)) {
          canvasBytes = data;
          break;
        }
      }
    }
    const metaBytes = zipEntries.get("meta.json");
    if (metaBytes) {
      try {
        meta = JSON.parse(new TextDecoder().decode(metaBytes));
      } catch {
        meta = null;
      }
    }
  } else if (isFigKiwiBytes(bytes)) {
    canvasBytes = bytes;
  }

  if (!canvasBytes || !isFigKiwiBytes(canvasBytes)) {
    throw new Error("Invalid .fig file: missing Figma fig-kiwi canvas payload");
  }

  const parsed = parseFigKiwi(canvasBytes);
  const effectiveMeta = fileName && !meta?.file_name ? { ...(meta || {}), file_name: fileName } : meta;
  const normalized = normalizeFigmaDocument(parsed.message, zipEntries, effectiveMeta);
  if (fileName && (!normalized.fileName || normalized.fileName === "Figma Import")) {
    normalized.fileName = fileName;
  }

  const { entries, report } = buildPenpotArchive(normalized, {
    figmaSchemaVersion: parsed.version,
    startedAt,
  });
  const penpotBytes = writeZipEntries(entries);
  report.durationMs = Math.round(performance.now() - startedAt);
  report.outputBytes = penpotBytes.length;

  return { penpotBytes, report, meta: effectiveMeta };
}
