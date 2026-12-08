// /design/<slideId>: the hub's top bar (Save version, History, Download) around the Penpot workspace,
// which runs in an iframe from PENPOT_HOST. The page keeps a presence heartbeat so the server can
// autosave after the last person leaves, and notices when someone restores another version.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { hubApi } from "../editor/api.js";
import { HistoryPanel, SaveDialog } from "../editor/panels.jsx";
import "../editor/styles.css";
import "./styles.css";

const SLIDE_ID = decodeURIComponent(window.location.pathname.split("/").pop() || "");
const TAB_ID = (crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);
const HEARTBEAT_MS = 10_000;

const designApi = {
  session: (slideId) => fetch(`/api/slides/${encodeURIComponent(slideId)}/design-session`, {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}",
  }).then(async (response) => ({ ok: response.ok, status: response.status, data: await response.json().catch(() => ({})) }))
    .catch(() => ({ ok: false, status: 0, data: { error: "Network error — check your connection and try again." } })),
  presence: (slideId, body) => fetch(`/api/slides/${encodeURIComponent(slideId)}/presence`, {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }).then((response) => (response.ok ? response.json() : null)).catch(() => null),
  leave: (slideId) => navigator.sendBeacon?.(
    `/api/slides/${encodeURIComponent(slideId)}/presence`,
    new Blob([JSON.stringify({ tabId: TAB_ID, leaving: true })], { type: "application/json" }),
  ),
};

