import { describe, expect, test } from "bun:test";
import {
  changeKinds, describeKinds, diffScenes, elementBounds, elementLabel, isEmptyDiff, liveElements, sceneFingerprint, summarizeDiff,
} from "../src/editor/diff.js";

const rect = (id, extra = {}) => ({
  id, type: "rectangle", x: 0, y: 0, width: 100, height: 50, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent",
  fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, version: 1, versionNonce: 1, seed: 1,
  updated: 1, isDeleted: false, boundElements: null, index: "a0", ...extra,
});
const text = (id, value, extra = {}) => ({ ...rect(id), type: "text", text: value, originalText: value, fontSize: 20, ...extra });
const scene = (...elements) => ({ type: "excalidraw", elements });

describe("changeKinds", () => {
  test("bookkeeping-only differences are not changes", () => {
    expect(changeKinds(rect("a"), rect("a", { version: 9, versionNonce: 5, updated: 123, seed: 7, index: "b1", boundElements: [{ id: "t", type: "text" }] }))).toEqual([]);
  });

  test("classifies changes and orders them by importance", () => {
    expect(changeKinds(rect("a"), rect("a", { x: 10 }))).toEqual(["moved"]);
    expect(changeKinds(rect("a"), rect("a", { width: 200, strokeColor: "#f00" }))).toEqual(["resized", "style"]);
    expect(changeKinds(rect("a"), rect("a", { angle: 1, link: "https://x" }))).toEqual(["rotated", "link"]);
    expect(changeKinds(text("t", "a"), text("t", "b", { width: 120 }))).toEqual(["text", "resized"]);
    expect(changeKinds(rect("a"), rect("a", { groupIds: ["g"] }))).toEqual(["other"]);
  });

  test("tiny floating point noise is ignored; null and undefined are equal", () => {
    expect(changeKinds(rect("a", { x: 0.1 + 0.2 }), rect("a", { x: 0.3 }))).toEqual([]);
    expect(changeKinds(rect("a", { link: null }), rect("a", { link: undefined }))).toEqual([]);
  });

  test("line points are compared deeply", () => {
    const line = (points) => ({ ...rect("l"), type: "arrow", points });
    expect(changeKinds(line([[0, 0], [10, 10]]), line([[0, 0], [10, 10]]))).toEqual([]);
    expect(changeKinds(line([[0, 0], [10, 10]]), line([[0, 0], [10, 20]]))).toEqual(["points"]);
  });
});

describe("diffScenes", () => {
  test("detects added, removed, changed and unchanged elements", () => {
    const diff = diffScenes(scene(rect("keep"), rect("move"), rect("gone")), scene(rect("keep"), rect("move", { x: 50 }), rect("new")));
    expect(diff.added.map((e) => e.id)).toEqual(["new"]);
    expect(diff.removed.map((e) => e.id)).toEqual(["gone"]);
    expect(diff.changed.map((c) => [c.id, c.kinds])).toEqual([["move", ["moved"]]]);
    expect(diff.unchanged).toBe(1);
  });

  test("isDeleted elements count as absent", () => {
    const diff = diffScenes(scene(rect("a")), scene(rect("a", { isDeleted: true }), rect("b", { isDeleted: true })));
    expect(diff.removed.map((e) => e.id)).toEqual(["a"]);
    expect(diff.added).toEqual([]);
  });

  test("re-saving an identical scene is an empty diff", () => {
    const a = scene(rect("a"), text("t", "hi"));
    const b = scene(rect("a", { version: 3, versionNonce: 99 }), text("t", "hi", { updated: 5 }));
    expect(isEmptyDiff(diffScenes(a, b))).toBe(true);
  });

  test("bound text is folded into its container", () => {
    const box = rect("box", { boundElements: [{ id: "label", type: "text" }] });
    const label = (value, extra = {}) => text("label", value, { containerId: "box", ...extra });

    // Moving the box also moves its label: one entry.
    const moved = diffScenes(scene(box, label("Login")), scene({ ...box, x: 40 }, label("Login", { x: 40 })));
    expect(moved.changed.map((c) => [c.id, c.kinds])).toEqual([["box", ["moved"]]]);

    // Editing only the label shows on the label itself (its container did not change).
    const edited = diffScenes(scene(box, label("Login")), scene(box, label("Sign in")));
    expect(edited.changed.map((c) => [c.id, c.kinds])).toEqual([["label", ["text"]]]);

    // Moving the box and editing its label: one entry with both kinds.
    const both = diffScenes(scene(box, label("Login")), scene({ ...box, x: 40 }, label("Sign in", { x: 40 })));
    expect(both.changed.map((c) => [c.id, c.kinds])).toEqual([["box", ["text", "moved"]]]);

    // Adding or removing a labelled box is one entry, not two.
    expect(diffScenes(scene(), scene(box, label("Login"))).added.map((e) => e.id)).toEqual(["box"]);
    expect(diffScenes(scene(box, label("Login")), scene()).removed.map((e) => e.id)).toEqual(["box"]);
  });

  test("accepts element arrays and tolerates junk", () => {
    expect(diffScenes([rect("a")], [rect("a"), null, { nope: 1 }]).unchanged).toBe(1);
    expect(diffScenes(undefined, { elements: "x" })).toEqual({ added: [], removed: [], changed: [], unchanged: 0 });
  });
});

