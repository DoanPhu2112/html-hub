// Server-side stand-in for Excalidraw's convertToExcalidrawElements, which needs a browser. It covers what
// src/editor/ai-changes.js passes in: shapes, text, bound arrows and empty frames, each with an optional label.
// Element defaults, label padding and label placement follow @excalidraw/excalidraw 0.18.1.
//
// Text cannot be measured here, so widths come from a table of Excalifont's advance widths, rounded up a
// little: too wide is invisible (labels are centred), too narrow would clip or overflow.
import crypto from "node:crypto";

// Advance widths of ASCII 32-126 at 100 px, measured in Chromium with Excalidraw's own Excalifont.
const ASCII_WIDTHS = [
  40, 31, 37, 78, 72, 93, 72, 22, 44, 40, 52, 55, 26, 41, 27, 56, 67, 43, 70, 61, 59, 62, 65, 55, 64, 63, 27, 29, 55, 55, 55, 46,
  83, 68, 76, 63, 78, 70, 66, 78, 57, 55, 57, 61, 54, 77, 64, 77, 70, 77, 73, 62, 85, 74, 59, 79, 63, 57, 83, 47, 59, 49, 51, 67,
  60, 58, 56, 50, 61, 54, 50, 55, 56, 25, 33, 54, 22, 66, 53, 60, 54, 55, 42, 55, 56, 55, 53, 68, 59, 53, 57, 51, 30, 54, 67,
];
const OTHER_WIDTH = 100;
const ACCENT_FACTOR = 1.17; // accented letters outside the font fall back to a slightly wider one
const SAFETY = 1.04;
const EXCALIFONT = 5;
const LINE_HEIGHTS = { 1: 1.25, 2: 1.15, 3: 1.2, 5: 1.25, 6: 1.35, 7: 1.15, 8: 1.25, 9: 1.15 };

const PADDING = 5;
const FONT_SIZE = 20;
const ARROW_GAP = 8;
const ARROW_LABEL_WIDTH_FRACTION = 0.7;
const ARROW_LABEL_MIN_WIDTH_RATIO = 11;

function charWidth(char) {
  const code = char.codePointAt(0);
  if (code >= 32 && code < 127) return ASCII_WIDTHS[code - 32];
  const base = char.normalize("NFD").codePointAt(0);
  if (base >= 32 && base < 127) return ASCII_WIDTHS[base - 32] * ACCENT_FACTOR;
  if (/\p{M}/u.test(char)) return 0;
  return char === "đ" || char === "Đ" ? 80 : OTHER_WIDTH;
}

export function lineWidth(line, fontSize = FONT_SIZE) {
  let width = 0;
  for (const char of line) width += charWidth(char);
  return (width * SAFETY * fontSize) / 100;
}

/** Breaks lines at spaces, and inside words that are longer than a whole line. */
export function wrapText(text, maxWidth, fontSize = FONT_SIZE) {
  const lines = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      const joined = line ? `${line} ${word}` : word;
      if (lineWidth(joined, fontSize) <= maxWidth) {
        line = joined;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const char of word) {
        if (line && lineWidth(line + char, fontSize) > maxWidth) {
          lines.push(line);
          line = "";
        }
        line += char;
      }
    }
    lines.push(line);
  }
  return lines.join("\n");
}

function measure(text, fontSize, lineHeight) {
  const lines = text.split("\n");
  return { width: Math.max(...lines.map((line) => lineWidth(line, fontSize))), height: lines.length * fontSize * lineHeight };
}

const randomInt = () => crypto.randomInt(1, 2 ** 31);

function baseElement(skeleton) {
  return {
    angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
    roughness: 1, opacity: 100, groupIds: [], frameId: null, index: null, roundness: null, seed: randomInt(), version: 1,
    versionNonce: randomInt(), isDeleted: false, boundElements: [], updated: Date.now(), link: null, locked: false,
    ...skeleton,
  };
}

function textElement({ text, fontSize, fontFamily, lineHeight, ...rest }, displayed = text) {
  const size = fontSize ?? FONT_SIZE;
  const family = fontFamily ?? EXCALIFONT;
  const height = lineHeight ?? LINE_HEIGHTS[family] ?? 1.25;
  return baseElement({
    textAlign: "left", verticalAlign: "top", containerId: null, autoResize: true, ...rest,
    type: "text", text: displayed, originalText: text, fontSize: size, fontFamily: family, lineHeight: height,
    ...measure(displayed, size, height),
  });
}

/** The box a label may use inside its shape: { x, y, width, height } (Excalidraw's bound text rules). */
function labelBox({ type, x, y, width, height }) {
  if (type === "ellipse") {
    const inset = 1 - Math.SQRT2 / 2;
    return { x: x + (width / 2) * inset + PADDING, y: y + (height / 2) * inset + PADDING, width: Math.round((width / 2) * Math.SQRT2) - PADDING * 2, height: Math.round((height / 2) * Math.SQRT2) - PADDING * 2 };
  }
  if (type === "diamond") {
    return { x: x + width / 4 + PADDING, y: y + height / 4 + PADDING, width: Math.round(width / 2) - PADDING * 2, height: Math.round(height / 2) - PADDING * 2 };
  }
  return { x: x + PADDING, y: y + PADDING, width: width - PADDING * 2, height: height - PADDING * 2 };
}

