import { describe, expect, test } from "bun:test";
import { applyChanges, arrowGeometry, summarizeElements } from "../src/editor/ai-changes.js";

// A stand-in for Excalidraw's convertToExcalidrawElements with the behaviour applyChanges relies
// on (checked against @excalidraw/excalidraw 0.18.1 data/transform.ts): ids kept with
// regenerateIds: false, `label` -> centred bound text, arrow start/end ids bound only to elements
// in the same array, with the arrow added to that element's boundElements. Text is 10 px/char.
function fakeConvert(log = []) {
  return (skeletons, opts) => {
    log.push({ ids: skeletons.map((s) => s.id), opts });
    const store = new Map();
    const pending = [];
    let n = 0;
    for (const skeleton of structuredClone(skeletons)) {
      const { label, start, end, ...rest } = skeleton;
      const id = opts?.regenerateIds === false && rest.id ? rest.id : `gen-${(n += 1)}`;
      const element = { version: 1, versionNonce: 0, isDeleted: false, boundElements: null, angle: 0, ...rest, id };
      if (element.type === "text") Object.assign(element, measure(element.text), { originalText: element.text });
      store.set(id, element);
      pending.push({ element, label, start, end });
    }
    for (const { element, label, start, end } of pending) {
      for (const [field, ref] of [["startBinding", start], ["endBinding", end]]) {
        const target = ref?.id && store.get(ref.id);
        if (!target) continue;
        element[field] = { elementId: ref.id, focus: 0, gap: 8 };
        target.boundElements = [...(target.boundElements || []), { type: "arrow", id: element.id }];
      }
      if (label?.text) {
        const size = measure(label.text);
        const box = element.type === "arrow"
          ? { x: element.x + element.points[1][0] / 2, y: element.y + element.points[1][1] / 2, width: 0, height: 0 }
          : element;
        // Like Excalidraw, grow the container when the label is taller than it.
        if (element.type !== "arrow" && size.height + 10 > element.height) element.height = size.height + 10;
        const text = {
          id: `label-${element.id}-${(n += 1)}`, type: "text", version: 1, isDeleted: false, containerId: element.id,
          text: label.text, originalText: label.text, fontSize: label.fontSize ?? 20, ...size,
          x: box.x + (box.width - size.width) / 2, y: box.y + (element.type === "arrow" ? 0 : element.height - size.height) / 2,
        };
        element.boundElements = [...(element.boundElements || []), { type: "text", id: text.id }];
        store.set(text.id, text);
      }
    }
    return [...store.values()];
  };
}

function measure(text) {
  const lines = String(text).split("\n");
  return { width: Math.max(...lines.map((line) => line.length)) * 10, height: lines.length * 25 };
}

const rect = (id, x, y, extra = {}) => ({ id, type: "rectangle", x, y, width: 200, height: 80, angle: 0, version: 3, versionNonce: 1, seed: 42, isDeleted: false, boundElements: null, strokeColor: "#1e1e1e", backgroundColor: "transparent", ...extra });
const label = (id, containerId, text, x, y) => ({ id, type: "text", x, y, width: text.length * 10, height: 25, version: 2, isDeleted: false, containerId, text, originalText: text, fontSize: 20, strokeColor: "#1e1e1e" });

/** Point Service (with label) -> arrow -> Reward Service, plus a free text. */
function sampleScene() {
  return [
    rect("point", 0, 0, { boundElements: [{ type: "text", id: "point-label" }, { type: "arrow", id: "link" }] }),
    label("point-label", "point", "Point Service", 35, 27.5),
    rect("reward", 400, 0, { boundElements: [{ type: "arrow", id: "link" }] }),
    { id: "link", type: "arrow", x: 208, y: 40, width: 184, height: 0, points: [[0, 0], [184, 0]], version: 1, isDeleted: false, boundElements: null, startBinding: { elementId: "point", focus: 0, gap: 8 }, endBinding: { elementId: "reward", focus: 0, gap: 8 } },
    { id: "note", type: "text", x: 0, y: 300, width: 40, height: 25, text: "note", originalText: "note", version: 1, isDeleted: false, fontSize: 20 },
    { id: "old", type: "rectangle", x: 0, y: 500, width: 10, height: 10, version: 9, isDeleted: true },
    { id: "pic", type: "image", x: 900, y: 0, width: 50, height: 50, fileId: "file-1", status: "saved", isDeleted: false },
  ];
}

const byId = (elements) => new Map(elements.map((element) => [element.id, element]));

