import React, { useEffect, useRef, useState } from "react";
import { absoluteTime, formatBytes, relativeTime } from "./format.js";

export function HistoryPanel({ versions, latestVersion, baseVersion, downloadUrl, onSelect, onClose, onRefresh }) {
  return (
    <aside className="hh-history" aria-label="Version history">
      <div className="hh-history-head">
        <strong>History</strong>
        <div>
          <button type="button" className="hh-link" onClick={onRefresh}>Refresh</button>
          <button type="button" className="hh-link" onClick={onClose} aria-label="Close history">✕</button>
        </div>
      </div>
      <p className="hh-muted hh-small">Click a version to compare it with the one before.</p>
      <ol className="hh-history-list">
        {versions.map((version) => (
          <li key={version.version}>
            <button type="button" className="hh-history-item" onClick={() => onSelect(version.version)}>
              <span className="hh-history-top">
                <span className="hh-badge">v{version.version}</span>
                {version.version === latestVersion && <span className="hh-tag">latest</span>}
                {version.version === baseVersion && version.version !== latestVersion && <span className="hh-tag warn">you are editing this</span>}
                <span className="hh-muted hh-small" title={absoluteTime(version.createdAt)}>{relativeTime(version.createdAt)}</span>
              </span>
              <span className="hh-history-desc">{version.description}</span>
              <span className="hh-muted hh-small">{version.authorName} · {formatBytes(version.fileSize)}</span>
            </button>
            <a className="hh-link hh-small" href={downloadUrl(version.version)}>Download</a>
          </li>
        ))}
      </ol>
    </aside>
  );
}

function Modal({ title, children, onClose, wide }) {
  useEffect(() => {
    const onKey = (event) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="hh-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className={`hh-modal${wide ? " wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

export function SaveDialog({ baseVersion, initialDescription = "", onSave, onClose }) {
  const [description, setDescription] = useState(initialDescription);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const input = useRef(null);
  useEffect(() => { input.current?.focus(); }, []);

  const submit = async (event) => {
    event.preventDefault();
    if (!description.trim()) return setError("Describe what you changed.");
    setSaving(true);
    setError("");
    const result = await onSave(description.trim());
    setSaving(false);
    if (result?.error) setError(result.error);
  };

  return (
    <Modal title={`Save as v${baseVersion + 1}`} onClose={onClose}>
      <form onSubmit={submit} className="hh-form">
        <label htmlFor="hh-description">What did you change?</label>
        <textarea
          id="hh-description"
          ref={input}
          rows={3}
          maxLength={300}
          value={description}
          placeholder="e.g. Added the payment service and arrows to the queue"
          onChange={(event) => setDescription(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit(event); }}
        />
        <div className="hh-form-foot">
          <span className="hh-muted hh-small">{description.length}/300 · Everyone with access will see this in History.</span>
        </div>
        {error && <div className="hh-error">{error}</div>}
        <div className="hh-modal-actions">
          <button type="button" className="hh-btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="hh-btn hh-btn-primary" disabled={saving}>{saving ? "Saving…" : "Save version"}</button>
        </div>
      </form>
    </Modal>
  );
}

export function ConflictDialog({ conflict, baseVersion, onCompare, onForce, onDiscard, onClose }) {
  const { latest } = conflict;
  const [busy, setBusy] = useState(false);
  const run = (fn) => async () => { setBusy(true); await fn(); setBusy(false); };
  return (
    <Modal title="Someone saved while you were editing" onClose={onClose} wide>
      <p>
        You started from <strong>v{baseVersion}</strong>, but <strong>{latest?.authorName || "someone"}</strong> has since saved{" "}
        <strong>v{latest?.version}</strong>{latest?.description ? <> — “{latest.description}”</> : null}.
      </p>
      <p className="hh-muted">Nothing is lost whichever you choose: every saved version stays in History.</p>
      <div className="hh-conflict-options">
        <button type="button" className="hh-btn" disabled={busy} onClick={onCompare}>
          <strong>See their changes</strong>
          <span>Compare v{baseVersion} with v{latest?.version}</span>
        </button>
        <button type="button" className="hh-btn" disabled={busy} onClick={run(onForce)}>
          <strong>Save mine anyway</strong>
          <span>Becomes v{(latest?.version || baseVersion) + 1}; their changes are not in it</span>
        </button>
        <button type="button" className="hh-btn" disabled={busy} onClick={run(onDiscard)}>
          <strong>Discard mine, load v{latest?.version}</strong>
          <span>Your unsaved changes are dropped</span>
        </button>
      </div>
      <div className="hh-modal-actions">
        <button type="button" className="hh-btn" onClick={onClose}>Keep editing</button>
      </div>
    </Modal>
  );
}
