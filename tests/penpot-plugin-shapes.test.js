import { describe, expect, test } from "bun:test";
import { applyChanges, summarizePage, PREVIEW_NAME } from "../src/penpot-plugin/shapes.js";

const ROOT = "00000000-0000-0000-0000-000000000000";

// In-memory fake of the Penpot Plugin API objects the spike confirmed (absolute x/y, string font fields, `align`, flex).
function makeFake(initial = []) {
  const shapes = new Map();
  const calls = [];
  let counter = 0;
  const root = { id: ROOT, appendChild() {} };
  const make = (type, props = {}) => {
    const shape = {
      id: props.id || `p${++counter}`, type, name: type, x: 0, y: 0, width: 100, height: 100, opacity: 1,
      fills: [], strokes: [], parent: root, borderRadius: 0,
      resize(w, h) { this.width = w; this.height = h; },
      appendChild(child) { child.parent = this; },
      remove() { shapes.delete(this.id); },
      ...props,
    };
    if (type === "board") {
      // Like Penpot: moving a board moves its children.
      for (const axis of ["x", "y"]) {
        let value = shape[axis];
        Object.defineProperty(shape, axis, {
          get: () => value,
          set: (next) => {
            const delta = next - value;
            value = next;
            for (const child of shapes.values()) if (child.parent === shape) child[axis] += delta;
          },
        });
      }
    }
    if (type === "board") shape.addFlexLayout = function () { this.flex = { dir: "row", rowGap: 0, columnGap: 0 }; return this.flex; };
    shapes.set(shape.id, shape);
    return shape;
  };
  const byId = (id) => shapes.get(id) || null;
  for (const item of initial) make(item.type, { ...item, parent: item.parent ? byId(item.parent) : root });
  const penpot = {
    root,
    history: { undoBlockBegin() { calls.push("begin"); return Symbol("block"); }, undoBlockFinish() { calls.push("finish"); } },
    currentPage: { findShapes: () => [...shapes.values()], getShapeById: byId },
    createBoard: () => make("board"),
    createRectangle: () => make("rectangle"),
    createEllipse: () => make("ellipse"),
    createText: (text) => make("text", { characters: text, fontSize: "14", fontWeight: "400", align: "left" }),
  };
  return { penpot, shapes, calls };
}

describe("summarizePage", () => {
  test("returns absolute geometry and parent ids", () => {
    const { penpot } = makeFake([
      { id: "b", type: "board", name: "Card", x: 10.4, y: 20, width: 300, height: 200, fills: [{ fillColor: "#ffffff" }] },
      { id: "r", type: "rectangle", x: 30, y: 40, width: 50, height: 60, parent: "b", borderRadius: 8, strokes: [{ strokeColor: "#000000", strokeWidth: 2 }] },
      { id: "t", type: "text", characters: "Hi", fontSize: "16", fontWeight: "700", align: "center", fills: [{ fillColor: "#111111" }], parent: "b" },
      { id: "p", type: "path" },
    ]);
    const summary = summarizePage(penpot);
    expect(summary.map((s) => s.id)).toEqual(["b", "r", "t"]);
    expect(summary[0]).toMatchObject({ type: "board", x: 10, y: 20, width: 300, height: 200, fill: "#ffffff" });
    expect(summary[0].parentId).toBeUndefined();
    expect(summary[1]).toMatchObject({ type: "rect", parentId: "b", x: 30, y: 40, radius: 8, stroke: "#000000", strokeWidth: 2 });
    expect(summary[2]).toMatchObject({ type: "text", text: "Hi", fontSize: 16, fontWeight: "700", textAlign: "center", textColor: "#111111" });
  });

  test("skips the preview group and its children", () => {
    const { penpot } = makeFake([
      { id: "g", type: "group", name: PREVIEW_NAME },
      { id: "c", type: "rectangle", parent: "g" },
      { id: "k", type: "rectangle" },
    ]);
    expect(summarizePage(penpot).map((s) => s.id)).toEqual(["k"]);
  });
});