describe("summarizeElements", () => {
  test("live elements only, integer geometry, labels, colors and arrow ends; no file data", () => {
    const scene = sampleScene();
    scene[0] = { ...scene[0], x: 0.4, width: 199.6 };
    scene[1] = { ...scene[1], text: "Point\nService", originalText: "Point Service" };
    const summary = summarizeElements(scene);
    expect(summary.map((entry) => entry.id)).toEqual(["point", "point-label", "reward", "link", "note", "pic"]);
    expect(summary[0]).toEqual({ id: "point", type: "rectangle", x: 0, y: 0, width: 200, height: 80, strokeColor: "#1e1e1e", backgroundColor: "transparent" });
    expect(summary[1]).toMatchObject({ text: "Point Service", containerId: "point" });
    expect(summary[3]).toMatchObject({ startId: "point", endId: "reward" });
    expect(summary[5]).toEqual({ id: "pic", type: "image", x: 900, y: 0, width: 50, height: 50 });
    expect(JSON.stringify(summary)).not.toContain("file-1");
  });

  test("long text is truncated", () => {
    const [entry] = summarizeElements([{ id: "t", type: "text", x: 0, y: 0, width: 1, height: 1, text: "x".repeat(5000) }]);
    expect(entry.text).toHaveLength(1000);
  });
});

describe("applyChanges: add", () => {
  test("new shapes get labels; arrows bind on both ends, including to shapes already on the canvas", () => {
    const scene = sampleScene();
    const before = structuredClone(scene);
    const log = [];
    const next = applyChanges(scene, {
      add: [
        { type: "rectangle", id: "kafka", x: 800, y: 0, width: 160, height: 80, backgroundColor: "#ffd8a8", label: "Kafka" },
        { type: "arrow", id: "reward-kafka", startId: "reward", endId: "kafka", label: "events" },
      ],
    }, fakeConvert(log));
    expect(scene).toEqual(before); // input untouched

    // Only the referenced existing shape went into the converter, ids preserved.
    expect(log).toEqual([{ ids: ["reward", "kafka", "reward-kafka"], opts: { regenerateIds: false } }]);

    const elements = byId(next);
    const kafka = elements.get("kafka");
    expect(kafka).toMatchObject({ type: "rectangle", backgroundColor: "#ffd8a8", roundness: { type: 3 }, index: null });
    const kafkaLabel = elements.get(kafka.boundElements.find((bound) => bound.type === "text").id);
    expect(kafkaLabel).toMatchObject({ type: "text", text: "Kafka", containerId: "kafka" });

    const arrow = elements.get("reward-kafka");
    expect(arrow.startBinding.elementId).toBe("reward");
    expect(arrow.endBinding.elementId).toBe("kafka");
    // Routed edge to edge: starts right of Reward (x 600 + gap), ends left of Kafka (800 - gap).
    expect(arrow.x).toBeCloseTo(608);
    expect(arrow.points[1][0]).toBeCloseTo(184);
    expect(kafka.boundElements).toContainEqual({ type: "arrow", id: "reward-kafka" });

    // The existing shape keeps every property; it only gains the arrow, with a new version.
    const reward = elements.get("reward");
    expect(reward).toMatchObject({ seed: 42, x: 400, version: 4 });
    expect(reward.boundElements).toEqual([{ type: "arrow", id: "link" }, { type: "arrow", id: "reward-kafka" }]);
    // Unrelated elements are the very same objects.
    for (const id of ["point", "point-label", "link", "note", "old", "pic"]) expect(elements.get(id)).toBe(scene.find((e) => e.id === id));
  });

  test("ids that collide with deleted elements are remapped, arrows follow", () => {
    const next = applyChanges(sampleScene(), {
      add: [
        { type: "ellipse", id: "old", x: 0, y: 700, width: 100, height: 60 },
        { type: "arrow", id: "a1", startId: "old", endId: "point" },
      ],
    }, fakeConvert());
    const ellipse = next.find((element) => element.type === "ellipse");
    expect(ellipse.id).toStartWith("old-");
    expect(next.filter((element) => element.id === "old")).toHaveLength(1);
    expect(next.find((element) => element.id === "a1").startBinding.elementId).toBe(ellipse.id);
  });

  test("arrows to unknown, deleted, label or arrow elements are skipped", () => {
    const scene = sampleScene();
    const next = applyChanges(scene, {
      add: [
        { type: "arrow", id: "x1", startId: "point", endId: "nowhere" },
        { type: "arrow", id: "x2", startId: "point", endId: "old" },
        { type: "arrow", id: "x3", startId: "point", endId: "point-label" },
        { type: "arrow", id: "x4", startId: "point", endId: "link" },
        { type: "arrow", id: "x5", startId: "point", endId: "point" },
      ],
    }, fakeConvert());
    expect(next).toEqual(scene);
  });
});

