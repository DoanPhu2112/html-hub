#!/usr/bin/env bun
// Performance benchmark for HTML Hub Penpot MCP Phase 1-4 core operations:
// 1) 10 mobile boards + 310 shapes chunked batch apply
// 2) Rich normalized context serialization (310 shapes)
// 3) Deterministic layout validation (310 shapes)
// 4) 10-board sequential screenshot export + chunked base64 encoding
import { handleMessage } from "../src/penpot-plugin/shapes.js";
import { validateLayout } from "../src/ai-review-design.js";

const SAMPLE_PNG = new Uint8Array(64 * 1024);
SAMPLE_PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeBenchPenpot() {
  const ROOT = { id: "00000000-0000-0000-0000-000000000000", appendChild() {} };
  const shapes = new Map();
  let seq = 0;
  function mk(type, chars) {
    const id = `sh_${++seq}`;
    const s = {
      id, type, name: type, x: 0, y: 0, width: 100, height: 100, fills: [], strokes: [], opacity: 1,
      parent: ROOT, children: [],
      ...(type === "text" ? { characters: chars || "", fontSize: "14", fontWeight: "400", align: "left" } : {}),
      resize(w, h) { this.width = w; this.height = h; },
      appendChild(c) { c.parent = this; this.children.push(c); },
      bringToFront() {},
      remove() { shapes.delete(this.id); },
      async export() { return SAMPLE_PNG; },
    };
    shapes.set(id, s);
    return s;
  }
  const page = { id: "pg-1", name: "Benchmark", findShapes: () => [...shapes.values()], getShapeById: (id) => shapes.get(id) || null };
  return {
    root: ROOT,
    currentFile: { id: "bench", pages: [page] },
    currentPage: page,
    selection: [],
    history: { undoBlockBegin: () => Symbol(), undoBlockFinish() {} },
    getShapeById: (id) => shapes.get(id) || null,
    createBoard: () => mk("board"),
    createRectangle: () => mk("rectangle"),
    createEllipse: () => mk("ellipse"),
    createText: (t) => mk("text", t),
  };
}

const penpot = makeBenchPenpot();
const state = {};
const add = [];
for (let b = 0; b < 10; b += 1) {
  add.push({ type: "board", id: `b_${b}`, name: `Screen ${b + 1}`, x: b * 440, y: 0, width: 390, height: 844, fill: "#ffffff" });
  for (let i = 0; i < 30; i += 1) {
    add.push({
      type: i % 3 === 0 ? "text" : "rect",
      id: `s_${b}_${i}`,
      name: `Item ${i}`,
      parentId: `b_${b}`,
      x: b * 440 + 16,
      y: 20 + i * 26,
      width: 358,
      height: 20,
      ...(i % 3 === 0 ? { text: `Row label ${i}`, fontSize: 14, textColor: "#111827" } : { fill: "#f1f5f9", radius: 8 }),
    });
  }
}

const t0 = performance.now();
const applyRes = await handleMessage(
  penpot,
  { type: "mcp-apply", fileId: "bench", to: "inst", requestId: "r1", batchSize: 25, changes: { add, update: [], delete: [] } },
  state,
  "bench",
  "inst",
);
const applyMs = performance.now() - t0;

const t1 = performance.now();
const ctxRes = await handleMessage(penpot, { type: "mcp-context", fileId: "bench", to: "inst", requestId: "r2", limit: 2000, rich: true }, state, "bench", "inst");
const ctxMs = performance.now() - t1;

const t2 = performance.now();
const valRes = validateLayout(ctxRes.data.shapes);
const valMs = performance.now() - t2;

const t3 = performance.now();
const expRes = await handleMessage(penpot, { type: "mcp-export-batch", fileId: "bench", to: "inst", requestId: "r3", format: "png", scale: 1 }, state, "bench", "inst");
const expMs = performance.now() - t3;

console.log(JSON.stringify({
  benchmark: "html-hub-penpot-mcp",
  apply310ShapesMs: Math.round(applyMs * 100) / 100,
  createdCount: Object.keys(applyRes.data.created).length,
  richContextMs: Math.round(ctxMs * 100) / 100,
  shapesSerialized: ctxRes.data.shapes.length,
  validateLayoutMs: Math.round(valMs * 100) / 100,
  layoutIssuesFound: valRes.issues.length,
  export10Boards64KBMs: Math.round(expMs * 100) / 100,
  boardsExported: expRes.data.exports.length,
}, null, 2));
