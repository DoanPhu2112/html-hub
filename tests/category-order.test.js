import { describe, expect, test } from "bun:test";
import {
  clearOrder, isCustomOrder, loadOrder, moveBy, moveToIndex, orderCategories, orderStorageKey, parseSavedOrder, saveOrder,
} from "../public/category-order.js";

const cats = (...ids) => ids.map((id) => ({ id, name: id.toUpperCase() }));
const ids = (list) => list.map((category) => category.id);

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    data,
  };
}

describe("orderCategories", () => {
  test("no saved order keeps the server order", () => {
    expect(ids(orderCategories(cats("a", "b", "c"), null))).toEqual(["a", "b", "c"]);
    expect(ids(orderCategories(cats("a", "b", "c"), []))).toEqual(["a", "b", "c"]);
  });

  test("applies the saved order", () => {
    expect(ids(orderCategories(cats("a", "b", "c"), ["c", "a", "b"]))).toEqual(["c", "a", "b"]);
  });

  test("new server categories go to the end, in server order", () => {
    expect(ids(orderCategories(cats("a", "b", "c", "d", "e"), ["c", "a"]))).toEqual(["c", "a", "b", "d", "e"]);
  });

  test("saved ids that no longer exist are ignored", () => {
    expect(ids(orderCategories(cats("a", "b"), ["gone", "b", "also-gone", "a"]))).toEqual(["b", "a"]);
  });

  test("renames do not affect order (ids are stable)", () => {
    const renamed = [{ id: "a", name: "Renamed" }, { id: "b", name: "B" }];
    expect(orderCategories(renamed, ["b", "a"]).map((category) => category.name)).toEqual(["B", "Renamed"]);
  });

  test("does not mutate the input", () => {
    const input = cats("a", "b");
    orderCategories(input, ["b", "a"]);
    expect(ids(input)).toEqual(["a", "b"]);
  });
});

describe("parseSavedOrder", () => {
  test("accepts a JSON array of strings and drops junk and duplicates", () => {
    expect(parseSavedOrder('["a","b"]')).toEqual(["a", "b"]);
    expect(parseSavedOrder('["a",1,null,"",{"x":1},"b","a"]')).toEqual(["a", "b"]);
  });

  test("returns null for missing or corrupt values", () => {
    for (const raw of [null, undefined, "", "not json", "{}", '"a"', "42"]) expect(parseSavedOrder(raw)).toBeNull();
  });
});

describe("moving", () => {
  test("moveToIndex moves an id to an exact position", () => {
    expect(moveToIndex(["a", "b", "c", "d"], "a", 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveToIndex(["a", "b", "c", "d"], "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveToIndex(["a", "b", "c"], "b", 99)).toEqual(["a", "c", "b"]);
    expect(moveToIndex(["a", "b", "c"], "b", -5)).toEqual(["b", "a", "c"]);
    expect(moveToIndex(["a", "b"], "zzz", 0)).toEqual(["a", "b"]);
  });

  test("moveBy moves up and down and clamps at the ends", () => {
    expect(moveBy(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(moveBy(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
    expect(moveBy(["a", "b", "c"], "a", -1)).toEqual(["a", "b", "c"]);
    expect(moveBy(["a", "b", "c"], "c", 1)).toEqual(["a", "b", "c"]);
  });
});

describe("isCustomOrder", () => {
  test("detects whether the displayed order differs from the server order", () => {
    const server = cats("a", "b", "c");
    expect(isCustomOrder(server, orderCategories(server, null))).toBe(false);
    expect(isCustomOrder(server, orderCategories(server, ["a", "b", "c"]))).toBe(false);
    expect(isCustomOrder(server, orderCategories(server, ["b"]))).toBe(true);
  });
});

describe("storage", () => {
  test("order is stored per user email (case-insensitive)", () => {
    const storage = memoryStorage();
    saveOrder(storage, "Phu@Example.com", ["b", "a"]);
    expect(loadOrder(storage, "phu@example.com")).toEqual(["b", "a"]);
    expect(loadOrder(storage, "alex@example.com")).toBeNull();
    expect([...storage.data.keys()]).toEqual([orderStorageKey("phu@example.com")]);
    clearOrder(storage, "phu@example.com");
    expect(loadOrder(storage, "phu@example.com")).toBeNull();
  });

  test("broken or unavailable storage never throws", () => {
    const throwing = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); }, removeItem() { throw new Error("denied"); } };
    expect(loadOrder(throwing, "a@b.co")).toBeNull();
    expect(() => saveOrder(throwing, "a@b.co", ["a"])).not.toThrow();
    expect(() => clearOrder(throwing, "a@b.co")).not.toThrow();
    const corrupt = memoryStorage();
    corrupt.setItem(orderStorageKey("a@b.co"), "{oops");
    expect(loadOrder(corrupt, "a@b.co")).toBeNull();
  });
});
