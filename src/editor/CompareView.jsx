import React, { useEffect, useMemo, useRef, useState } from "react";
import { Excalidraw, convertToExcalidrawElements } from "@excalidraw/excalidraw";
import { diffScenes, elementBounds, isEmptyDiff, liveElements, summarizeDiff } from "./diff.js";
import { absoluteTime } from "./format.js";

const COLORS = { added: "#2f9e44", removed: "#e03131", changed: "#f08c00" };
const VIEW_ONLY_UI = {
  canvasActions: {
    changeViewBackgroundColor: false, clearCanvas: false, export: false, loadScene: false,
    saveToActiveFile: false, saveAsImage: false, toggleTheme: false,
  },
  tools: { image: false },
};

function highlightBoxes(elements, status) {
  return elements.map((element) => {
    const bounds = elementBounds(element);
    const pad = 8;
    return {
      type: "rectangle",
      x: bounds.x - pad,
      y: bounds.y - pad,
      width: bounds.width + pad * 2,
      height: bounds.height + pad * 2,
      strokeColor: COLORS[status],
      backgroundColor: "transparent",
      strokeStyle: "dashed",
      strokeWidth: 2,
      roughness: 0,
      locked: true,
      customData: { hhHighlight: status, target: element.id },
    };
  });
}

/**
 * An invisible box covering both versions. Added to both canvases so "fit to content" gives them
 * the same zoom and position, and the same shape sits at the same spot on the left and right.
 */
function sharedViewportBox(beforeScene, afterScene) {
  const all = [...liveElements(beforeScene).values(), ...liveElements(afterScene).values()].map(elementBounds);
  if (all.length === 0) return [];
  const pad = 40;
  const minX = Math.min(...all.map((b) => b.x)) - pad;
  const minY = Math.min(...all.map((b) => b.y)) - pad;
  const maxX = Math.max(...all.map((b) => b.x + b.width)) + pad;
  const maxY = Math.max(...all.map((b) => b.y + b.height)) + pad;
  return [{
    type: "rectangle", x: minX, y: minY, width: maxX - minX, height: maxY - minY,
    strokeColor: "transparent", backgroundColor: "transparent", opacity: 0, locked: true,
    customData: { hhViewport: true },
  }];
}

function ReadOnlyCanvas({ label, scene, highlights, onApi }) {
  const initialData = useMemo(() => ({
    elements: [...scene.elements.filter((element) => !element.isDeleted), ...convertToExcalidrawElements(highlights)],
    appState: { viewBackgroundColor: scene.appState?.viewBackgroundColor || "#ffffff", viewModeEnabled: true },
    files: scene.files || {},
    scrollToContent: true,
  }), [scene, highlights]);

  return (
    <div className="hh-compare-pane">
      <div className="hh-compare-pane-label">{label}</div>
      <div className="hh-compare-canvas">
        <Excalidraw initialData={initialData} viewModeEnabled excalidrawAPI={onApi} UIOptions={VIEW_ONLY_UI} validateEmbeddable={false} />
      </div>
    </div>
  );
}

/**
 * Side-by-side comparison of two versions (before | after) with a list of changes.
 * `from` may be 0, meaning "empty drawing" (used for v1).
 */
