import { describe, expect, test } from "bun:test";
import { clearDraft, draftKey, loadDraft, saveDraft } from "../src/editor/draft.js";
import { formatBytes, parseServerTime, relativeTime } from "../src/editor/format.js";

function memoryStorage({ quota = Infinity } = {}) {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => {
      if (String(value).length > quota) throw new DOMException("quota", "QuotaExceededError");
      data.set(key, String(value));
    },
    removeItem: (key) => data.delete(key),
    data,
  };
}

const scene = { type: "excalidraw", elements: [{ id: "a", type: "rectangle" }], appState: {}, files: {} };

describe("drafts", () => {
  test("round trip, keyed per drawing", () => {
    const storage = memoryStorage();
    expect(saveDraft(storage, "deck-1", { baseVersion: 3, scene, savedAt: 1000 })).toBe(true);
    expect(loadDraft(storage, "deck-1")).toEqual({ baseVersion: 3, savedAt: 1000, scene });
    expect(loadDraft(storage, "deck-2")).toBeNull();
    expect([...storage.data.keys()]).toEqual([draftKey("deck-1")]);
    clearDraft(storage, "deck-1");
    expect(loadDraft(storage, "deck-1")).toBeNull();
  });

  test("full storage reports failure instead of throwing", () => {
    expect(saveDraft(memoryStorage({ quota: 10 }), "deck", { baseVersion: 1, scene })).toBe(false);
  });

  test("corrupt or incomplete drafts are ignored", () => {
    const storage = memoryStorage();
    for (const raw of ["{oops", "null", "[]", JSON.stringify({ baseVersion: "1", savedAt: 1, scene }), JSON.stringify({ baseVersion: 1, savedAt: 1, scene: { elements: "x" } })]) {
      storage.setItem(draftKey("d"), raw);
      expect(loadDraft(storage, "d")).toBeNull();
    }
    const broken = { getItem() { throw new Error("denied"); }, removeItem() { throw new Error("denied"); } };
    expect(loadDraft(broken, "d")).toBeNull();
    expect(() => clearDraft(broken, "d")).not.toThrow();
  });
});

describe("format", () => {
  test("SQLite timestamps are read as UTC", () => {
    expect(parseServerTime("2026-12-03 08:52:27").toISOString()).toBe("2026-12-03T08:52:27.000Z");
    expect(parseServerTime("2026-12-03T08:52:27+07:00").toISOString()).toBe("2026-12-03T01:52:27.000Z");
    expect(parseServerTime("nope")).toBeNull();
    expect(parseServerTime(null)).toBeNull();
  });

  test("relative times", () => {
    const now = Date.parse("2026-12-03T10:00:00Z");
    expect(relativeTime("2026-12-03 09:59:50", now)).toBe("just now");
    expect(relativeTime("2026-12-03 09:45:00", now)).toBe("15 min ago");
    expect(relativeTime("2026-12-03 07:00:00", now)).toBe("3 h ago");
    expect(relativeTime("2026-12-01 10:00:00", now)).toBe("2 d ago");
    expect(relativeTime(now - 60_000, now)).toBe("1 min ago");
  });

  test("byte sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(200 * 1024)).toBe("200 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });
});
