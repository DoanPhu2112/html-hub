// Local backup of edits that have not reached the server yet (the connection dropped), so closing
// the tab while offline does not lose them. Holds the whole element list (tombstones included):
// merging it back uses the same version rule as live sync, so only newer edits win.
// `epoch` is the live room's epoch when the backup was made; a different epoch means the drawing
// was restored in between. `storage` is injected (localStorage in the browser) to keep this testable.

export function draftKey(slideId) {
  return `html-hub:drawing-draft:${slideId}`;
}

/** Returns true when stored; false when storage is full or unavailable. */
export function saveDraft(storage, slideId, { epoch, elements, savedAt = Date.now() }) {
  try {
    storage.setItem(draftKey(slideId), JSON.stringify({ epoch, savedAt, elements }));
    return true;
  } catch {
    return false;
  }
}

export function loadDraft(storage, slideId) {
  try {
    const draft = JSON.parse(storage.getItem(draftKey(slideId)));
    if (!draft || typeof draft !== "object") return null;
    if (!Number.isInteger(draft.epoch) || !Number.isFinite(draft.savedAt)) return null;
    if (!Array.isArray(draft.elements)) return null;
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
