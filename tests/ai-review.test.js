import { describe, expect, test } from "bun:test";
import { reviewProposal } from "../src/ai-review.js";

// Point Service -> Reward Service on one row, PostgreSQL below between them.
const SUMMARY = [
  { id: "point", type: "rectangle", x: 0, y: 0, width: 200, height: 80 },
  { id: "point-label", type: "text", x: 40, y: 28, width: 120, height: 25, text: "Point Service", containerId: "point" },
  { id: "reward", type: "rectangle", x: 400, y: 0, width: 200, height: 80 },
  { id: "db", type: "ellipse", x: 200, y: 200, width: 200, height: 80 },
  { id: "link", type: "arrow", x: 208, y: 40, width: 184, height: 0, startId: "point", endId: "reward" },
  { id: "note", type: "text", x: 0, y: 400, width: 60, height: 25, text: "note" },
];
const review = (changes, extra) => reviewProposal(SUMMARY, { add: [], update: [], delete: [], ...changes }, extra);
const box = (id, x, y, extra = {}) => ({ type: "rectangle", id, x, y, width: 160, height: 80, ...extra });

describe("reviewProposal", () => {
  test("a clean proposal has no problems; pre-existing layout is never judged", () => {
    // The user's own Point/Reward/db are closer than 60 px diagonally; that is not reported.
    expect(review({ add: [box("kafka", 700, 0, { label: "Kafka" }), { type: "arrow", id: "a1", startId: "reward", endId: "kafka" }] })).toEqual([]);
    expect(review({})).toEqual([]);
  });

  test("overlaps and crowding involving new or moved shapes", () => {
    expect(review({ add: [box("kafka", 500, 40)] })).toEqual(['"kafka" overlaps "reward" by 100×40 px']);
    expect(review({ add: [box("kafka", 630, 0)] })).toEqual(['"kafka" is only 30 px from "reward" (keep at least 60 px)']);
    expect(review({ update: [{ id: "reward", x: 150 }] })[0]).toBe('"reward" overlaps "point" (Point Service) by 50×80 px');
  });

  test("free text on a shape should be its label", () => {
    expect(review({ add: [{ type: "text", id: "t", x: 420, y: 20, text: "Reward" }] })).toEqual([
      'text "t" (Reward) sits on top of "reward"; make it that shape\'s label instead',
    ]);
  });

  test("labels that do not fit", () => {
    const [issue] = review({ add: [box("svc", 700, 0, { width: 120, label: "Notification Service Gateway" })] });
    expect(issue).toMatch(/^the label of "svc" \(Notification Service Gateway\) needs about \d+×\d+ px but the rectangle is 120×80 px$/);
    // Renaming an existing shape is checked too.
    expect(review({ update: [{ id: "point", text: "A very long service name that will not fit" }] })[0]).toMatch(/^the label of "point"/);
    expect(review({ add: [box("ok", 700, 0, { label: "Kafka" })] })).toEqual([]);
  });

  test("arrows that cross another element", () => {
    // Passes the corner of PostgreSQL's bounding box but not the ellipse itself.
    const added = { add: [box("cache", 200, 400, { label: "Cache" }), { type: "arrow", id: "a1", startId: "point", endId: "cache" }] };
    expect(review(added)).toEqual([]);
    // From Point straight through PostgreSQL to a box on the far side.
    const through = review({ add: [box("far", 440, 420), { type: "arrow", id: "a2", startId: "point", endId: "far" }] });
    expect(through).toEqual(['arrow "a2" from "point" (Point Service) to "far" crosses "db"']);
    // Existing arrows are re-checked when one of their shapes moves.
    expect(review({ update: [{ id: "reward", x: 400, y: 400 }] })).toContainEqual('arrow "link" from "point" (Point Service) to "reward" crosses "db"');
  });

  test("re-adding an existing element", () => {
    expect(review({ add: [box("point2", 700, 0, { label: "point  service" })] })).toEqual([
      'new "point2" (point service) repeats the existing "point" (Point Service); reuse or update the existing element',
    ]);
  });

  test("frames are regions, never overlaps or obstacles", () => {
    // A big existing frame around everything; a new box inside it, far from the other shapes.
    const withFrame = [...SUMMARY, { id: "zone", type: "frame", x: -50, y: -50, width: 1100, height: 600, name: "Zone" }];
    const changes = { add: [box("inside", 800, 300), { type: "arrow", id: "a9", startId: "point", endId: "inside" }], update: [], delete: [] };
    expect(reviewProposal(withFrame, changes)).toEqual([]);
  });

  test("a new frame must not overlap another frame", () => {
    const withFrame = [...SUMMARY, { id: "all", type: "frame", x: -24, y: -24, width: 648, height: 328, name: "Loyalty" }];
    const grouping = { add: [{ type: "frame", id: "services", name: "Services", children: ["point", "reward"] }], update: [], delete: [] };
    expect(reviewProposal(withFrame, grouping)).toEqual([
      'new frame "services" (Services) overlaps frame "all" (Loyalty); frames must not overlap: move elements apart, or delete or reuse the other frame',
    ]);
    expect(reviewProposal(withFrame, { ...grouping, delete: ["all"] })).toEqual([]);
  });

  test("deleted elements are gone from the preview; earlier problems come first; the list is capped", () => {
    expect(review({ delete: ["reward"], add: [box("kafka", 500, 40)] })).toEqual([]);
    expect(review({}, ["update \"x\" was ignored"])).toEqual(["update \"x\" was ignored"]);
    const crowd = Array.from({ length: 30 }, (_, i) => box(`b${i}`, 1000, 1000 + i * 10));
    expect(review({ add: crowd })).toHaveLength(20);
  });
});