describe("applyChanges", () => {
  test("creates a board then its children inside it", () => {
    const { penpot, shapes } = makeFake();
    const { created, skipped } = applyChanges(penpot, {
      add: [
        { type: "rect", id: "r1", x: 120, y: 130, width: 40, height: 30, parentId: "b1", fill: "#ff0000", radius: 4 },
        { type: "text", id: "t1", x: 125, y: 135, width: 80, height: 20, parentId: "b1", text: "Hello", fontSize: 18, fontWeight: "700", textAlign: "center", textColor: "#222222" },
        { type: "board", id: "b1", x: 100, y: 100, width: 300, height: 200, fill: "#eeeeee" },
      ],
    }, []);
    expect(skipped).toEqual([]);
    const board = shapes.get(created.b1);
    const rect = shapes.get(created.r1);
    const text = shapes.get(created.t1);
    expect(board.type).toBe("board");
    expect(rect.parent).toBe(board);
    expect(text.parent).toBe(board);
    expect(rect).toMatchObject({ x: 120, y: 130, width: 40, height: 30, borderRadius: 4 });
    expect(rect.fills[0].fillColor).toBe("#ff0000");
    expect(text).toMatchObject({ characters: "Hello", fontSize: "18", fontWeight: "700", align: "center" });
    expect(text.fills[0].fillColor).toBe("#222222");
  });

  test("runs inside one undo block", () => {
    const { penpot, calls } = makeFake();
    applyChanges(penpot, { add: [{ type: "ellipse", id: "e", x: 0, y: 0, width: 5, height: 5 }] }, []);
    expect(calls).toEqual(["begin", "finish"]);
    const failing = makeFake();
    expect(() => applyChanges(failing.penpot, { add: [{ type: "text", id: "x", x: 0, y: 0, width: 1, height: 1, text: "a" }], update: [null] }, [])).toThrow();
    expect(failing.calls).toEqual(["begin", "finish"]);
  });

  test("skips shapes changed since the summary", () => {
    const { penpot, shapes } = makeFake([
      { id: "a", type: "rectangle", x: 10, y: 10, width: 50, height: 50 },
      { id: "b", type: "rectangle", x: 0, y: 0, width: 50, height: 50 },
      { id: "c", type: "rectangle", x: 0, y: 0, width: 50, height: 50 },
    ]);
    const basis = summarizePage(penpot);
    shapes.get("a").x = 99; // moved by the user meanwhile
    shapes.delete("c"); // and removed
    const { skipped } = applyChanges(penpot, { update: [{ id: "a", width: 70 }, { id: "b", width: 70 }, { id: "c", width: 9 }], delete: [] }, basis);
    expect(skipped).toEqual(["a", "c"]);
    expect(shapes.get("a").width).toBe(50);
    expect(shapes.get("b").width).toBe(70);
  });

  test("moving a board does not make its updated or deleted children look stale", () => {
    const { penpot, shapes } = makeFake([
      { id: "B", type: "board", x: 0, y: 0, width: 300, height: 300 },
      { id: "C", type: "rectangle", x: 10, y: 10, width: 50, height: 50, parent: "B" },
      { id: "D", type: "rectangle", x: 20, y: 20, width: 50, height: 50, parent: "B" },
    ]);
    const basis = summarizePage(penpot);
    const { skipped } = applyChanges(penpot, { update: [{ id: "B", x: 100, y: 100 }, { id: "C", width: 70 }], delete: ["D"] }, basis);
    expect(skipped).toEqual([]);
    expect(shapes.get("B").x).toBe(100);
    expect(shapes.get("C").width).toBe(70);
    expect(shapes.has("D")).toBe(false);
  });

  test("deletes unchanged shapes and never touches the preview group", () => {
    const { penpot, shapes } = makeFake([
      { id: "d", type: "rectangle" },
      { id: "g", type: "group", name: PREVIEW_NAME },
      { id: "c", type: "rectangle", parent: "g" },
    ]);
    const basis = [{ id: "d", type: "rect", x: 0, y: 0, width: 100, height: 100 }, { id: "c", type: "rect", x: 0, y: 0, width: 100, height: 100 }];
    const { skipped } = applyChanges(penpot, { update: [{ id: "c", x: 5 }], delete: ["d", "c"] }, basis);
    expect(skipped).toEqual(["c"]);
    expect(shapes.has("d")).toBe(false);
    expect(shapes.get("c").x).toBe(0);
  });

  test("sets flex layout on boards", () => {
    const { penpot, shapes } = makeFake();
    const { created } = applyChanges(penpot, {
      add: [{ type: "board", id: "b", x: 0, y: 0, width: 200, height: 100, layout: { direction: "column", gap: 12, padding: 8, alignItems: "center", justifyContent: "space-between" } }],
    }, []);
    expect(shapes.get(created.b).flex).toMatchObject({
      dir: "column", rowGap: 12, columnGap: 12, topPadding: 8, rightPadding: 8, bottomPadding: 8, leftPadding: 8, alignItems: "center", justifyContent: "space-between",
    });
  });
});
