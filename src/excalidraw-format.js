// Server-side parsing and validation of Excalidraw scenes.
//
// Accepted uploads:
//   *.excalidraw      plain JSON scene
//   *.excalidraw.png  PNG with the scene in a tEXt chunk (keyword "application/vnd.excalidraw+json")
//   *.excalidraw.svg  SVG with the scene base64-encoded between <!-- payload-start/end --> comments
// The embedded formats wrap the scene in Excalidraw's envelope
// { version: "1", encoding: "bstring", compressed, encoded } (see excalidraw data/encode.ts).
import { inflateSync } from "node:zlib";

export const EXCALIDRAW_MIME = "application/vnd.excalidraw+json";
export const MAX_ELEMENTS = 20000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_INFLATED_BYTES = 200 * 1024 * 1024;

export class SceneError extends Error {}

/** Returns "json" | "png" | "svg" for Excalidraw file names, otherwise null. */
export function drawingFormat(fileName) {
  const name = String(fileName || "").toLowerCase();
  if (name.endsWith(".excalidraw")) return "json";
  if (name.endsWith(".excalidraw.png")) return "png";
  if (name.endsWith(".excalidraw.svg")) return "svg";
  return null;
}

/** "My Diagram.excalidraw.png" -> "My Diagram" */
export function drawingBaseName(fileName) {
  return String(fileName || "drawing").replace(/\.excalidraw(\.(png|svg))?$/i, "") || "drawing";
}

/** Parses an uploaded file into a validated scene object. Throws SceneError with a user-facing message. */
export function parseDrawingFile(buffer, fileName) {
  const format = drawingFormat(fileName);
  if (format === "json") return validateScene(parseJson(buffer.toString("utf8"), "File is not valid Excalidraw JSON"));
  if (format === "png") return validateScene(parseJson(extractFromPng(buffer), "Embedded scene is not valid JSON"));
  if (format === "svg") return validateScene(parseJson(extractFromSvg(buffer.toString("utf8")), "Embedded scene is not valid JSON"));
  throw new SceneError("Unsupported drawing format");
}

function parseJson(text, message) {
  try {
    return JSON.parse(text);
  } catch {
    throw new SceneError(message);
  }
}

function extractFromPng(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) throw new SceneError("Not a PNG file");
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > buffer.length) break;
    if (type === "tEXt") {
      const data = buffer.subarray(start, end);
      const separator = data.indexOf(0);
      if (separator > 0 && data.toString("latin1", 0, separator) === EXCALIDRAW_MIME) {
        return unwrapEnvelope(data.toString("latin1", separator + 1));
      }
    }
    if (type === "IEND") break;
    offset = end + 4; // skip CRC
  }
  throw new SceneError("This PNG has no embedded Excalidraw scene (export it with \"Embed scene\" enabled)");
}

function extractFromSvg(svg) {
  if (!svg.includes(`payload-type:${EXCALIDRAW_MIME}`)) {
    throw new SceneError("This SVG has no embedded Excalidraw scene (export it with \"Embed scene\" enabled)");
  }
  const match = svg.match(/<!-- payload-start -->\s*([A-Za-z0-9+/=\s]+?)\s*<!-- payload-end -->/);
  if (!match) throw new SceneError("Embedded scene in SVG is malformed");
  const version = svg.match(/<!-- payload-version:(\d+) -->/)?.[1] || "1";
  const bytes = Buffer.from(match[1].replace(/\s+/g, ""), "base64");
  // payload-version 1 base64-encodes UTF-8 text; version 2+ base64-encodes a byte string.
  return unwrapEnvelope(version === "1" ? bytes.toString("utf8") : bytes.toString("latin1"));
}

/** Decodes Excalidraw's { encoding: "bstring", compressed, encoded } envelope; passes plain scenes through. */
function unwrapEnvelope(text) {
  const data = parseJson(text, "Embedded scene is not valid JSON");
  if (data && typeof data === "object" && !("encoded" in data)) {
    if (data.type === "excalidraw") return text;
    throw new SceneError("Embedded data is not an Excalidraw scene");
  }
  if (data?.encoding !== "bstring" || typeof data.encoded !== "string") throw new SceneError("Unknown embedded scene encoding");
  const bytes = Buffer.from(data.encoded, "latin1");
  if (!data.compressed) return bytes.toString("utf8");
  try {
    return inflateSync(bytes, { maxOutputLength: MAX_INFLATED_BYTES }).toString("utf8");
  } catch {
    throw new SceneError("Embedded scene could not be decompressed");
  }
}

/**
 * Validates the shape of a scene and returns a normalized copy:
 * { type: "excalidraw", version, source, elements, appState, files }.
 * Element contents are not interpreted; Excalidraw restores/sanitizes them when loading.
 */
export function validateScene(scene) {
  if (!scene || typeof scene !== "object" || Array.isArray(scene)) throw new SceneError("Scene must be a JSON object");
  if (scene.type !== "excalidraw") throw new SceneError('Not an Excalidraw scene (expected type "excalidraw")');
  if (!Array.isArray(scene.elements)) throw new SceneError("Scene has no elements array");
  if (scene.elements.length > MAX_ELEMENTS) throw new SceneError(`Scene has too many elements (max ${MAX_ELEMENTS})`);
  for (const element of scene.elements) {
    if (!element || typeof element !== "object" || typeof element.id !== "string" || typeof element.type !== "string") {
      throw new SceneError("Scene contains an invalid element");
    }
  }
  const appState = scene.appState && typeof scene.appState === "object" && !Array.isArray(scene.appState) ? scene.appState : {};
  const files = scene.files && typeof scene.files === "object" && !Array.isArray(scene.files) ? scene.files : {};
  for (const file of Object.values(files)) {
    if (!file || typeof file !== "object" || typeof file.dataURL !== "string" || !file.dataURL.startsWith("data:")) {
      throw new SceneError("Scene contains an invalid embedded file");
    }
  }
  return {
    type: "excalidraw",
    version: Number.isInteger(scene.version) ? scene.version : 2,
    source: typeof scene.source === "string" ? scene.source.slice(0, 200) : "html-hub",
    elements: scene.elements,
    appState,
    files,
  };
}

export function emptyScene() {
  return { type: "excalidraw", version: 2, source: "html-hub", elements: [], appState: { viewBackgroundColor: "#ffffff" }, files: {} };
}

/** Canonical serialization used for storage and change detection. */
export function serializeScene(scene) {
  return JSON.stringify(scene);
}
