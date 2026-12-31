import { describe, expect, test } from "bun:test";
import {
  ALL, buildSections, countKinds, groupSlides, kindOf, lastViewedKey, loadLastViewed, resolveSelection, saveLastViewed, selectionFromHash, slideTypeLabel,
} from "../public/hub-view.js";

const ids = ["ai", "devops", "loyalty"];

describe("resolveSelection", () => {
  test("URL hash wins when it names a category or all", () => {
    expect(resolveSelection({ hash: "#loyalty", lastViewed: "ai", categoryIds: ids })).toBe("loyalty");
    expect(resolveSelection({ hash: "#all", lastViewed: "ai", categoryIds: ids })).toBe(ALL);
  });

  test("falls back to the last viewed category, then the first one", () => {
    expect(resolveSelection({ hash: "", lastViewed: "devops", categoryIds: ids })).toBe("devops");
    expect(resolveSelection({ hash: "#deleted-category", lastViewed: "devops", categoryIds: ids })).toBe("devops");
    expect(resolveSelection({ hash: "", lastViewed: "deleted-category", categoryIds: ids })).toBe("ai");
    expect(resolveSelection({ hash: "", lastViewed: null, categoryIds: ids })).toBe("ai");
    expect(resolveSelection({ hash: "", lastViewed: ALL, categoryIds: ids })).toBe(ALL);
  });

  test("with no categories at all, shows all", () => {
    expect(resolveSelection({ hash: "#ai", lastViewed: "ai", categoryIds: [] })).toBe(ALL);
  });

  test("hash parsing tolerates junk", () => {
    expect(selectionFromHash("#t%C3%A0i-chinh")).toBe("tài-chinh");
    expect(selectionFromHash("#%E0%A4%A")).toBeNull();
    expect(selectionFromHash("#")).toBeNull();
    expect(selectionFromHash(undefined)).toBeNull();
  });
});

describe("last viewed storage", () => {
  test("is per user and never throws", () => {
    const data = new Map();
    const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
    saveLastViewed(storage, "Phu@Example.com", "loyalty");
    expect(loadLastViewed(storage, "phu@example.com")).toBe("loyalty");
    expect(loadLastViewed(storage, "alex@example.com")).toBeNull();
    expect([...data.keys()]).toEqual([lastViewedKey("phu@example.com")]);

    const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); } };
    expect(loadLastViewed(broken, "a@b.co")).toBeNull();
    expect(() => saveLastViewed(broken, "a@b.co", "ai")).not.toThrow();
  });
});

describe("buildSections", () => {
  const categories = ids.map((id) => ({ id, name: id.toUpperCase() }));
  const slides = [
    { id: "s1", categoryId: "ai", title: "Agents" },
    { id: "s2", categoryId: "loyalty", title: "Points engine" },
    { id: "s3", categoryId: "loyalty", title: "Agents for loyalty" },
    { id: "s4", categoryId: "gone", title: "Orphan" },
  ];
  const matchesAgents = (slide) => slide.title.toLowerCase().includes("agents");
  const shape = (sections) => sections.map((s) => [s.category.id, s.slides.map((x) => x.id)]);

  test("a selected category shows only its slides", () => {
    expect(shape(buildSections({ categories, slides, selection: "loyalty", query: "", matches: () => true }))).toEqual([["loyalty", ["s2", "s3"]]]);
    expect(shape(buildSections({ categories, slides, selection: "devops", query: "", matches: () => true }))).toEqual([["devops", []]]);
  });

  test("all shows every category in the given order, including empty ones", () => {
    expect(shape(buildSections({ categories, slides, selection: ALL, query: "", matches: () => true }))).toEqual([["ai", ["s1"]], ["devops", []], ["loyalty", ["s2", "s3"]]]);
  });

  test("search covers every category regardless of the selection and drops empty groups", () => {
    expect(shape(buildSections({ categories, slides, selection: "devops", query: "agents", matches: matchesAgents }))).toEqual([["ai", ["s1"]], ["loyalty", ["s3"]]]);
    expect(buildSections({ categories, slides, selection: "ai", query: "zzz", matches: () => false })).toEqual([]);
  });

  test("unknown selection renders nothing (caller resolves it first)", () => {
    expect(buildSections({ categories, slides, selection: "nope", query: "", matches: () => true })).toEqual([]);
  });
});

describe("groupSlides", () => {
  const groups = [{ id: 2, name: "Architecture", sortOrder: 1 }, { id: 1, name: "Meeting note", sortOrder: 0 }, { id: 3, name: "Empty", sortOrder: 2 }];
  const slides = [{ id: "a", groupId: 2 }, { id: "b", groupId: 1 }, { id: "c", groupId: null }, { id: "d", groupId: 99 }];

  test("orders groups, puts ungrouped (and unknown groups) last, drops empty groups by default", () => {
    const sections = groupSlides(slides, groups);
    expect(sections.map((s) => [s.group?.name ?? null, s.slides.map((x) => x.id)])).toEqual([
      ["Meeting note", ["b"]], ["Architecture", ["a"]], [null, ["c", "d"]],
    ]);
  });

  test("keeps empty groups when asked; no groups means one plain section", () => {
    expect(groupSlides(slides, groups, { includeEmpty: true }).map((s) => s.group?.name ?? null)).toEqual(["Meeting note", "Architecture", "Empty", null]);
    expect(groupSlides(slides, [])).toEqual([{ group: null, slides }]);
  });
});

describe("slideTypeLabel", () => {
  test("drawings and designs show their version and open for editing; other files show their type", () => {
    expect(slideTypeLabel({ isDrawing: true, currentVersion: 3, fileType: "EXCALIDRAW" })).toEqual({ type: "Drawing · v3", action: "Edit" });
    expect(slideTypeLabel({ isDesign: true, currentVersion: 2, fileType: "PENPOT" })).toEqual({ type: "Design · v2", action: "Edit" });
    expect(slideTypeLabel({ fileType: "PDF" })).toEqual({ type: "PDF", action: "Open" });
  });
});

describe("kinds of files", () => {
  test("file types that people see as one kind share it; unknown ones are other", () => {
    expect(["HTM", "html", "GSHEET", "XLSX", "GSLIDES", "PPT", "GDOC", "DOCX", "MARKDOWN", "EXCALIDRAW", "XYZ", undefined].map((fileType) => kindOf({ fileType })))
      .toEqual(["html", "html", "sheet", "sheet", "slides", "slides", "word", "word", "markdown", "drawing", "other", "other"]);
  });
  test("counts only kinds that are there, plus the selected ones", () => {
    const slides = ["PDF", "HTML", "PDF"].map((fileType) => ({ fileType }));
    expect(countKinds(slides)).toEqual([{ id: "html", label: "HTML", count: 1 }, { id: "pdf", label: "PDF", count: 2 }]);
    expect(countKinds([], new Set(["zip"]))).toEqual([{ id: "zip", label: "ZIP", count: 0 }]);
  });
});
