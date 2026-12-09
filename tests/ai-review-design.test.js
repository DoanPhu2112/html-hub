import { describe, expect, test } from "bun:test";
import { contrastRatio, reviewDesignProposal, validateLayout } from "../src/ai-review-design.js";

const board = { id: "screen", type: "board", name: "Login", x: 0, y: 0, width: 400, height: 800 };
const rect = (id, x, y, width, height, extra = {}) => ({ id, type: "rect", name: id, x, y, width, height, parentId: "screen", ...extra });
const none = { add: [], update: [], delete: [] };

describe("reviewDesignProposal", () => {
  test("clean proposal gives no problems", () => {
    const changes = { ...none, add: [rect("a", 20, 20, 100, 40), rect("b", 20, 100, 100, 40)] };
    expect(reviewDesignProposal([board], changes)).toEqual([]);
  });

  test("siblings overlapping in a board", () => {
    const changes = { ...none, add: [rect("a", 20, 20, 100, 40), rect("b", 80, 30, 100, 40)] };
    const issues = reviewDesignProposal([board], changes);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('"a"');
    expect(issues[0]).toContain('"b"');
    expect(issues[0]).toMatch(/overlap/);
  });

  test("a label fully inside a sibling background is not an overlap", () => {
    const changes = { ...none, add: [rect("btn", 20, 20, 200, 48), { ...rect("label", 40, 30, 80, 20), type: "text", text: "Go", fontSize: 14 }] };
    expect(reviewDesignProposal([board], changes)).toEqual([]);
  });

  test("ignored inside flex boards", () => {
    const flex = { ...board, layout: { direction: "column", gap: 8 } };
    const changes = { ...none, add: [rect("a", 20, 20, 100, 40), rect("b", 80, 30, 100, 40)] };
    expect(reviewDesignProposal([flex], changes)).toEqual([]);
  });

  test("shape sticking out of its board", () => {
    const changes = { ...none, add: [rect("wide", 300, 20, 200, 40)] };
    const issues = reviewDesignProposal([board], changes);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('"wide"');
    expect(issues[0]).toContain("Login");
    expect(issues[0]).toMatch(/outside|sticks out/);
  });

  test("text too large for its box", () => {
    const text = { ...rect("title", 20, 20, 60, 24), type: "text", text: "A very long heading", fontSize: 20 };
    const issues = reviewDesignProposal([board], { ...none, add: [text] });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('"title"');
    expect(issues[0]).toMatch(/text/);
  });

  test("new board overlapping another board", () => {
    const other = { id: "home", type: "board", name: "Home", x: 500, y: 0, width: 400, height: 800 };
    const fresh = { id: "settings", type: "board", name: "Settings", x: 700, y: 0, width: 400, height: 800 };
    const issues = reviewDesignProposal([board, other], { ...none, add: [fresh] });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('"settings"');
    expect(issues[0]).toContain("Home");
  });

  test("untouched shapes are not judged, moved ones are, deleted ones vanish", () => {
    const summary = [board, rect("a", 20, 20, 100, 40), rect("b", 60, 30, 100, 40)];
    expect(reviewDesignProposal(summary, none)).toEqual([]);
    expect(reviewDesignProposal(summary, { ...none, update: [{ id: "b", x: 70 }] })).toHaveLength(1);
    expect(reviewDesignProposal(summary, { ...none, update: [{ id: "b", x: 70 }], delete: ["a"] })).toEqual([]);
    expect(reviewDesignProposal(summary, { ...none, update: [{ id: "b", x: 200 }] })).toEqual([]);
  });

  test("extra problems come first and the list is capped", () => {
    const add = Array.from({ length: 30 }, (_, index) => rect(`s${index}`, 20 + index * 5, 20, 100, 40));
    const issues = reviewDesignProposal([board], { ...none, add }, ["update \"x\" was ignored"]);
    expect(issues[0]).toBe('update "x" was ignored');
    expect(issues.length).toBeLessThanOrEqual(20);
  });
});

describe("validateLayout (deterministic UI quality checks)", () => {
  test("detects text overflow, board overflow, unintentional overlaps, low contrast, duplicate layers, zero size, and missing assets", () => {
    const shapes = [
      { id: "b1", type: "board", name: "Home", x: 0, y: 0, width: 390, height: 844, fill: "#ffffff" },
      // Intentional layering: button rect + white text on dark blue button (GOOD contrast, NO overlap error)
      { id: "btn", type: "rect", name: "Primary CTA", parentId: "b1", x: 20, y: 20, width: 200, height: 48, fill: "#0b3d91", radius: 8 },
      { id: "btn-lbl", type: "text", name: "CTA Label", parentId: "b1", x: 40, y: 34, width: 160, height: 20, text: "Continue", fontSize: 14, textColor: "#ffffff" },
      // Low contrast text on white board
      { id: "low-c", type: "text", name: "Muted", parentId: "b1", x: 20, y: 90, width: 200, height: 24, text: "Barely visible", fontSize: 14, textColor: "#e5e5e5" },
      // Text overflow
      { id: "ov-txt", type: "text", name: "Heading", parentId: "b1", x: 20, y: 130, width: 60, height: 20, text: "Way too long title for this narrow box", fontSize: 18, textColor: "#111111" },
      // Board overflow
      { id: "out", type: "rect", name: "WideCard", parentId: "b1", x: 300, y: 200, width: 200, height: 60, fill: "#eeeeee", radius: 9 },
      // Unintentional overlap between two sibling rects
      { id: "c1", type: "rect", name: "Card1", parentId: "b1", x: 20, y: 300, width: 140, height: 80, fill: "#f0f0f0", radius: 8 },
      { id: "c2", type: "rect", name: "Card2", parentId: "b1", x: 100, y: 330, width: 140, height: 80, fill: "#f0f0f0", radius: 8 },
      // Duplicate layer of Card1
      { id: "c1-dup", type: "rect", name: "Card1", parentId: "b1", x: 20, y: 300, width: 140, height: 80, fill: "#f0f0f0", radius: 8 },
      // Zero-size element
      { id: "zero", type: "rect", name: "Empty", parentId: "b1", x: 20, y: 450, width: 0, height: 20 },
      // Missing image asset
      { id: "img-broken", type: "rect", name: "Logo", parentId: "b1", x: 20, y: 500, width: 48, height: 48, imageMeta: { imageId: "img_deleted" }, fills: [] },
    ];

    const report = validateLayout(shapes, { knownAssetIds: ["img_valid"] });
    const types = new Set(report.issues.map((i) => i.type));
    expect(types.has("TEXT_OVERFLOW")).toBe(true);
    expect(types.has("BOARD_OVERFLOW")).toBe(true);
    expect(types.has("UNINTENTIONAL_OVERLAP")).toBe(true);
    expect(types.has("LOW_CONTRAST")).toBe(true);
    expect(types.has("DUPLICATE_LAYER")).toBe(true);
    expect(types.has("ZERO_SIZE")).toBe(true);
    expect(types.has("MISSING_ASSET")).toBe(true);
    expect(types.has("INCONSISTENT_RADIUS")).toBe(true);

    // Button + label must NOT trigger overlap or low contrast
    expect(report.issues.some((i) => i.shapeId === "btn-lbl" && (i.type === "UNINTENTIONAL_OVERLAP" || i.type === "LOW_CONTRAST"))).toBe(false);
    expect(contrastRatio("#000000", "#ffffff")).toBe(21);
  });
});