export function CompareView({ from, to, title, versions, latestVersion, getVersionScene, onClose, onRestore, onNavigate, busy }) {
  const [scenes, setScenes] = useState(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(null);
  const beforeApi = useRef(null);
  const afterApi = useRef(null);

  useEffect(() => {
    let cancelled = false;
    setScenes(null);
    setError("");
    Promise.all([getVersionScene(from), getVersionScene(to)])
      .then(([before, after]) => { if (!cancelled) setScenes({ before, after }); })
      .catch((err) => { if (!cancelled) setError(err.message || "Could not load versions"); });
    return () => { cancelled = true; };
  }, [from, to, getVersionScene]);

  useEffect(() => {
    const onKey = (event) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const analysis = useMemo(() => {
    if (!scenes) return null;
    const diff = diffScenes(scenes.before, scenes.after);
    const changedBefore = diff.changed.map((change) => change.before);
    const changedAfter = diff.changed.map((change) => change.after);
    const viewport = sharedViewportBox(scenes.before, scenes.after);
    return {
      diff,
      items: summarizeDiff(diff, scenes.before, scenes.after),
      beforeHighlights: [...viewport, ...highlightBoxes(diff.removed, "removed"), ...highlightBoxes(changedBefore, "changed")],
      afterHighlights: [...viewport, ...highlightBoxes(diff.added, "added"), ...highlightBoxes(changedAfter, "changed")],
      beforeById: liveElements(scenes.before),
      afterById: liveElements(scenes.after),
    };
  }, [scenes]);

  const focus = (item) => {
    setSelected(item.id);
    const zoom = { fitToViewport: true, viewportZoomFactor: 0.4, animate: true };
    const before = analysis.beforeById.get(item.id);
    const after = analysis.afterById.get(item.id);
    if (before && beforeApi.current) beforeApi.current.scrollToContent(before, zoom);
    if (after && afterApi.current) afterApi.current.scrollToContent(after, zoom);
  };

  const toMeta = versions.find((version) => version.version === to);
  const consecutive = from === to - 1;
  const counts = analysis && {
    added: analysis.diff.added.length, changed: analysis.diff.changed.length, removed: analysis.diff.removed.length,
  };

  return (
    <div className="hh-compare" role="dialog" aria-modal="true" aria-label="Compare versions">
      <header className="hh-compare-head">
        <div className="hh-compare-title">
          <strong>{title || (consecutive ? `v${to}` : `Changes from v${from} to v${to}`)}</strong>
          {toMeta && consecutive && (
            <span>“{toMeta.description}” · {toMeta.authorName} · {absoluteTime(toMeta.createdAt)}</span>
          )}
        </div>
        <div className="hh-compare-actions">
          {consecutive && (
            <>
              <button type="button" className="hh-btn" disabled={to <= 1} onClick={() => onNavigate(to - 1)} title="Previous version">‹ v{to - 1}</button>
              <button type="button" className="hh-btn" disabled={to >= latestVersion} onClick={() => onNavigate(to + 1)} title="Next version">v{to + 1} ›</button>
            </>
          )}
          {onRestore && to !== latestVersion && (
            <button type="button" className="hh-btn" disabled={busy} onClick={() => onRestore(to)}>Restore v{to}</button>
          )}
          <button type="button" className="hh-btn hh-btn-primary" onClick={onClose}>Close</button>
        </div>
      </header>

      <div className="hh-compare-body">
        <aside className="hh-compare-list">
          {error && <div className="hh-error">{error}</div>}
          {!error && !analysis && <div className="hh-muted">Loading…</div>}
          {analysis && (
            <>
              <div className="hh-compare-counts">
                <span className="hh-chip added">+{counts.added} added</span>
                <span className="hh-chip changed">{counts.changed} changed</span>
                <span className="hh-chip removed">−{counts.removed} removed</span>
              </div>
              {isEmptyDiff(analysis.diff) && <p className="hh-muted">No visible changes to shapes (only settings such as the background may differ).</p>}
              <ul>
                {analysis.items.map((item) => (
                  <li key={`${item.status}-${item.id}`}>
                    <button type="button" className={`hh-change ${item.status}${selected === item.id ? " selected" : ""}`} onClick={() => focus(item)}>
                      <span className="hh-change-label">{item.label}</span>
                      <span className="hh-change-detail">{item.detail}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </aside>
        {analysis && (
          <div className="hh-compare-panes" key={`${from}-${to}`}>
            <ReadOnlyCanvas label={from === 0 ? "Before (empty)" : `Before · v${from}`} scene={scenes.before} highlights={analysis.beforeHighlights} onApi={(api) => { beforeApi.current = api; }} />
            <ReadOnlyCanvas label={`After · v${to}`} scene={scenes.after} highlights={analysis.afterHighlights} onApi={(api) => { afterApi.current = api; }} />
          </div>
        )}
      </div>
    </div>
  );
}
