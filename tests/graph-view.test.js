import { expect, test } from "bun:test";
import {
  NODE_H, NODE_W, UNTAGGED, boxAnchor, computeFrames, edgeGeometry, layoutGraph, matchesTagFilter, mergePositions, primaryTag, rankNodes, routeEdge,
} from "../public/graph-view.js";

const node = (id, extra = {}) => ({ id, title: id, createdAt: id, tags: [], ...extra });
const link = (fromId, toId) => ({ fromId, toId });

test("rankNodes puts content that came first on the left and survives cycles", () => {
  const rank = rankNodes(["note", "diagram", "sequence", "solo"], [link("note", "diagram"), link("diagram", "sequence"), link("note", "sequence")]);
  expect(Object.fromEntries(rank)).toEqual({ note: 0, diagram: 1, sequence: 2, solo: 0 });

  const cyclic = rankNodes(["a", "b", "c"], [link("a", "b"), link("b", "c"), link("c", "a")]);
  expect([...cyclic.values()].sort()).toEqual([0, 1, 2]);
  // Links to unknown nodes and self links are ignored.
  expect(Object.fromEntries(rankNodes(["a"], [link("a", "a"), link("a", "zz")]))).toEqual({ a: 0 });
});

test("rankNodes pulls a file next to what it leads to", () => {
  // old -> overview, and a longer chain spec -> vnpay -> overview: old belongs right before overview.
  const rank = rankNodes(["old", "spec", "vnpay", "overview"], [link("old", "overview"), link("spec", "vnpay"), link("vnpay", "overview")]);
  expect(Object.fromEntries(rank)).toEqual({ old: 1, spec: 0, vnpay: 1, overview: 2 });
});

test("routeEdge bends a long link around a node in its way", () => {
  const from = { x: 0, y: 0 };
  const to = { x: 2 * (NODE_W + 120), y: 0 };
  const blocker = { x: NODE_W + 120, y: 0 };
  const routed = routeEdge(from, to, [blocker]);
  expect(routed.bend).not.toBe(0);
  expect(routed.hits).toBeUndefined();
  expect(routeEdge(from, to, []).bend).toBe(0);
});

test("layoutGraph without clusters: one column per rank, no overlaps", () => {
  const nodes = ["a", "b", "c", "d"].map((id) => node(id));
  const positions = layoutGraph({ nodes, links: [link("a", "b"), link("a", "c")] });
  expect(positions.a.x).toBe(0);
  expect(positions.b.x).toBeGreaterThan(positions.a.x);
  expect(positions.b.x).toBe(positions.c.x);
  expectNoOverlap(positions);
});

test("layoutGraph with clusters keeps each cluster's frame apart from the others", () => {
  const nodes = [
    node("n1", { tags: ["meeting"] }), node("n2", { tags: ["meeting"] }),
    node("a1", { tags: ["arch"] }), node("a2", { tags: ["arch"] }), node("a3", { tags: ["arch"] }),
    node("x"),
  ];
  const clusterOf = primaryTag;
  const positions = layoutGraph({ nodes, links: [link("n1", "a1"), link("a1", "a2")], clusterOf });
  expectNoOverlap(positions);
  const frames = computeFrames({ nodes, positions, clusterOf });
  expect(frames.map((frame) => [frame.key, frame.count])).toEqual([["meeting", 2], ["arch", 3]]);
  const [first, second] = frames;
  const overlap = first.x < second.x + second.width && second.x < first.x + first.width && first.y < second.y + second.height && second.y < first.y + first.height;
  expect(overlap).toBe(false);
  // The untagged node is not inside any frame.
  for (const frame of frames) {
    const inside = positions.x.x >= frame.x && positions.x.x <= frame.x + frame.width && positions.x.y >= frame.y && positions.x.y <= frame.y + frame.height;
    expect(inside).toBe(false);
  }
});

test("matchesTagFilter: empty shows all, otherwise any selected tag; untagged has its own entry", () => {
  const tagged = node("a", { tags: ["Blockchain", "VNPay"] });
  const untagged = node("b");
  expect(matchesTagFilter(tagged, new Set())).toBe(true);
  expect(matchesTagFilter(tagged, new Set(["vnpay"]))).toBe(true);
  expect(matchesTagFilter(tagged, new Set(["mcp"]))).toBe(false);
  expect(matchesTagFilter(untagged, new Set(["mcp"]))).toBe(false);
  expect(matchesTagFilter(untagged, new Set([UNTAGGED]))).toBe(true);
});

test("mergePositions keeps saved positions and puts new nodes beside them", () => {
  const auto = { a: { x: 0, y: 0 }, b: { x: 500, y: 0 } };
  expect(mergePositions(["a", "b"], {}, auto)).toEqual(auto);
  const merged = mergePositions(["a", "b"], { a: { x: 100, y: 50 } }, auto);
  expect(merged.a).toEqual({ x: 100, y: 50 });
  expect(merged.b.x).toBeGreaterThanOrEqual(100 + NODE_W);
});

test("edge geometry starts and ends on the node borders", () => {
  expect(boxAnchor(0, 0, 1000, 0)).toEqual({ x: NODE_W / 2, y: 0 });
  expect(boxAnchor(0, 0, 0, 1000)).toEqual({ x: 0, y: NODE_H / 2 });
  const { path, label } = edgeGeometry({ x: 0, y: 0 }, { x: 400, y: 0 });
  expect(path).toBe(`M ${NODE_W} ${NODE_H / 2} Q ${(400 + NODE_W) / 2} ${NODE_H / 2} 400 ${NODE_H / 2}`);
  expect(label.y).toBe(NODE_H / 2);
  expect(edgeGeometry({ x: 0, y: 0 }, { x: 400, y: 0 }, 40).label.y).not.toBe(NODE_H / 2);
});

function expectNoOverlap(positions) {
  const points = Object.values(positions);
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      const a = points[i];
      const b = points[j];
      expect(Math.abs(a.x - b.x) >= NODE_W || Math.abs(a.y - b.y) >= NODE_H).toBe(true);
    }
  }
}
