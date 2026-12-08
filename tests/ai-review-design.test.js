import { describe, expect, test } from "bun:test";
import { reviewDesignProposal } from "../src/ai-review-design.js";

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