describe("applyChanges: update", () => {
  test("text on a shape updates its bound label, keeps it centred and the same element", () => {
    const next = byId(applyChanges(sampleScene(), { update: [{ id: "point", text: "Points", backgroundColor: "#b2f2bb" }] }, fakeConvert()));
    expect(next.get("point")).toMatchObject({ backgroundColor: "#b2f2bb", version: 4 });
    expect(next.get("point").boundElements.filter((bound) => bound.type === "text")).toEqual([{ type: "text", id: "point-label" }]);
    const updated = next.get("point-label");
    expect(updated).toMatchObject({ text: "Points", originalText: "Points", containerId: "point", width: 60, version: 3 });
    expect(updated.x + updated.width / 2).toBe(100); // centred in the 200 px box
    expect(updated.y + updated.height / 2).toBe(40);
    expect([...next.values()].filter((element) => element.type === "text" && element.containerId === "point")).toHaveLength(1);
  });

  test("text aimed at the label element itself goes through its container", () => {
    const next = byId(applyChanges(sampleScene(), { update: [{ id: "point-label", text: "Loyalty Points" }] }, fakeConvert()));
    expect(next.get("point-label")).toMatchObject({ text: "Loyalty Points", x: 30 });
  });

  test("text on a shape without a label adds one; text on a text element updates it directly", () => {
    const next = byId(applyChanges(sampleScene(), { update: [{ id: "reward", text: "Reward Service" }, { id: "note", text: "a longer note" }] }, fakeConvert()));
    const textId = next.get("reward").boundElements.find((bound) => bound.type === "text").id;
    expect(next.get(textId)).toMatchObject({ text: "Reward Service", containerId: "reward", index: null });
    expect(next.get("reward").boundElements).toContainEqual({ type: "arrow", id: "link" });
    expect(next.get("note")).toMatchObject({ text: "a longer note", originalText: "a longer note", width: 130, x: 0, y: 300 });
  });

  test("moving a shape moves its label and keeps arrows attached", () => {
    const next = byId(applyChanges(sampleScene(), { update: [{ id: "point", x: 0, y: 300 }] }, fakeConvert()));
    expect(next.get("point-label")).toMatchObject({ x: 35, y: 327.5 });
    const link = next.get("link");
    expect(link.startBinding).toMatchObject({ elementId: "point", focus: 0 });
    // Starts on Point's edge (centre 100,340) and ends on Reward's edge (centre 500,40).
    const start = [link.x, link.y];
    const end = [link.x + link.points[1][0], link.y + link.points[1][1]];
    expect(start[1]).toBeLessThan(340);
    expect(start[1]).toBeGreaterThan(290);
    expect(end[1]).toBeGreaterThan(40);
    expect(end[1]).toBeLessThanOrEqual(90);
  });

  test("resizing a shape re-centres its label", () => {
    const next = byId(applyChanges(sampleScene(), { update: [{ id: "point", width: 400, height: 120 }] }, fakeConvert()));
    const updated = next.get("point-label");
    expect(updated.x + updated.width / 2).toBe(200);
    expect(updated.y + updated.height / 2).toBe(60);
  });

  test("unknown or deleted ids are skipped without throwing", () => {
    const scene = sampleScene();
    expect(applyChanges(scene, { update: [{ id: "ghost", x: 1 }, { id: "old", text: "x" }, null, {}] }, fakeConvert())).toEqual(scene);
    expect(applyChanges(scene, null, fakeConvert())).toEqual(scene);
    expect(applyChanges(scene, { add: "nope", update: 5, delete: {} }, fakeConvert())).toEqual(scene);
  });
});

describe("applyChanges: delete", () => {
  test("a shape goes with its label; arrows lose the dangling binding", () => {
    const next = byId(applyChanges(sampleScene(), { delete: ["point"] }, fakeConvert()));
    expect(next.get("point").isDeleted).toBe(true);
    expect(next.get("point-label").isDeleted).toBe(true);
    expect(next.get("link")).toMatchObject({ isDeleted: false, startBinding: null });
    expect(next.get("link").endBinding.elementId).toBe("reward");
  });

  test("an arrow is removed from the boundElements of the shapes it connected", () => {
    const next = byId(applyChanges(sampleScene(), { delete: ["link", "ghost"] }, fakeConvert()));
    expect(next.get("link").isDeleted).toBe(true);
    expect(next.get("point").boundElements).toEqual([{ type: "text", id: "point-label" }]);
    expect(next.get("reward").boundElements).toEqual([]);
    expect(next.get("note").version).toBe(1);
  });
});

test("arrowGeometry runs edge to edge for each shape type", () => {
  const box = (type, x) => ({ type, x, y: 0, width: 100, height: 100 });
  for (const type of ["rectangle", "ellipse", "diamond"]) {
    const geometry = arrowGeometry(box(type, 0), box(type, 300));
    expect(geometry.x).toBeCloseTo(108);
    expect(geometry.y).toBeCloseTo(50);
    expect(geometry.points[1][0]).toBeCloseTo(184);
    expect(geometry.height).toBeCloseTo(0);
  }
});