/** The shape height that fits a label of this height. */
function heightForLabel(type, labelHeight) {
  const padded = Math.ceil(labelHeight) + PADDING * 2;
  if (type === "ellipse") return Math.round((padded / Math.SQRT2) * 2);
  return type === "diamond" ? padded * 2 : padded;
}

function addLabel(container, { text, ...style }) {
  const fontSize = style.fontSize ?? FONT_SIZE;
  const isArrow = container.type === "arrow";
  const maxWidth = isArrow
    ? Math.max(ARROW_LABEL_WIDTH_FRACTION * container.width, ARROW_LABEL_MIN_WIDTH_RATIO * fontSize)
    : Math.max(fontSize, labelBox(container).width);
  const label = textElement({
    strokeColor: container.strokeColor, ...style, id: crypto.randomUUID(), text, containerId: container.id,
    textAlign: style.textAlign ?? "center", verticalAlign: style.verticalAlign ?? "middle", frameId: container.frameId ?? null,
  }, wrapText(text, maxWidth, fontSize));

  if (isArrow) {
    const first = container.points[0];
    const last = container.points[container.points.length - 1];
    label.x = container.x + (first[0] + last[0]) / 2 - label.width / 2;
    label.y = container.y + (first[1] + last[1]) / 2 - label.height / 2;
  } else {
    if (label.height > labelBox(container).height) container.height = heightForLabel(container.type, label.height);
    const box = labelBox(container);
    const along = (align, start, end, space) => (align === start ? 0 : align === end ? space : space / 2);
    label.x = box.x + along(label.textAlign, "left", "right", box.width - label.width);
    label.y = box.y + along(label.verticalAlign, "top", "bottom", box.height - label.height);
  }
  container.boundElements = [...(container.boundElements || []), { type: "text", id: label.id }];
  return label;
}

/** Same contract as convertToExcalidrawElements(skeletons, { regenerateIds: false }). */
export function convertSkeletons(skeletons) {
  const byId = new Map();
  const output = [];
  const parsed = skeletons.map(({ label, start, end, children, ...skeleton }) => {
    let element;
    if (skeleton.type === "text") element = Object.hasOwn(skeleton, "version") ? { ...skeleton } : textElement(skeleton);
    else if (skeleton.type === "arrow") element = baseElement({ lastCommittedPoint: null, startBinding: null, endBinding: null, startArrowhead: null, endArrowhead: "arrow", elbowed: false, ...skeleton });
    else if (skeleton.type === "frame") element = baseElement({ strokeColor: "#bbb", roughness: 0, ...skeleton });
    else element = baseElement(skeleton);
    byId.set(element.id, element);
    return { element, label, start, end };
  });
  for (const { element, label, start, end } of parsed) {
    for (const [field, reference] of [["startBinding", start], ["endBinding", end]]) {
      const target = reference && byId.get(reference.id);
      if (!target) continue;
      element[field] = { elementId: target.id, focus: 0, gap: ARROW_GAP };
      target.boundElements = [...(target.boundElements || []), { type: "arrow", id: element.id }];
    }
    output.push(element);
    if (label?.text) output.push(addLabel(element, label));
  }
  return output;
}

// ---------------------------------------------------------------------------
// Fractional z-order indexes
// ---------------------------------------------------------------------------

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** The next whole index after `index` (the integer part of Excalidraw's fractional-indexing keys). */
export function nextIndex(index) {
  if (!index) return "a0";
  const head = index[0];
  const length = head >= "a" ? head.charCodeAt(0) - 97 + 2 : 90 - head.charCodeAt(0) + 2;
  const digits = [...index.slice(1, length)];
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    const value = DIGITS.indexOf(digits[i]) + 1;
    if (value < DIGITS.length) {
      digits[i] = DIGITS[value];
      return head + digits.join("");
    }
    digits[i] = "0";
  }
  if (head === "Z") return "a0";
  const next = String.fromCharCode(head.charCodeAt(0) + 1);
  return next + (next > "a" ? `${digits.join("")}0` : digits.slice(1).join(""));
}

/** Puts new elements (index null) on top, when every other element has an index; else the order is the array's. */
export function assignIndexes(elements) {
  const known = elements.filter((element) => typeof element.index === "string");
  if (elements.some((element) => element.index !== null && typeof element.index !== "string")) return elements;
  let last = known.reduce((max, element) => (element.index > max ? element.index : max), "");
  return elements.map((element) => {
    if (element.index !== null) return element;
    last = nextIndex(last);
    return { ...element, index: last };
  });
}
