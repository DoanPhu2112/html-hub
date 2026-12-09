import { describe, expect, test } from "bun:test";
import { applyChanges, buildPreview, cleanupPreviews, decodeBase64, encodeBase64, handleMessage, handleRequest, MAX_EXPORT_PNG_BYTES, removePreview, summarizePage, PREVIEW_NAME } from "../src/penpot-plugin/shapes.js";

const ROOT = "00000000-0000-0000-0000-000000000000";

// In-memory fake of the Penpot Plugin API objects the spike confirmed (absolute x/y, string font fields, `align`, flex).
function makeFake(initial = [], { dropWrites = false } = {}) {
  const shapes = new Map();
  const calls = [];
  let counter = 0;
  const root = { id: ROOT, appendChild() {} };
  const make = (type, props = {}) => {
    const shape = {
      id: props.id || `p${++counter}`, type, name: type, x: 0, y: 0, width: 100, height: 100, opacity: 1,
      fills: [], strokes: [], parent: root, borderRadius: 0,
      resize(w, h) { this.width = w; this.height = h; },
      // Like Penpot 2.19: appendChild puts the child at the BOTTOM of the stack (z: bottom → top).
      appendChild(child) { child.parent = this; (this.kids ||= []).push(child.id); (this.z ||= []).unshift(child.id); },
      bringToFront() {
        const z = this.parent && this.parent.z;
        if (!z) return;
        z.splice(z.indexOf(this.id), 1);
        z.push(this.id);
        this.frontCalls = (this.frontCalls || 0) + 1;
      },
      remove() {
        shapes.delete(this.id);
        for (const child of [...shapes.values()]) if (child.parent === this) child.remove();
      },
      setPluginData(key, value) { this.data = { ...this.data, [key]: value }; },
      getPluginData(key) { return (this.data && this.data[key]) || ""; },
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
    if (dropWrites) {
      // Like Penpot when the plugin is not in the page-start plugin list: writes are silently ignored.
      for (const key of ["name", "x", "y"]) {
        const value = shape[key];
        Object.defineProperty(shape, key, { get: () => value, set: () => {} });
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
    currentPage: {
      findShapes: () => [...shapes.values()], getShapeById: byId,
      setPluginData(key, value) { this.data = { ...this.data, [key]: value }; },
      getPluginData(key) { return (this.data && this.data[key]) || ""; },
    },
    group(members) {
      const group = make("group");
      for (const member of members) member.parent = group;
      return group;
    },
    createBoard: () => make("board"),
    createRectangle: () => make("rectangle"),
    createEllipse: () => make("ellipse"),
    createText: (text) => make("text", { characters: text, fontSize: "14", fontWeight: "400", align: "left" }),
    uploads: [],
    async uploadMediaData(name, data, mimeType) {
      this.uploads.push({ name, data: [...data], mimeType });
      return { id: `media-${this.uploads.length}`, name, width: 4, height: 3, mtype: mimeType };
    },
  };
  return { penpot, shapes, calls };
}

describe("applyChanges moving a shape to the page", () => {
  test("reports shapes that Penpot's root.appendChild could not move out of their board", () => {
    const { penpot } = makeFake([
      { id: "b", type: "board", x: 0, y: 0 },
      { id: "r", type: "rectangle", x: 10, y: 10, width: 20, height: 20, parent: "b" },
    ]);
    const basis = summarizePage(penpot);
    const { unmoved, skipped } = applyChanges(penpot, { update: [{ id: "r", parentId: "" }] }, basis);
    expect(skipped).toEqual([]);
    expect(unmoved).toEqual(["r"]);
  });
});

describe("summarizePage", () => {
  test("caps text at 2000 characters", () => {
    const { penpot } = makeFake([{ id: "t", type: "text", characters: "x".repeat(5000), fontSize: "14", fontWeight: "400", align: "left" }]);
    expect(summarizePage(penpot)[0].text).toHaveLength(2000);
  });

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

  test("mixed text styles: fontSize and fontWeight read back as \"mixed\" and are left out", () => {
    const { penpot } = makeFake([{ id: "t", type: "text", characters: "Hi", fontSize: "mixed", fontWeight: "mixed", align: "left" }]);
    const [text] = summarizePage(penpot);
    expect(text.fontSize).toBeUndefined();
    expect(text.fontWeight).toBeUndefined();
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

  test("creates children of a flex board in the proposed visual order, whatever order they are listed in", () => {
    const form = (direction, axis) => {
      const { penpot, shapes } = makeFake();
      const kid = (id, at) => ({ type: "rect", id, name: id, parentId: "b", x: 0, y: 0, width: 50, height: 20, [axis]: at });
      const { created } = applyChanges(penpot, {
        add: [{ type: "board", id: "b", x: 0, y: 0, width: 300, height: 300, layout: { direction } }, kid("button", 200), kid("title", 0), kid("field", 100)],
      }, []);
      return shapes.get(created.b).kids.map((id) => shapes.get(id).name);
    };
    expect(form("column", "y")).toEqual(["title", "field", "button"]);
    expect(form("row", "x")).toEqual(["title", "field", "button"]);
    expect(form("column-reverse", "y")).toEqual(["button", "field", "title"]);
  });

  test("keeps the listed order for boards without a flex layout", () => {
    const { penpot, shapes } = makeFake();
    const { created } = applyChanges(penpot, {
      add: [{ type: "board", id: "b", x: 0, y: 0, width: 300, height: 300 },
        { type: "rect", id: "z", name: "z", parentId: "b", x: 0, y: 200, width: 5, height: 5 },
        { type: "rect", id: "a", name: "a", parentId: "b", x: 0, y: 0, width: 5, height: 5 }],
    }, []);
    expect(shapes.get(created.b).kids.map((id) => shapes.get(id).name)).toEqual(["z", "a"]);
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

const PREVIEW_PAGE = [
  { id: "b", type: "board", name: "Card", x: 0, y: 0, width: 300, height: 200, fills: [{ fillColor: "#ffffff" }] },
  { id: "r", type: "rectangle", x: 10, y: 10, width: 50, height: 50, parent: "b", fills: [{ fillColor: "#ff0000" }] },
  { id: "d", type: "rectangle", x: 100, y: 120, width: 40, height: 30, parent: "b", fills: [{ fillColor: "#00ff00" }] },
];
const PREVIEW_CHANGES = {
  add: [
    { id: "n1", type: "board", x: 400, y: 0, width: 120, height: 80, fill: "#eeeeee" },
    { id: "n2", type: "text", parentId: "n1", x: 410, y: 10, width: 100, height: 20, text: "Hello" },
  ],
  update: [{ id: "r", x: 20, fill: "#0000ff" }],
  delete: ["d"],
};
const snapshot = (shapes) => JSON.stringify([...shapes.values()].map((s) => ({ ...s, parent: s.parent && s.parent.id })));
const summaryOf = (penpot) => summarizePage(penpot);

describe("buildPreview", () => {
  test("adds one locked group and never changes existing shapes", () => {
    const { penpot, shapes } = makeFake(PREVIEW_PAGE);
    const before = snapshot(shapes);
    const groupId = buildPreview(penpot, PREVIEW_CHANGES, "m1");
    const group = shapes.get(groupId);
    expect(group).toMatchObject({ type: "group", name: PREVIEW_NAME, blocked: true });
    expect(group.getPluginData("html-hub:preview")).toBe("m1");
    const kept = new Map([...shapes].filter(([id]) => ["b", "r", "d"].includes(id)));
    expect(snapshot(kept)).toBe(before);
    expect([...shapes.values()].filter((s) => s.type === "group")).toHaveLength(1);
  });

  test("shows new shapes, 0.5 opacity copies of updates and red outlines for deletions", () => {
    const { penpot, shapes } = makeFake(PREVIEW_PAGE);
    const groupId = buildPreview(penpot, PREVIEW_CHANGES, "m1");
    const group = shapes.get(groupId);
    const inside = (shape) => { for (let p = shape.parent; p; p = p.parent) if (p === group) return true; return false; };
    const members = [...shapes.values()].filter(inside);
    const text = members.find((s) => s.type === "text");
    expect(text.parent.type).toBe("board");
    const copy = members.find((s) => s.opacity === 0.5);
    expect(copy).toMatchObject({ type: "rectangle", x: 20, y: 10, width: 50, height: 50 });
    expect(copy.fills[0].fillColor).toBe("#0000ff");
    const outline = members.find((s) => s.strokes[0] && s.strokes[0].strokeColor === "#e03131");
    expect(outline).toMatchObject({ x: 100, y: 120, width: 40, height: 30 });
    expect(outline.strokes[0].strokeWidth).toBe(2);
    expect(outline.fills).toEqual([]);
  });

  test("summarizePage ignores the preview", () => {
    const { penpot } = makeFake(PREVIEW_PAGE);
    const before = summaryOf(penpot);
    buildPreview(penpot, PREVIEW_CHANGES, "m1");
    expect(summaryOf(penpot)).toEqual(before);
  });

  test("refuses an empty preview", () => {
    const { penpot } = makeFake(PREVIEW_PAGE);
    expect(() => buildPreview(penpot, { add: [], update: [], delete: [] }, "m1")).toThrow();
  });
});

describe("removePreview and cleanupPreviews", () => {
  test("removePreview leaves the page as before buildPreview", () => {
    const { penpot, shapes } = makeFake(PREVIEW_PAGE);
    const before = snapshot(shapes);
    removePreview(penpot, buildPreview(penpot, PREVIEW_CHANGES, "m1"));
    expect(snapshot(shapes)).toBe(before);
  });

  test("removePreview ignores ids that are not a preview group", () => {
    const { penpot, shapes } = makeFake(PREVIEW_PAGE);
    removePreview(penpot, "b");
    removePreview(penpot, "missing");
    expect(shapes.has("b")).toBe(true);
  });

  test("cleanupPreviews removes groups whose message is not open", () => {
    const { penpot, shapes } = makeFake(PREVIEW_PAGE);
    const one = buildPreview(penpot, PREVIEW_CHANGES, "m1");
    const two = buildPreview(penpot, PREVIEW_CHANGES, "m2");
    expect(cleanupPreviews(penpot, ["m2"])).toEqual({ removed: ["m1"], kept: ["m2"] });
    expect(shapes.has(one)).toBe(false);
    expect(shapes.has(two)).toBe(true);
    expect(shapes.has("b")).toBe(true);
    expect(cleanupPreviews(penpot, [])).toEqual({ removed: ["m2"], kept: [] });
    expect([...shapes.values()].some((s) => s.type === "group")).toBe(false);
  });
});

describe("handleRequest", () => {
  test("summary, preview, apply (removes the preview first) and discard", () => {
    const { penpot, shapes } = makeFake(PREVIEW_PAGE);
    const state = {};
    const summary = handleRequest(penpot, { type: "summary-request" }, state);
    expect(summary.map((s) => s.id)).toEqual(["b", "r", "d"]);
    const groupId = handleRequest(penpot, { type: "preview", changes: PREVIEW_CHANGES, messageId: "m1" }, state);
    const result = handleRequest(penpot, { type: "apply", changes: PREVIEW_CHANGES, groupId }, state);
    expect(shapes.has(groupId)).toBe(false);
    expect(Object.keys(result.created).sort()).toEqual(["n1", "n2"]);
    expect(result.skipped).toEqual([]);
    expect(shapes.has("d")).toBe(false);
    const second = handleRequest(penpot, { type: "preview", changes: { add: [{ id: "x", type: "rect", x: 0, y: 0, width: 5, height: 5 }] }, messageId: "m2" }, state);
    handleRequest(penpot, { type: "discard", groupId: second }, state);
    expect(shapes.has(second)).toBe(false);
    expect(handleRequest(penpot, { type: "cleanup", keep: [] }, state)).toEqual({ removed: [], kept: [] });
  });

  test("apply is idempotent: a second apply of the same group (double click, lost reply) adds nothing", () => {
    const { penpot, shapes } = makeFake(PREVIEW_PAGE);
    const state = {};
    handleRequest(penpot, { type: "summary-request" }, state);
    const groupId = handleRequest(penpot, { type: "preview", changes: PREVIEW_CHANGES, messageId: "m1" }, state);
    handleRequest(penpot, { type: "apply", changes: PREVIEW_CHANGES, groupId }, state);
    const after = snapshot(shapes);
    expect(handleRequest(penpot, { type: "apply", changes: PREVIEW_CHANGES, groupId }, state)).toEqual({ alreadyApplied: true });
    expect(snapshot(shapes)).toBe(after);
    // A restarted plugin (fresh state) still knows: the applied group ids are kept on the page.
    expect(handleRequest(penpot, { type: "apply", changes: PREVIEW_CHANGES, groupId }, {})).toEqual({ alreadyApplied: true });
    expect(snapshot(shapes)).toBe(after);
  });

  test("apply of a group that is not a live preview (never applied) is refused and changes nothing", () => {
    const { penpot, shapes } = makeFake(PREVIEW_PAGE);
    const state = {};
    handleRequest(penpot, { type: "summary-request" }, state);
    const before = snapshot(shapes);
    expect(() => handleRequest(penpot, { type: "apply", changes: PREVIEW_CHANGES, groupId: "missing" }, state)).toThrow(/no longer on the page/);
    expect(() => handleRequest(penpot, { type: "apply", changes: PREVIEW_CHANGES, groupId: "b" }, state)).toThrow(/no longer on the page/);
    expect(snapshot(shapes)).toBe(before);
  });

  test("unknown types throw", () => {
    expect(() => handleRequest(makeFake().penpot, { type: "nope" }, {})).toThrow("Unknown request: nope");
  });
});

describe("failed previews", () => {
  test("a failure while building removes every shape it created", () => {
    const { penpot, shapes } = makeFake(PREVIEW_PAGE);
    const before = snapshot(shapes);
    penpot.createText = () => { throw new Error("boom"); };
    expect(() => buildPreview(penpot, PREVIEW_CHANGES, "m1")).toThrow("boom");
    expect(snapshot(shapes)).toBe(before);
  });

  test("a failure in group() removes the created shapes and any group", () => {
    const { penpot, shapes } = makeFake(PREVIEW_PAGE);
    const before = snapshot(shapes);
    const group = penpot.group;
    penpot.group = (members) => { group(members); throw new Error("group failed"); };
    expect(() => buildPreview(penpot, PREVIEW_CHANGES, "m1")).toThrow("group failed");
    expect(snapshot(shapes)).toBe(before);
  });
});

describe("handleMessage", () => {
  test("ignores other files, non-request types and requests for another plugin instance without replying", () => {
    const { penpot } = makeFake(PREVIEW_PAGE);
    const send = (message) => handleMessage(penpot, message, {}, "f1", "me");
    expect(send({ type: "result", requestId: "r", ok: true, fileId: "f1", to: "me" })).toBeNull();
    expect(send({ type: "hello", requestId: "r", fileId: "f1", to: "me" })).toBeNull();
    expect(send({ type: "selection", fileId: "f1", to: "me" })).toBeNull();
    expect(send({ type: "summary-request", requestId: "r", fileId: "f2", to: "me" })).toBeNull();
    expect(send({ type: "summary-request", requestId: "r", fileId: "f1", to: "other-tab" })).toBeNull();
    expect(send({ type: "summary-request", requestId: "r", fileId: "f1" })).toBeNull();
    expect(send(null)).toBeNull();
  });

  test("answers requests addressed to it, errors included", () => {
    const { penpot } = makeFake(PREVIEW_PAGE);
    const ok = handleMessage(penpot, { type: "summary-request", requestId: "r", fileId: "f1", to: "me" }, {}, "f1", "me");
    expect(ok).toMatchObject({ type: "result", requestId: "r", ok: true });
    const bad = handleMessage(penpot, { type: "preview", changes: {}, messageId: "m", requestId: "r2", fileId: "f1", to: "me" }, {}, "f1", "me");
    expect(bad).toMatchObject({ type: "result", requestId: "r2", ok: false });
  });
});

describe("applyChanges when Penpot drops writes", () => {
  const MESSAGE = "Penpot ignored the changes (the AI plugin has no write access yet): reload the design and try again";

  test("applyChanges throws and removes what it created when the fake drops writes", () => {
    const { penpot, shapes } = makeFake([{ id: "a", type: "rectangle", x: 10, y: 10, width: 50, height: 50 }], { dropWrites: true });
    const before = snapshot(shapes);
    const changes = { add: [
      { type: "board", id: "b1", x: 100, y: 100, width: 300, height: 200 },
      { type: "rect", id: "r1", x: 120, y: 130, width: 40, height: 30, parentId: "b1" },
    ] };
    expect(() => applyChanges(penpot, changes, [])).toThrow(MESSAGE);
    expect(snapshot(shapes)).toBe(before);
  });

  test("applyChanges throws before changing anything on an update-only answer when writes are dropped", () => {
    const { penpot, shapes } = makeFake([{ id: "a", type: "rectangle", name: "Box", x: 10, y: 10, width: 50, height: 50 }], { dropWrites: true });
    const basis = summarizePage(penpot);
    const before = snapshot(shapes);
    expect(() => applyChanges(penpot, { update: [{ id: "a", width: 80 }] }, basis)).toThrow(MESSAGE);
    expect(snapshot(shapes)).toBe(before);
  });

  test("applyChanges is unaffected when writes work", () => {
    const { penpot, shapes } = makeFake([{ id: "a", type: "rectangle", name: "Box", x: 10, y: 10, width: 50, height: 50 }]);
    const basis = summarizePage(penpot);
    const result = applyChanges(penpot, { update: [{ id: "a", width: 80 }], add: [{ type: "ellipse", id: "e1", x: 0, y: 0, width: 5, height: 5 }] }, basis);
    expect(result.skipped).toEqual([]);
    expect(shapes.get("a").width).toBe(80);
    expect(shapes.get("a").name).toBe("Box");
    expect(Object.keys(result.created)).toEqual(["e1"]);
  });
});

describe("buildPreview when Penpot drops writes", () => {
  const MESSAGE = "Penpot ignored the changes (the AI plugin has no write access yet): reload the design and try again";
  const CHANGES = { add: [{ type: "rect", id: "r1", x: 120, y: 130, width: 40, height: 30 }] };

  test("buildPreview throws before drawing anything when an existing shape cannot be renamed", () => {
    const { penpot, shapes } = makeFake([{ id: "a", type: "rectangle", name: "Box", x: 10, y: 10, width: 50, height: 50 }], { dropWrites: true });
    const before = snapshot(shapes);
    expect(() => buildPreview(penpot, CHANGES, "m1")).toThrow(MESSAGE);
    expect(snapshot(shapes)).toBe(before);
  });

  test("buildPreview on an empty page throws and removes its first shape when writes are dropped", () => {
    const { penpot, shapes } = makeFake([], { dropWrites: true });
    expect(() => buildPreview(penpot, CHANGES, "m1")).toThrow(MESSAGE);
    expect(shapes.size).toBe(0);
  });

  test("buildPreview leaves names unchanged when writes work", () => {
    const { penpot, shapes } = makeFake([{ id: "a", type: "rectangle", name: "Box", x: 10, y: 10, width: 50, height: 50 }]);
    buildPreview(penpot, CHANGES, "m1");
    expect(shapes.get("a").name).toBe("Box");
  });
});

describe("stacking order", () => {
  const names = (shapes, ids) => ids.map((id) => shapes.get(id).name);

  test("children of a board without layout stack in the listed order: later shapes are on top", () => {
    const { penpot, shapes } = makeFake();
    const { created } = applyChanges(penpot, { add: [
      { type: "board", id: "b", name: "Card", x: 0, y: 0, width: 300, height: 300 },
      { type: "rect", id: "bg", name: "Background", x: 0, y: 0, width: 300, height: 120, parentId: "b" },
      { type: "ellipse", id: "logo", name: "Logo", x: 130, y: 40, width: 40, height: 40, parentId: "b" },
      { type: "text", id: "title", name: "Title", x: 20, y: 90, width: 260, height: 20, parentId: "b", text: "Hello" },
    ] }, []);
    // bottom → top
    expect(names(shapes, shapes.get(created.b).z)).toEqual(["Background", "Logo", "Title"]);
  });

  test("children of a flex board are only appended (Penpot's flow order), never brought to front", () => {
    const { penpot, shapes } = makeFake();
    const { created } = applyChanges(penpot, { add: [
      { type: "board", id: "b", x: 0, y: 0, width: 300, height: 300, layout: { direction: "column", gap: 8 } },
      { type: "rect", id: "r1", x: 0, y: 0, width: 50, height: 20, parentId: "b" },
      { type: "rect", id: "r2", x: 0, y: 30, width: 50, height: 20, parentId: "b" },
    ] }, []);
    expect(shapes.get(created.r1).frontCalls || 0).toBe(0);
    expect(shapes.get(created.r2).frontCalls || 0).toBe(0);
  });

  test("the preview stacks new shapes inside a new board in the listed order too", () => {
    const { penpot, shapes } = makeFake();
    buildPreview(penpot, { add: [
      { type: "board", id: "b", name: "Card", x: 0, y: 0, width: 300, height: 300 },
      { type: "rect", id: "bg", name: "Background", x: 0, y: 0, width: 300, height: 120, parentId: "b" },
      { type: "text", id: "title", name: "Title", x: 20, y: 90, width: 260, height: 20, parentId: "b", text: "Hello" },
    ] }, "m1");
    const board = [...shapes.values()].find((shape) => shape.type === "board" && shape.name === "Card");
    expect(names(shapes, board.z)).toEqual(["Background", "Title"]);
  });
});

describe("images", () => {
  const BYTES = [137, 80, 78, 71, 0, 255, 16, 32];
  const b64 = Buffer.from(BYTES).toString("base64");
  const IMAGE_CHANGES = { add: [
    { type: "board", id: "b", name: "Card", x: 0, y: 0, width: 300, height: 300 },
    { type: "image", id: "logo", imageId: "img_1", name: "Logo", x: 20, y: 20, width: 64, height: 48, parentId: "b", radius: 8 },
  ], update: [], delete: [] };
  const MEDIA = { img_1: { name: "logo.png", mime: "image/png", data: b64 } };
  const request = (penpot, state, type, extra) => handleMessage(penpot, { type, fileId: "F", to: "I", requestId: "r", ...extra }, state, "F", "I");

  test("preview uploads an attached image once and fills a rectangle with it", async () => {
    const { penpot, shapes } = makeFake();
    const state = {};
    const reply = await request(penpot, state, "preview", { changes: IMAGE_CHANGES, messageId: "m1", media: MEDIA });
    expect(reply.ok).toBe(true);
    expect(penpot.uploads).toEqual([{ name: "logo.png", data: BYTES, mimeType: "image/png" }]);
    const image = [...shapes.values()].find((shape) => shape.name === "Logo");
    expect(image.type).toBe("rectangle");
    expect(image.fills).toEqual([{ fillOpacity: 1, fillImage: { id: "media-1", name: "logo.png", width: 4, height: 3, mtype: "image/png" } }]);
    expect(image).toMatchObject({ x: 20, y: 20, width: 64, height: 48, borderRadius: 8 });
  });

  test("apply reuses the uploaded image", async () => {
    const { penpot, shapes } = makeFake();
    const state = {};
    await request(penpot, state, "summary-request", {});
    const preview = await request(penpot, state, "preview", { changes: IMAGE_CHANGES, messageId: "m1", media: MEDIA });
    const applied = await request(penpot, state, "apply", { changes: IMAGE_CHANGES, groupId: preview.data, media: MEDIA });
    expect(applied.ok).toBe(true);
    expect(penpot.uploads.length).toBe(1);
    const image = shapes.get(applied.data.created.logo);
    expect(image.fills[0].fillImage.id).toBe("media-1");
  });

  test("an image add without its picture fails clearly and draws nothing", async () => {
    const { penpot, shapes } = makeFake();
    const before = shapes.size;
    const reply = await request(penpot, {}, "preview", { changes: IMAGE_CHANGES, messageId: "m1" });
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain("img_1");
    expect(shapes.size).toBe(before);
  });
});

describe("MCP plugin requests", () => {
  const send = (penpot, state, type, extra = {}) =>
    handleMessage(penpot, { type, fileId: "F", to: "I", requestId: "r1", ...extra }, state, "F", "I");

  test("encodeBase64 round-trips with decodeBase64", () => {
    const original = new Uint8Array([0, 1, 2, 137, 80, 78, 71, 255, 128, 42]);
    const encoded = encodeBase64(original);
    expect(encoded).toBe(Buffer.from(original).toString("base64"));
    expect([...decodeBase64(encoded)]).toEqual([...original]);
  });

  test("mcp-context and mcp-selection return pages, shapes, and selected subtree", async () => {
    const { penpot, shapes } = makeFake([
      { id: "b1", type: "board", name: "Card", x: 0, y: 0, width: 320, height: 200 },
      { id: "t1", type: "text", name: "Title", characters: "Hello", parent: "b1", x: 16, y: 16, width: 100, height: 24 },
      { id: "r2", type: "rectangle", name: "Other", x: 400, y: 0, width: 100, height: 100 },
    ]);
    penpot.currentPage.id = "pg-1";
    penpot.currentPage.name = "Home";
    penpot.currentFile = { pages: [{ id: "pg-1", name: "Home" }, { id: "pg-2", name: "Settings" }] };
    penpot.selection = [shapes.get("b1")];

    const ctx = await send(penpot, {}, "mcp-context", { maxShapes: 50 });
    expect(ctx.ok).toBe(true);
    expect(ctx.data.activePage).toEqual({ id: "pg-1", name: "Home" });
    expect(ctx.data.pages).toHaveLength(2);
    expect(ctx.data.selectionIds).toEqual(["b1"]);
    expect(ctx.data.shapes.map((s) => s.id)).toEqual(["b1", "t1", "r2"]);

    const sel = await send(penpot, {}, "mcp-selection");
    expect(sel.ok).toBe(true);
    expect(sel.data.selectionIds).toEqual(["b1"]);
    expect(sel.data.selection.map((s) => s.id)).toEqual(["b1", "t1"]);
  });

  test("mcp-export-png exports PNG bytes and enforces empty-page and 4 MB limits", async () => {
    const { penpot, shapes } = makeFake([{ id: "b1", type: "board", name: "Hero", x: 0, y: 0, width: 390, height: 844 }]);
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    shapes.get("b1").export = async () => pngBytes;

    const ok = await send(penpot, {}, "mcp-export-png", { scale: 1.5 });
    expect(ok.ok).toBe(true);
    expect(ok.data.shapeId).toBe("b1");
    expect(ok.data.base64).toBe(Buffer.from(pngBytes).toString("base64"));

    // Oversized export fails cleanly
    shapes.get("b1").export = async () => new Uint8Array(MAX_EXPORT_PNG_BYTES + 1);
    const big = await send(penpot, {}, "mcp-export-png", { shapeId: "b1" });
    expect(big.ok).toBe(false);
    expect(big.error).toContain("4 MB");

    // Empty page fails cleanly
    const empty = makeFake([]);
    const emptyRes = await send(empty.penpot, {}, "mcp-export-png");
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.error).toContain("No board or shape");
  });

  test("mcp-apply edits directly inside an undo block and uploads media", async () => {
    const { penpot, shapes, calls } = makeFake([{ id: "b1", type: "board", name: "Card", x: 0, y: 0, width: 300, height: 200 }]);
    const state = {};
    const png = Buffer.from([137, 80, 78, 71]).toString("base64");
    const res = await send(penpot, state, "mcp-apply", {
      changes: {
        add: [{ type: "image", id: "logo", name: "Logo", imageId: "img_1", parentId: "b1", x: 10, y: 10, width: 48, height: 48 }],
        update: [{ id: "b1", fill: "#faf9f5" }],
        delete: [],
      },
      media: { img_1: { name: "logo.png", mime: "image/png", data: png } },
    });
    expect(res.ok).toBe(true);
    expect(calls).toEqual(["begin", "finish"]);
    expect(penpot.uploads).toHaveLength(1);
    expect(shapes.get(res.data.created.logo).fills[0].fillImage.id).toBe("media-1");
    expect(shapes.get("b1").fills[0].fillColor).toBe("#faf9f5");
  });

  test("mcp-switch-page calls penpot.openPage", async () => {
    const { penpot } = makeFake([]);
    const opened = [];
    penpot.currentFile = { pages: [{ id: "pg-1", name: "Home" }, { id: "pg-2", name: "Flow" }] };
    penpot.openPage = (page) => opened.push(page.id);

    const ok = await send(penpot, {}, "mcp-switch-page", { pageId: "pg-2" });
    expect(ok.ok).toBe(true);
    expect(opened).toEqual(["pg-2"]);
    expect(ok.data.activePage).toEqual({ id: "pg-2", name: "Flow" });

    const missing = await send(penpot, {}, "mcp-switch-page", { pageId: "pg-99" });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("not found");
  });

  test("chunked mcp-apply creates 10 mobile boards with 310 shapes, emits progress, supports cancel/rollback and resume", async () => {
    const { penpot, shapes, calls } = makeFake([]);
    const state = {};
    const add = [];
    for (let b = 0; b < 10; b += 1) {
      add.push({ type: "board", id: `screen_${b}`, name: `Screen ${b + 1}`, x: b * 440, y: 0, width: 390, height: 844, fill: "#ffffff" });
      for (let i = 0; i < 30; i += 1) {
        add.push({ type: "rect", id: `s_${b}_${i}`, name: `Item ${i}`, parentId: `screen_${b}`, x: b * 440 + 16, y: 20 + i * 24, width: 358, height: 20, fill: "#f1f5f9" });
      }
    }
    const progressEvents = [];
    let yields = 0;
    const res = await handleMessage(
      penpot,
      { type: "mcp-apply", fileId: "F", to: "I", requestId: "r-big", operationId: "op_big", batchSize: 25, changes: { add, update: [], delete: [] } },
      state,
      "F",
      "I",
      {
        onProgress: (p) => progressEvents.push(p),
        yieldFn: async () => { yields += 1; },
      },
    );
    expect(res.ok).toBe(true);
    expect(Object.keys(res.data.created)).toHaveLength(310);
    expect(shapes.size).toBe(310);
    expect(yields).toBeGreaterThanOrEqual(12);
    expect(progressEvents.length).toBeGreaterThanOrEqual(12);
    expect(calls).toEqual(["begin", "finish"]);

    // Cancel mid-flight with rollback leaves page untouched
    const fake2 = makeFake([]);
    const state2 = { cancelledOps: new Set() };
    const smallAdd = Array.from({ length: 12 }, (_, i) => ({ type: "rect", id: `k_${i}`, x: i * 10, y: 0, width: 8, height: 8 }));
    const cancelRes = await handleMessage(
      fake2.penpot,
      { type: "mcp-apply", fileId: "F", to: "I", requestId: "r-cancel", operationId: "op_cancel", batchSize: 4, changes: { add: smallAdd, update: [], delete: [] } },
      state2,
      "F",
      "I",
      {
        onProgress: () => { state2.cancelledOps.add("op_cancel"); },
        yieldFn: async () => {},
      },
    );
    expect(cancelRes.ok).toBe(true);
    expect(cancelRes.data.cancelled).toBe(true);
    expect(cancelRes.data.rolledBack).toBe(true);
    expect(fake2.shapes.size).toBe(0);

    // Resume skips tempIds already created and wires child parentId to existing Penpot shape ID
    const fake3 = makeFake([]);
    const state3 = {};
    const firstPart = await handleMessage(
      fake3.penpot,
      { type: "mcp-apply", fileId: "F", to: "I", requestId: "r-p1", changes: { add: [{ type: "board", id: "b_res", name: "B", x: 0, y: 0, width: 300, height: 300 }], update: [], delete: [] } },
      state3,
      "F",
      "I",
      { yieldFn: async () => {} },
    );
    const boardUuid = firstPart.data.created.b_res;
    const resumed = await handleMessage(
      fake3.penpot,
      {
        type: "mcp-apply",
        fileId: "F",
        to: "I",
        requestId: "r-p2",
        resumeTempIdMap: { b_res: boardUuid },
        changes: {
          add: [
            { type: "board", id: "b_res", name: "B", x: 0, y: 0, width: 300, height: 300 },
            { type: "rect", id: "child_1", name: "Child", parentId: "b_res", x: 10, y: 10, width: 50, height: 50 },
          ],
          update: [],
          delete: [],
        },
      },
      state3,
      "F",
      "I",
      { yieldFn: async () => {} },
    );
    expect(resumed.ok).toBe(true);
    expect(fake3.shapes.size).toBe(2); // board was NOT duplicated!
    expect(fake3.shapes.get(resumed.data.created.child_1).parent.id).toBe(boardUuid);
  });

  test("BUG-08: image fills expose complete normalized image metadata in mcp-context, plus SVG vector placement", async () => {
    const { penpot, shapes } = makeFake([{ id: "b1", type: "board", name: "Hero", x: 0, y: 0, width: 390, height: 844 }]);
    penpot.createShapeFromSvg = (svg) => {
      const s = penpot.createRectangle();
      s.type = "svg-raw";
      s._svgSource = svg;
      return s;
    };
    const state = {};
    const png = Buffer.from([137, 80, 78, 71]).toString("base64");
    const applied = await send(penpot, state, "mcp-apply", {
      changes: {
        add: [
          { type: "image", id: "vcb", name: "VCB logo", imageId: "img_vcb", parentId: "b1", x: 20, y: 20, width: 120, height: 40 },
          { type: "image", id: "icon", name: "Star icon", imageId: "img_svg", parentId: "b1", x: 160, y: 20, width: 24, height: 24 },
        ],
        update: [],
        delete: [],
      },
      media: {
        img_vcb: { name: "vcb.png", mime: "image/png", data: png },
        img_svg: { name: "star.svg", mime: "image/svg+xml", svg: '<svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>' },
      },
      imageMeta: {
        img_vcb: { imageId: "img_vcb", sourceUrl: "https://example.com/vcb.png", width: 240, height: 80, mime: "image/png" },
      },
    });
    expect(applied.ok).toBe(true);
    expect(shapes.get(applied.data.created.icon).type).toBe("svg-raw");

    const ctx = await send(penpot, state, "mcp-context", { rich: true });
    expect(ctx.ok).toBe(true);
    const vcb = ctx.data.shapes.find((s) => s.name === "VCB logo");
    expect(vcb.hasImageFill).toBe(true);
    expect(vcb.fills).toEqual([
      expect.objectContaining({
        type: "image",
        imageId: "img_vcb",
        penpotMediaId: "media-1",
        sourceUrl: "https://example.com/vcb.png",
        fit: "cover",
        opacity: 1,
      }),
    ]);

    const used = await send(penpot, state, "mcp-assets-used");
    expect(used.data.imageIds).toContain("img_vcb");
  });

  test("rich context pagination, tree, search, bounds, revision diff, and validated batch screenshot export", async () => {
    const { penpot, shapes } = makeFake([
      { id: "b1", type: "board", name: "Screen 1", x: 0, y: 0, width: 390, height: 844 },
      { id: "t1", type: "text", name: "Title", characters: "Welcome Back", parent: "b1", x: 20, y: 20, width: 200, height: 30 },
      { id: "b2", type: "board", name: "Screen 2", x: 450, y: 0, width: 390, height: 844 },
      { id: "z0", type: "rectangle", name: "Zero", parent: "b2", x: 460, y: 20, width: 0, height: 40 },
    ]);
    const state = {};
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    shapes.get("b1").export = async () => pngBytes;
    shapes.get("b2").export = async () => pngBytes;
    shapes.get("z0").export = async () => pngBytes;

    // Zero-width shape export is rejected before calling export()
    const zeroExport = await send(penpot, state, "mcp-export-png", { shapeId: "z0" });
    expect(zeroExport.ok).toBe(false);
    expect(zeroExport.error).toContain("zero-width");

    // Batch export exports both top-level boards with progress
    const progress = [];
    const batch = await handleMessage(
      penpot,
      { type: "mcp-export-batch", fileId: "F", to: "I", requestId: "r-exp", operationId: "op_exp", format: "jpeg", scale: 0.5 },
      state,
      "F",
      "I",
      { onProgress: (p) => progress.push(p), yieldFn: async () => {} },
    );
    expect(batch.ok).toBe(true);
    expect(batch.data.exports).toHaveLength(2);
    expect(batch.data.exports[0].mimeType).toBe("image/jpeg");
    expect(progress).toHaveLength(2);

    // Pagination & filtering
    const page1 = await send(penpot, state, "mcp-context", { offset: 0, limit: 2 });
    expect(page1.data.shapes).toHaveLength(2);
    expect(page1.data.hasMore).toBe(true);
    const rev1 = page1.data.revision;

    // Search & shape tree & bounds
    const found = await send(penpot, state, "mcp-search", { query: "welcome" });
    expect(found.data.shapes.map((s) => s.id)).toEqual(["t1"]);

    const tree = await send(penpot, state, "mcp-shape-tree", { maxDepth: 2 });
    expect(tree.data.tree.map((n) => n.id)).toEqual(["b1", "b2"]);

    const bounds = await send(penpot, state, "mcp-canvas-bounds");
    expect(bounds.data.empty).toBe(false);
    expect(bounds.data.boards).toHaveLength(2);

    // Mutate and fetch context diff since rev1
    await send(penpot, state, "mcp-apply", {
      changes: { add: [{ type: "rect", id: "new-btn", name: "CTA", parentId: "b1", x: 20, y: 100, width: 120, height: 44 }], update: [], delete: [] },
    });
    const diff = await send(penpot, state, "mcp-context-diff", { sinceRevision: rev1 });
    expect(diff.ok).toBe(true);
    expect(diff.data.added.map((s) => s.name)).toEqual(["CTA"]);
  });

  test("Penpot 2.19.5 quirks: excludes Root Frame (0000...0000) from context/export and resolves shape.component() method", async () => {
    const { penpot, shapes } = makeFake([
      { id: "00000000-0000-0000-0000-000000000000", type: "board", name: "Root Frame", x: 0, y: 0, width: 0.01, height: 0.01 },
    ]);
    const state = {};
    // Page with only Penpot's Root Frame is treated as empty canvas (prevents exporter "http error")
    const ctx = await send(penpot, state, "mcp-context");
    expect(ctx.ok).toBe(true);
    expect(ctx.data.shapes).toEqual([]);
    expect(ctx.data.totalShapes).toBe(0);

    const exp = await send(penpot, state, "mcp-export-png");
    expect(exp.ok).toBe(false);
    expect(exp.error).toContain("empty canvas");

    // Component instance exposing .component() method instead of .componentId property
    const inst = penpot.createBoard();
    inst.name = "Btn Instance";
    inst.component = () => ({ id: "comp-real-1" });
    inst.isComponentInstance = () => true;
    penpot.library = {
      local: {
        id: "lib-1",
        name: "Local",
        components: [{ id: "comp-real-1", name: "Button", path: "UI" }],
      },
      connected: [],
    };
    const compList = await send(penpot, state, "mcp-components-list");
    expect(compList.ok).toBe(true);
    expect(compList.data.components[0].instanceCountOnPage).toBe(1);
    const rich = await send(penpot, state, "mcp-context", { rich: true });
    expect(rich.data.shapes.find((s) => s.id === inst.id).component).toMatchObject({ componentId: "comp-real-1", isInstance: true });
  });
});