describe("labels and summaries", () => {
  test("elementLabel uses text, bound labels and frame names", () => {
    const byId = liveElements(scene(text("label", "Checkout flow that is definitely longer than forty characters")));
    expect(elementLabel(text("t", "Hello"))).toBe('Text "Hello"');
    expect(elementLabel(rect("r", { boundElements: [{ id: "label", type: "text" }] }), byId)).toBe('Rectangle "Checkout flow that is definitely longer…"');
    expect(elementLabel(rect("r"))).toBe("Rectangle");
    expect(elementLabel({ id: "f", type: "frame", name: "Sprint 3" })).toBe('Frame "Sprint 3"');
    expect(elementLabel({ id: "x", type: "custom-thing" })).toBe("custom-thing");
  });

  test("describeKinds reads naturally", () => {
    expect(describeKinds(["moved"])).toBe("Moved");
    expect(describeKinds(["text", "moved", "style"])).toBe("Edited text, moved and restyled");
  });

  test("summarizeDiff lists added, changed then removed", () => {
    const before = scene(rect("a"), text("t", "old"));
    const after = scene(rect("a", { x: 5 }), rect("b"));
    expect(summarizeDiff(diffScenes(before, after), before, after)).toEqual([
      { id: "b", status: "added", label: "Rectangle", detail: "Added" },
      { id: "a", status: "changed", label: "Rectangle", detail: "Moved" },
      { id: "t", status: "removed", label: 'Text "old"', detail: "Removed" },
    ]);
  });
});

describe("elementBounds", () => {
  test("rectangles, rotation and line points", () => {
    expect(elementBounds(rect("a", { x: 10, y: 20 }))).toEqual({ x: 10, y: 20, width: 100, height: 50 });
    const rotated = elementBounds(rect("a", { width: 100, height: 100, angle: Math.PI / 4 }));
    expect(rotated.width).toBeCloseTo(141.42, 1);
    expect(rotated.x).toBeCloseTo(50 - 70.71, 1);
    expect(elementBounds({ type: "arrow", x: 100, y: 100, points: [[0, 0], [-30, 40], [50, 10]] })).toEqual({ x: 70, y: 100, width: 80, height: 40 });
    expect(elementBounds({ type: "line", x: 0, y: 0, points: [[0, 0], [0, 0]] })).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });
});

test("sceneFingerprint changes when content changes and ignores deleted elements", () => {
  const base = [rect("a", { version: 2 }), rect("b", { version: 3 })];
  expect(sceneFingerprint(base)).toBe("2:5");
  expect(sceneFingerprint([...base, rect("c", { isDeleted: true, version: 9 })])).toBe("2:5");
  expect(sceneFingerprint([rect("a", { version: 3 }), rect("b", { version: 3 })])).not.toBe(sceneFingerprint(base));
});
