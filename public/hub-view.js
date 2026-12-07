// Which category the hub shows, and which slides go in which section.
// Pure functions (storage is injected) so they are unit-tested without a DOM.

export const ALL = "all";

export function lastViewedKey(email) {
  return `html-hub:last-category:${String(email || "anonymous").toLowerCase()}`;
}

export function loadLastViewed(storage, email) {
  try {
    const value = storage.getItem(lastViewedKey(email));
    return typeof value === "string" && value ? value : null;
  } catch {
    return null;
  }
}

export function saveLastViewed(storage, email, selection) {
  try {
    storage.setItem(lastViewedKey(email), selection);
  } catch {}
}

/** "#loyalty" -> "loyalty"; "" / "#" -> null. */
export function selectionFromHash(hash) {
  const raw = String(hash || "").replace(/^#/, "");
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/**
 * Picks what to show: the URL hash if it names an existing category (or "all"), otherwise the
 * last category this user viewed, otherwise the first category in their order, otherwise "all".
 */
export function resolveSelection({ hash, lastViewed, categoryIds }) {
  const valid = (value) => value === ALL || categoryIds.includes(value);
  const fromHash = selectionFromHash(hash);
  if (fromHash && valid(fromHash)) return fromHash;
  if (lastViewed && valid(lastViewed)) return lastViewed;
  return categoryIds[0] ?? ALL;
}

/**
 * Splits one category's slides into its groups (in group order), ungrouped slides last.
 * With no groups at all it returns a single { group: null } section. Empty groups are kept only
 * with includeEmpty (the single-category view shows them so files can be moved in).
 */
export function groupSlides(slides, groups, { includeEmpty = false } = {}) {
  const sorted = [...groups].sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
  if (sorted.length === 0) return [{ group: null, slides }];
  const known = new Set(sorted.map((group) => group.id));
  const sections = sorted
    .map((group) => ({ group, slides: slides.filter((slide) => slide.groupId === group.id) }))
    .filter((section) => includeEmpty || section.slides.length > 0);
  const ungrouped = slides.filter((slide) => !known.has(slide.groupId));
  if (ungrouped.length > 0) sections.push({ group: null, slides: ungrouped });
  return sections;
}

/**
 * Builds the sections to render.
 * - Searching (query non-empty): every category with at least one match, across all categories.
 * - "all": every category, including empty ones.
 * - a category id: just that category.
 * `matches(slide)` decides whether a slide matches the query.
 */
export function buildSections({ categories, slides, selection, query, matches }) {
  const byCategory = new Map(categories.map((category) => [category.id, []]));
  for (const slide of slides) byCategory.get(slide.categoryId)?.push(slide);

  if (query) {
    return categories
      .map((category) => ({ category, slides: byCategory.get(category.id).filter(matches) }))
      .filter((section) => section.slides.length > 0);
  }
  if (selection === ALL) return categories.map((category) => ({ category, slides: byCategory.get(category.id) }));
  const category = categories.find((item) => item.id === selection);
  return category ? [{ category, slides: byCategory.get(category.id) }] : [];
}

/** The list's type column and action link for a slide: drawings and designs are edited in the hub. */
export function slideTypeLabel(slide) {
  if (slide.isDrawing) return { type: `Drawing · v${slide.currentVersion}`, action: "Edit" };
  if (slide.isDesign) return { type: `Design · v${slide.currentVersion}`, action: "Edit" };
  return { type: slide.fileType, action: "Open" };
}
