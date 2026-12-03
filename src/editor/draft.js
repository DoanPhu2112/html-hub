// Local backup of unsaved editor changes, so a crashed or closed tab does not lose work.
// `storage` is injected (localStorage in the browser) to keep this testable.

export function draftKey(slideId) {
  return `html-hub:drawing-draft:${slideId}`;
}

/** Returns true when stored; false when storage is full or unavailable (e.g. large images). */
export function saveDraft(storage, slideId, { baseVersion, scene, savedAt = Date.now() }) {
  try {
    storage.setItem(draftKey(slideId), JSON.stringify({ baseVersion, savedAt, scene }));
    return true;
  } catch {
    return false;
  }
}

export function loadDraft(storage, slideId) {
  try {
    const draft = JSON.parse(storage.getItem(draftKey(slideId)));
    if (!draft || typeof draft !== "object") return null;
    if (!Number.isInteger(draft.baseVersion) || !Number.isFinite(draft.savedAt)) return null;
    if (!draft.scene || !Array.isArray(draft.scene.elements)) return null;
    return draft;
  } catch {
    return null;
  }
}

export function clearDraft(storage, slideId) {
  try {
    storage.removeItem(draftKey(slideId));
  } catch {}
}
