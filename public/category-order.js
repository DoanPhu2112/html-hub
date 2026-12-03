// Per-user category ordering, stored only in this browser (localStorage).
// Pure functions so they can be unit-tested without a DOM.

const STORAGE_PREFIX = "html-hub:category-order:";

export function orderStorageKey(email) {
  return `${STORAGE_PREFIX}${String(email || "anonymous").toLowerCase()}`;
}

/** Returns an array of unique string ids, or null if the stored value is unusable. */
export function parseSavedOrder(raw) {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value)) return null;
    const ids = value.filter((id) => typeof id === "string" && id !== "");
    return [...new Set(ids)];
  } catch {
    return null;
  }
}

/**
 * Applies a saved order to the server list: saved ids first (in saved order, skipping
 * ids that no longer exist), then any categories not in the saved order, in server order.
 */
export function orderCategories(categories, savedIds) {
  if (!Array.isArray(savedIds) || savedIds.length === 0) return [...categories];
  const byId = new Map(categories.map((category) => [category.id, category]));
  const ordered = [];
  for (const id of savedIds) {
    if (byId.has(id)) {
      ordered.push(byId.get(id));
      byId.delete(id);
    }
  }
  for (const category of categories) if (byId.has(category.id)) ordered.push(category);
  return ordered;
}

/** Moves `id` so it ends up at `toIndex` in the returned copy of `ids`. */
export function moveToIndex(ids, id, toIndex) {
  const from = ids.indexOf(id);
  if (from === -1) return [...ids];
  const next = [...ids];
  next.splice(from, 1);
  const clamped = Math.max(0, Math.min(toIndex, next.length));
  next.splice(clamped, 0, id);
  return next;
}

/** Moves `id` up (delta = -1) or down (delta = +1). */
export function moveBy(ids, id, delta) {
  const from = ids.indexOf(id);
  if (from === -1) return [...ids];
  return moveToIndex(ids, id, from + delta);
}

/** True when the displayed order differs from the server's default order. */
export function isCustomOrder(categories, orderedCategories) {
  return categories.some((category, index) => orderedCategories[index]?.id !== category.id);
}

export function loadOrder(storage, email) {
  try {
    return parseSavedOrder(storage.getItem(orderStorageKey(email)));
  } catch {
    return null;
  }
}

export function saveOrder(storage, email, ids) {
  try {
    storage.setItem(orderStorageKey(email), JSON.stringify(ids));
  } catch {
    // Storage full or disabled (e.g. private mode): ordering just won't persist.
  }
}

export function clearOrder(storage, email) {
  try {
    storage.removeItem(orderStorageKey(email));
  } catch {}
}