function DesignPage() {
  const [state, setState] = useState({ phase: "loading" });
  const [versions, setVersions] = useState([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [notice, setNotice] = useState(null);
  const [others, setOthers] = useState([]);
  const [replaced, setReplaced] = useState(false);
  const [needsPenpotLogin, setNeedsPenpotLogin] = useState(false);
  const fileIdRef = useRef(null);

  const loadVersions = useCallback(async () => {
    const result = await hubApi.versions(SLIDE_ID);
    if (result.ok) setVersions(result.data.versions);
    return result;
  }, []);

  useEffect(() => {
    (async () => {
      const slide = await hubApi.slide(SLIDE_ID);
      if (!slide.ok || !slide.data.slide?.isDesign) return setState({ phase: "error", title: "Design not found", message: "It may have been deleted." });
      const session = await designApi.session(SLIDE_ID);
      if (!session.ok) return setState({ phase: "error", title: "Penpot is not available", message: session.data.error || "Try again in a moment." });
      fileIdRef.current = session.data.penpotFileId;
      setState({ phase: "ready", slide: slide.data.slide, session: session.data });
      loadVersions();
    })();
  }, [loadVersions]);

  // Presence: every HEARTBEAT_MS while open, "leaving" when the tab goes away.
  useEffect(() => {
    if (state.phase !== "ready") return undefined;
    const beat = async () => {
      const result = await designApi.presence(SLIDE_ID, { tabId: TAB_ID });
      if (!result) return;
      setOthers(result.others);
      if (fileIdRef.current && result.penpotFileId !== fileIdRef.current) setReplaced(true);
    };
    beat();
    const timer = setInterval(beat, HEARTBEAT_MS);
    const leave = () => designApi.leave(SLIDE_ID);
    window.addEventListener("pagehide", leave);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pagehide", leave);
    };
  }, [state.phase]);

  const save = useCallback(async (description) => {
    const result = await hubApi.saveLive(SLIDE_ID, description);
    if (result.status === 409 && result.data.code === "no_changes") return { error: "Nothing changed in Penpot since the latest version." };
    if (!result.ok) return { error: result.data.error || "Could not save." };
    setSaveOpen(false);
    setNotice({ tone: "", text: `Saved as v${result.data.currentVersion}` });
    await loadVersions();
    return {};
  }, [loadVersions]);

  const restoreVersion = useCallback(async (version) => {
    if (!window.confirm(`Restore v${version} for everyone? Unsaved Penpot edits are saved as a version first.`)) return;
    setNotice({ tone: "", text: `Restoring v${version}…` });
    const result = await hubApi.restore(SLIDE_ID, version);
    if (!result.ok) return setNotice({ tone: " warn", text: result.data.error || "Could not restore." });
    // This tab reloads into the new Penpot file; others are told by their heartbeat.
    window.location.reload();
  }, []);

  useEffect(() => {
    const onKey = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (state.phase === "ready") setSaveOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state.phase]);

  // Listen for messages from penpot-gate's injected hub-lock.js inside the iframe.
  useEffect(() => {
    if (state.phase !== "ready") return undefined;
    let penpotOrigin;
    try { penpotOrigin = new URL(state.session.workspaceUrl).origin; } catch { return undefined; }
    const onMessage = (event) => {
      if (event.origin !== penpotOrigin || !event.data || typeof event.data !== "object") return;
      if (event.data.type === "penpot-gate:auth-login") setNeedsPenpotLogin(true);
      else if (event.data.type === "penpot-gate:leave") window.location.href = `/#${encodeURIComponent(state.slide.categoryId)}`;
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [state]);

  if (state.phase === "loading") return <div className="hh-center hh-muted">Loading design…</div>;
  if (state.phase === "error") {
    return (
      <div className="hh-center">
        <h2>{state.title}</h2>
        <p className="hh-muted">{state.message}</p>
        <a className="hh-btn" href="/">Back to the hub</a>
      </div>
    );
  }

  const { slide, session } = state;
  const latestVersion = versions[0]?.version ?? slide.currentVersion;
  let penpotLoginUrl = null;
  try { penpotLoginUrl = new URL("/?screen=auth-login", session.workspaceUrl).toString(); } catch {}
  return (
    <div className="hh-app">
      <header className="hh-topbar">
        <a className="hh-back" href={`/#${encodeURIComponent(slide.categoryId)}`}>← Hub</a>
        <div className="hh-title">
          <strong>{slide.title}</strong>
          <span className="hh-muted hh-small">{slide.categoryName} · owner {slide.ownerName}</span>
        </div>
        <span className="hh-badge" title="Latest saved version">v{latestVersion}</span>
        {others.length > 0 && <span className="hh-muted hh-small" title="Also has this design open">With {others.join(", ")}</span>}
        {notice && <span className={`hh-status${notice.tone}`}>{notice.text}</span>}
        <div className="hh-topbar-actions">
          <button type="button" className={`hh-btn${historyOpen ? " active" : ""}`} onClick={() => setHistoryOpen((open) => !open)}>History</button>
          <a className="hh-btn" href={slide.downloadUrl} title="Download the latest saved version (.penpot)">Download</a>
          <button type="button" className="hh-btn hh-btn-primary" onClick={() => setSaveOpen(true)} title="Save the Penpot file as a named version in History (Ctrl/Cmd+S)">Save version</button>
        </div>
      </header>

      {replaced && (
        <div className="hh-banner warn">
          <span>Someone restored another version of this design. Reload to keep working on it.</span>
          <button type="button" className="hh-btn" onClick={() => window.location.reload()}>Reload</button>
        </div>
      )}
      {(!session.member || needsPenpotLogin) && (
        <div className="hh-banner warn">
          <span>
            {!session.member
              ? "First time here? Sign in to Penpot in a new tab, then reload this page to get access to the design."
              : "Sign in to Penpot in a new tab (Cloudflare OIDC cannot run inside an embedded frame), then reload this page."}
          </span>
          {penpotLoginUrl && (
            <a className="hh-btn hh-btn-primary" href={penpotLoginUrl} target="_blank" rel="noopener noreferrer">Sign in to Penpot ↗</a>
          )}
          <button type="button" className="hh-btn" onClick={() => window.location.reload()}>Reload</button>
        </div>
      )}

      <main className="hh-main">
        <div className="hh-canvas">
          <iframe className="hh-design-frame" title={`Penpot: ${slide.title}`} src={session.workspaceUrl} allow="clipboard-read; clipboard-write" />
        </div>
        {historyOpen && (
          <HistoryPanel
            versions={versions}
            latestVersion={latestVersion}
            baseVersion={latestVersion}
            downloadUrl={(version) => hubApi.versionDownloadUrl(SLIDE_ID, version)}
            onSelect={restoreVersion}
            onClose={() => setHistoryOpen(false)}
            onRefresh={loadVersions}
          />
        )}
      </main>

      {saveOpen && <SaveDialog baseVersion={latestVersion} onSave={save} onClose={() => setSaveOpen(false)} />}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<DesignPage />);
