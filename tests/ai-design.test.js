import { describe, expect, test } from "bun:test";
import { DESIGN_AI_SCHEMA, DESIGN_AI_SYSTEM_PROMPT, sanitizeDesignSummary, validateDesignChanges } from "../src/ai-design.js";

const LIMITS = {
  maxList: 300, newIdPattern: /^[A-Za-z0-9_-]{1,64}$/, colorPattern: /^(#[0-9a-fA-F]{3,8}|transparent|[a-zA-Z]{3,20})$/,
  coordMax: 100_000, sizeMax: 10_000, textMax: 2000, messageMax: 4000,
  sanitizeFollowUp: (value) => (value && value.question ? { question: value.question, options: value.options || [] } : null),
};
const SUMMARY = [
  { id: "screen", type: "board", x: 0, y: 0, width: 400, height: 800, name: "Login" },
  { id: "title", type: "text", x: 40, y: 40, width: 200, height: 30, text: "Sign in", parentId: "screen" },
  { id: "logo", type: "ellipse", x: 40, y: 100, width: 40, height: 40, parentId: "screen" },
  { id: "grp", type: "group", x: 500, y: 0, width: 100, height: 100 },
];
const answer = (changes) => ({ add: [], update: [], delete: [], message: "ok", followUp: { question: "", options: [] }, ...changes });

describe("sanitizeDesignSummary", () => {
  test("keeps known fields and rounds numbers", () => {
    expect(sanitizeDesignSummary([{ id: "a", type: "rect", x: 1.6, y: 2.2, width: 10.5, height: 4, fill: "#fff", opacity: 0.456, evil: 1 }]))
      .toEqual([{ id: "a", type: "rect", x: 2, y: 2, width: 11, height: 4, fill: "#fff", opacity: 0.46 }]);
  });

  test("keeps text styling, parent ids and board layout", () => {
    const [text, board] = sanitizeDesignSummary([
      { id: "t", type: "text", x: 0, y: 0, width: 10, height: 10, text: "Hi", fontSize: 24, fontWeight: "700", textAlign: "center", textColor: "#111", parentId: "b" },
      { id: "b", type: "board", x: 0, y: 0, width: 10, height: 10, layout: { direction: "column", gap: 8, padding: 16, alignItems: "center", justifyContent: "start", junk: 1 } },
    ]);
    expect(text).toEqual({ id: "t", type: "text", x: 0, y: 0, width: 10, height: 10, text: "Hi", fontSize: 24, fontWeight: "700", textAlign: "center", textColor: "#111", parentId: "b" });
    expect(board.layout).toEqual({ direction: "column", gap: 8, padding: 16, alignItems: "center", justifyContent: "start" });
  });

  test("drops unknown types, duplicate ids and preview shapes", () => {
    const out = sanitizeDesignSummary([
      { id: "a", type: "path", x: 0, y: 0 }, { id: "b", type: "rect", x: 0, y: 0 }, { id: "b", type: "rect", x: 9, y: 9 },
      { id: "c", type: "rect", x: 0, y: 0, preview: true }, "junk", { type: "rect" },
    ]);
    expect(out.map((shape) => shape.id)).toEqual(["b"]);
  });
});

describe("validateDesignChanges", () => {
  test("accepts board/rect/ellipse/text adds with new-board parents", () => {
    const result = validateDesignChanges(answer({
      add: [
        { type: "rect", id: "btn", x: 40, y: 300, width: 320, height: 48, parentId: "card", fill: "#228be6", radius: 8 },
        { type: "board", id: "card", x: 600, y: 0, width: 400, height: 600, name: "Card", layout: { direction: "column", gap: 12, padding: 24, alignItems: "stretch", justifyContent: "start" } },
        { type: "text", id: "label", x: 60, y: 310, width: 280, height: 28, text: "Continue", fontSize: 16, fontWeight: 600, textAlign: "center", textColor: "#fff", parentId: "card" },
        { type: "ellipse", id: "dot", x: 10, y: 10, width: 8, height: 8, parentId: "screen" },
      ],
    }), SUMMARY, LIMITS);
    expect(result.dropped).toEqual([]);
    expect(result.add.map((shape) => shape.id)).toEqual(["card", "btn", "label", "dot"]);
    expect(result.add.find((shape) => shape.id === "label").fontWeight).toBe("600");
  });

  test("drops non-board parents and preview-group ids", () => {
    const result = validateDesignChanges(answer({
      add: [
        { type: "rect", id: "a", x: 0, y: 0, width: 10, height: 10, parentId: "logo" },
        { type: "rect", id: "b", x: 0, y: 0, width: 10, height: 10, parentId: "grp" },
        { type: "rect", id: "c", x: 0, y: 0, width: 10, height: 10 },
      ],
      update: [{ id: "preview-shape", x: 5 }, { id: "logo", parentId: "title" }],
      delete: ["preview-group"],
    }), SUMMARY, LIMITS);
    expect(result.add.map((shape) => shape.id)).toEqual(["c"]);
    expect(result.update).toEqual([]);
    expect(result.delete).toEqual([]);
    expect(result.dropped).toHaveLength(5);
  });

  test("updates change geometry, styles, text and parent", () => {
    const result = validateDesignChanges(answer({
      update: [{ id: "title", text: "Welcome", fontSize: 28, textColor: "#000" }, { id: "logo", parentId: "screen", x: 900, fill: "#fa5252" }],
    }), SUMMARY, LIMITS);
    expect(result.update).toEqual([
      { id: "title", text: "Welcome", fontSize: 28, textColor: "#000" },
      { id: "logo", parentId: "screen", x: 900, fill: "#fa5252" },
    ]);
    expect(result.dropped).toEqual([]);
  });

  test("parentId \"\" (move to the page) is dropped with a reason: Penpot plugins cannot move a shape out of its board", () => {
    const result = validateDesignChanges(answer({
      update: [{ id: "logo", parentId: "", x: 900 }, { id: "title", parentId: "" }],
    }), SUMMARY, LIMITS);
    expect(result.update).toEqual([{ id: "logo", x: 900 }]);
    expect(result.dropped).toEqual([
      'parentId on "logo" was ignored: shapes cannot be moved out of their board to the page',
      'parentId on "title" was ignored: shapes cannot be moved out of their board to the page',
    ]);
  });

  test("caps each list at 300 and rejects duplicate new ids", () => {
    const many = Array.from({ length: 350 }, (_, index) => ({ type: "rect", id: `r${index}`, x: index, y: 0, width: 5, height: 5 }));
    expect(validateDesignChanges(answer({ add: many }), SUMMARY, LIMITS).add).toHaveLength(300);
    const dup = validateDesignChanges(answer({ add: [{ type: "rect", id: "x", x: 0, y: 0, width: 5, height: 5 }, { type: "rect", id: "x", x: 9, y: 0, width: 5, height: 5 }, { type: "rect", id: "logo", x: 0, y: 0, width: 5, height: 5 }] }), SUMMARY, LIMITS);
    expect(dup.add.map((shape) => shape.id)).toEqual(["x"]);
    expect(dup.dropped).toHaveLength(2);
  });

  test("rejects layout on non-boards and unknown flex values", () => {
    const result = validateDesignChanges(answer({
      update: [
        { id: "logo", layout: { direction: "row", gap: 4 } },
        { id: "screen", layout: { direction: "diagonal", gap: 4 } },
        { id: "screen", name: "Login screen" },
      ],
      add: [{ type: "board", id: "nb", x: 0, y: 0, width: 50, height: 50, layout: { direction: "row", alignItems: "middle" } }],
    }), SUMMARY, LIMITS);
    expect(result.update).toEqual([{ id: "screen", name: "Login screen" }]);
    expect(result.add).toEqual([{ type: "board", id: "nb", x: 0, y: 0, width: 50, height: 50 }]);
    expect(result.dropped.length).toBeGreaterThanOrEqual(3);
  });

  test("all-invalid answers are an error; a plain reply is fine", () => {
    expect(validateDesignChanges(answer({ add: [{ type: "path", id: "p" }] }), SUMMARY, LIMITS).error).toBe("all 1 proposed changes were invalid");
    expect(validateDesignChanges(answer({ message: "Which screen?" }), SUMMARY, LIMITS).error).toBeUndefined();
  });
});

describe("design prompt and schema", () => {
  test("DESIGN_AI_SCHEMA has only add/update/delete/message/followUp at the top", () => {
    expect(Object.keys(DESIGN_AI_SCHEMA.properties).sort()).toEqual(["add", "delete", "followUp", "message", "update"]);
    expect(DESIGN_AI_SCHEMA.additionalProperties).toBe(false);
    const addTypes = DESIGN_AI_SCHEMA.properties.add.items.anyOf.flatMap((variant) => variant.properties.type.enum);
    expect(addTypes.sort()).toEqual(["board", "ellipse", "image", "rect", "text"]);
  });

  test("the prompt is about Penpot UI design", () => {
    expect(DESIGN_AI_SYSTEM_PROMPT).toContain("Penpot");
    expect(DESIGN_AI_SYSTEM_PROMPT).toContain("<previous_proposal>");
  });

  test("the prompt does not offer moving shapes to the page (parentId \"\")", () => {
    expect(DESIGN_AI_SYSTEM_PROMPT).not.toContain('"" for the page');
    expect(DESIGN_AI_SYSTEM_PROMPT).not.toMatch(/parentId[^\n]*""/);
  });
});

describe("image adds", () => {
  const WITH_IMAGES = { ...LIMITS, imageIds: ["img_1"] };

  test("accepts an image add that uses an attached image id", () => {
    const result = validateDesignChanges(answer({
      add: [{ type: "image", id: "logo-img", imageId: "img_1", x: 40, y: 100, width: 64, height: 64, parentId: "screen", name: "Logo" }],
    }), SUMMARY, WITH_IMAGES);
    expect(result.dropped).toEqual([]);
    expect(result.add).toEqual([{ type: "image", id: "logo-img", imageId: "img_1", x: 40, y: 100, width: 64, height: 64, parentId: "screen", name: "Logo" }]);
  });

  test("drops an image add whose imageId was not attached", () => {
    const result = validateDesignChanges(answer({
      add: [{ type: "image", id: "x", imageId: "made-up", x: 0, y: 0, width: 10, height: 10 }],
    }), SUMMARY, WITH_IMAGES);
    expect(result.add || []).toEqual([]);
    expect(result.dropped[0]).toContain("imageId");
  });

  test("drops image adds when no image is attached", () => {
    const result = validateDesignChanges(answer({
      add: [{ type: "image", id: "x", imageId: "img_1", x: 0, y: 0, width: 10, height: 10 }],
    }), SUMMARY, LIMITS);
    expect(result.add || []).toEqual([]);
    expect(result.dropped[0]).toContain("imageId");
  });

  test("the prompt explains attached images and still forbids invented ones", () => {
    expect(DESIGN_AI_SYSTEM_PROMPT).toContain("<images>");
    expect(DESIGN_AI_SYSTEM_PROMPT).toContain('"image"');
    expect(DESIGN_AI_SYSTEM_PROMPT).toContain("imageId");
  });
});
