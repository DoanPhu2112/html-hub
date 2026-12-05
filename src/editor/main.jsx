import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { CaptureUpdateAction, Excalidraw, convertToExcalidrawElements, restore, serializeAsJSON } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import "./styles.css";
import { applyChanges, summarizeElements } from "./ai-changes.js";
import { AiChat } from "./AiChat.jsx";
import { hubApi } from "./api.js";
import { CompareView } from "./CompareView.jsx";
import { clearDraft, loadDraft, saveDraft } from "./draft.js";
import { sceneFingerprint } from "./diff.js";
import { relativeTime } from "./format.js";
import { ConflictDialog, HistoryPanel, SaveDialog } from "./panels.jsx";

const SLIDE_ID = decodeURIComponent(window.location.pathname.split("/")[2] || "");
const POLL_MS = 30_000;
const EMPTY_SCENE = { type: "excalidraw", elements: [], appState: {}, files: {} };
// Same limit as the server's POST /api/slides/:id/ai.
const AI_MAX_ELEMENTS = 2000;
// Matches the phone breakpoint in styles.css, where the AI chat covers the whole screen.
const PHONE_QUERY = "(max-width: 760px)";

function Message({ title, children }) {
  return (
    <div className="hh-message">
      <h1>{title}</h1>
      <div>{children}</div>
      <p><a href="/">← Back to HTML Hub</a></p>
    </div>
  );
}

function Root() {
  const [state, setState] = useState({ phase: "loading" });

  useEffect(() => {
    (async () => {
      const me = await hubApi.me();
      if (!me.ok) {
        return setState({
          phase: "error",
          title: me.status === 403 ? "No access" : "Sign-in required",
          message: me.data.error || "Reload the page to sign in with Google again.",
        });
      }
      const slide = await hubApi.slide(SLIDE_ID);
      if (!slide.ok) return setState({ phase: "error", title: "Drawing not found", message: "It may have been deleted." });
      if (!slide.data.slide.isDrawing) {
        return setState({ phase: "error", title: "Not a drawing", message: <a href={slide.data.slide.url}>Open the file instead</a> });
      }
      const versions = await hubApi.versions(SLIDE_ID);
      if (!versions.ok) return setState({ phase: "error", title: "Could not load history", message: versions.data.error });
      const scene = await hubApi.version(SLIDE_ID, versions.data.currentVersion);
      if (!scene.ok) return setState({ phase: "error", title: "Could not load the drawing", message: scene.data.error });
      document.title = `${slide.data.slide.title} · HTML Hub`;
      setState({
        phase: "ready",
        user: me.data.user,
        aiEnabled: me.data.aiEnabled === true,
        aiModel: me.data.aiModel || null,
        aiUsage: me.data.aiUsage || null,
        aiChoices: me.data.aiChoices || null,
        slide: slide.data.slide,
        versions: versions.data,
        scene: scene.data,
        draft: loadDraft(window.localStorage, SLIDE_ID),
      });
    })().catch((error) => setState({ phase: "error", title: "Something went wrong", message: String(error?.message || error) }));
  }, []);

  if (state.phase === "loading") return <div className="hh-message"><p className="hh-muted">Loading drawing…</p></div>;
  if (state.phase === "error") return <Message title={state.title}>{state.message}</Message>;
  return <Editor {...state} />;
}

function Editor({ slide, user, aiEnabled, aiModel, aiUsage, aiChoices, versions: initialVersions, scene: initialScene, draft }) {
  const [excalidrawAPI, setExcalidrawAPI] = useState(null);
  const [versions, setVersions] = useState(initialVersions.versions);
  const [latestVersion, setLatestVersion] = useState(initialVersions.currentVersion);
  const [baseVersion, setBaseVersion] = useState(initialVersions.currentVersion);
  const [dirty, setDirty] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [conflict, setConflict] = useState(null);
  const [compare, setCompare] = useState(null);
  const [draftOffer, setDraftOffer] = useState(draft);
  const [draftUnavailable, setDraftUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiQuestionWaiting, setAiQuestionWaiting] = useState(false);

  const baselineRef = useRef(null);
  const baseVersionRef = useRef(baseVersion);
  const dirtyRef = useRef(false);
  const draftTimer = useRef(null);
  const versionCache = useRef(new Map([[initialVersions.currentVersion, initialScene]]));

  useEffect(() => { baseVersionRef.current = baseVersion; }, [baseVersion]);
  useEffect(() => { dirtyRef.current = dirty; }, [dirty]);

  const notify = useCallback((message, tone = "info") => {
    setToast({ message, tone, id: Date.now() });
  }, []);
  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), toast.tone === "error" ? 6000 : 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  const getVersionScene = useCallback(async (version) => {
    if (version < 1) return EMPTY_SCENE;
    if (versionCache.current.has(version)) return versionCache.current.get(version);
    const response = await hubApi.version(SLIDE_ID, version);
    if (!response.ok) throw new Error(response.data.error || `Could not load v${version}`);
    versionCache.current.set(version, response.data);
    return response.data;
  }, []);

  const refreshVersions = useCallback(async () => {
    const response = await hubApi.versions(SLIDE_ID);
    if (!response.ok) return null;
    setVersions(response.data.versions);
    setLatestVersion(response.data.currentVersion);
    return response.data;
  }, []);

  const currentScene = useCallback(() => JSON.parse(serializeAsJSON(
    excalidrawAPI.getSceneElements(), excalidrawAPI.getAppState(), excalidrawAPI.getFiles(), "local",
  )), [excalidrawAPI]);

  /** Replaces the canvas with a scene. `version` is what the editor is now based on. */
  const loadIntoEditor = useCallback((scene, version, { keepDirty = false } = {}) => {
    const restored = restore({ elements: scene.elements, appState: scene.appState, files: scene.files }, null, null);
    excalidrawAPI.addFiles(Object.values(restored.files || {}));
    excalidrawAPI.updateScene({
      elements: restored.elements,
      appState: { viewBackgroundColor: restored.appState.viewBackgroundColor },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    excalidrawAPI.history.clear();
    excalidrawAPI.scrollToContent(undefined, { fitToContent: true });
    baselineRef.current = keepDirty ? "restored-draft" : sceneFingerprint(excalidrawAPI.getSceneElements());
    setDirty(keepDirty);
    setBaseVersion(version);
    baseVersionRef.current = version;
    if (!keepDirty) clearDraft(window.localStorage, SLIDE_ID);
  }, [excalidrawAPI]);

  const handleChange = useCallback((elements) => {
    const fingerprint = sceneFingerprint(elements);
    if (baselineRef.current === null) {
      baselineRef.current = fingerprint;
      return;
    }
    const isDirty = fingerprint !== baselineRef.current;
    if (isDirty !== dirtyRef.current) {
      dirtyRef.current = isDirty;
      setDirty(isDirty);
    }
    clearTimeout(draftTimer.current);
    if (!isDirty) {
      clearDraft(window.localStorage, SLIDE_ID);
      return;
    }
    draftTimer.current = setTimeout(() => {
      if (!excalidrawAPI) return;
      const ok = saveDraft(window.localStorage, SLIDE_ID, { baseVersion: baseVersionRef.current, scene: currentScene() });
      setDraftUnavailable(!ok);
    }, 1500);
  }, [excalidrawAPI, currentScene]);

  const save = useCallback(async (description, { force = false } = {}) => {
    const scene = currentScene();
    const response = await hubApi.save(SLIDE_ID, { baseVersion: baseVersionRef.current, description, scene, force });
    if (response.status === 201) {
      const version = response.data.currentVersion;
      versionCache.current.set(version, scene);
      // Fingerprint of what was sent, so edits made while the request was in flight stay "unsaved".
      baselineRef.current = sceneFingerprint(scene.elements);
      const stillDirty = sceneFingerprint(excalidrawAPI.getSceneElements()) !== baselineRef.current;
      dirtyRef.current = stillDirty;
      setDirty(stillDirty);
      setBaseVersion(version);
      baseVersionRef.current = version;
      if (!stillDirty) clearDraft(window.localStorage, SLIDE_ID);
      setSaveOpen(false);
      setConflict(null);
      await refreshVersions();
      notify(`Saved v${version}`, "success");
      return { ok: true };
    }
    if (response.status === 409 && response.data.code === "conflict") {
      setSaveOpen(false);
      setConflict({ latest: response.data.latest, description });
      await refreshVersions();
      return { ok: false };
    }
    if (response.status === 409 && response.data.code === "no_changes") {
      setSaveOpen(false);
      if (baseVersionRef.current === response.data.currentVersion) {
        baselineRef.current = sceneFingerprint(excalidrawAPI.getSceneElements());
        setDirty(false);
        clearDraft(window.localStorage, SLIDE_ID);
      }
      notify(response.data.error, "info");
      return { ok: false };
    }
    return { error: response.data.error || `Save failed (${response.status})` };
  }, [currentScene, excalidrawAPI, notify, refreshVersions]);

  const loadLatest = useCallback(async () => {
    const info = await refreshVersions();
    const version = info?.currentVersion ?? latestVersion;
    try {
      loadIntoEditor(await getVersionScene(version), version);
      setConflict(null);
      notify(`Loaded v${version}`, "success");
    } catch (error) {
      notify(error.message, "error");
    }
  }, [getVersionScene, latestVersion, loadIntoEditor, notify, refreshVersions]);

  const restoreVersion = useCallback(async (version) => {
    const warning = dirtyRef.current
      ? `Restore v${version}? Your unsaved changes will be replaced. (Every saved version stays in History.)`
      : `Restore v${version}? It will be saved as a new version.`;
    if (!window.confirm(warning)) return;
    setBusy(true);
    const response = await hubApi.restore(SLIDE_ID, version);
    setBusy(false);
    if (response.status === 201) {
      const created = response.data.currentVersion;
      const scene = await getVersionScene(version);
      versionCache.current.set(created, scene);
      loadIntoEditor(scene, created);
      await refreshVersions();
      setCompare(null);
      notify(`Restored v${version} as v${created}`, "success");
    } else {
      notify(response.data.error || "Restore failed", response.status === 409 ? "info" : "error");
    }
  }, [getVersionScene, loadIntoEditor, notify, refreshVersions]);

  /**
   * One chat turn: sends the prompt, the conversation id and a summary of the canvas, then applies
   * the answer as one undoable step. The canvas is read-only meanwhile so the answer cannot clash
   * with edits made while waiting. Nothing is saved: the usual onChange path marks the drawing
   * dirty and writes the local draft. Progress events (model, rounds, thinking) go to `onProgress`
   * while it runs. Returns the API response for the chat to display.
   */
  const sendAiMessage = useCallback(async (prompt, conversationId, onProgress = () => {}, signal = undefined, choice = {}) => {
    const elements = summarizeElements(excalidrawAPI.getSceneElementsIncludingDeleted());
    if (elements.length > AI_MAX_ELEMENTS) {
      notify(`AI edit supports drawings with at most ${AI_MAX_ELEMENTS} elements.`, "error");
      return null;
    }
    setAiBusy(true);
    const body = { prompt, elements, conversationId: conversationId || undefined, model: choice.model, effort: choice.effort };
    const response = await hubApi.aiEditStream(SLIDE_ID, body, onProgress, signal);
    setAiBusy(false);
    if (response.aborted) return response; // stopped on purpose: the chat says so, no toast
    if (!response.ok) {
      // Stored failures show up in the chat itself; only the rest (busy, offline…) needs a toast.
      if (!Array.isArray(response.data.messages)) notify(response.data.error || `AI edit failed (${response.status})`, "error");
      return response;
    }
    const changes = response.data;
    const count = (changes.add?.length || 0) + (changes.update?.length || 0) + (changes.delete?.length || 0);
    if (count > 0) {
      const next = applyChanges(excalidrawAPI.getSceneElementsIncludingDeleted(), changes, convertToExcalidrawElements);
      excalidrawAPI.updateScene({ elements: next, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
      if (changes.add?.length) excalidrawAPI.scrollToContent(undefined, { fitToContent: true, animate: true });
      // On a phone the chat covers the canvas: close it to show the result.
      // A question asked back stays visible through the badge on the AI button.
      if (window.matchMedia(PHONE_QUERY).matches) {
        setAiOpen(false);
        notify(`${changes.message || `Applied ${count} change(s).`}${changes.followUp ? " Tap AI to continue." : ""}`, "success");
      }
    }
    return response;
  }, [excalidrawAPI, notify]);

  /**
   * Excalidraw handles shortcuts on its own container, so Ctrl/Cmd+Z typed in the chat would undo
   * the textarea instead. Re-dispatch it there (React picks it up through event delegation).
   */
  const forwardShortcutToCanvas = useCallback((event) => {
    const container = document.querySelector(".hh-canvas .excalidraw-container");
    container?.dispatchEvent(new KeyboardEvent("keydown", {
      key: event.key, code: event.code, keyCode: event.keyCode, metaKey: event.metaKey, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey, bubbles: true, cancelable: true,
    }));
  }, []);

  const openSave = useCallback(() => {
    if (!dirtyRef.current) {
      notify("No unsaved changes.");
      return;
    }
    setSaveOpen(true);
  }, [notify]);

  // Ctrl/Cmd+S saves a version instead of Excalidraw's "save to file".
  useEffect(() => {
    const onKey = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        event.stopPropagation();
        openSave();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openSave]);

  useEffect(() => {
    const onBeforeUnload = (event) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  // Notice when someone else saves while this tab is open.
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") refreshVersions();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [refreshVersions]);

  const newer = latestVersion > baseVersion ? versions.find((version) => version.version === latestVersion) : null;

  return (
    <div className="hh-app">
      <header className="hh-topbar">
        <a className="hh-back" href={`/#${encodeURIComponent(slide.categoryId)}`}>← Hub</a>
        <div className="hh-title">
          <strong>{slide.title}</strong>
          <span className="hh-muted hh-small">{slide.categoryName} · owner {slide.ownerName}</span>
        </div>
        <span className="hh-badge" title="Version you are editing">v{baseVersion}</span>
        <span className={`hh-status${dirty ? " dirty" : ""}`}>{dirty ? "Unsaved changes" : "All changes saved"}</span>
        {draftUnavailable && dirty && <span className="hh-muted hh-small" title="The drawing is too large to back up in this browser">No local backup</span>}
        <div className="hh-topbar-actions">
          {aiEnabled && (
            <button
              type="button"
              className={`hh-btn${aiOpen ? " active" : ""}${aiBusy ? " busy" : !aiOpen && aiQuestionWaiting ? " attention" : ""}`}
              onClick={() => { setAiOpen((open) => !open); setHistoryOpen(false); }}
              title={aiBusy ? "AI is working…" : aiQuestionWaiting ? "AI asked you a question" : "Chat with AI about this drawing"}
            >AI</button>
          )}
          <button type="button" className={`hh-btn${historyOpen ? " active" : ""}`} onClick={() => { setHistoryOpen((open) => !open); setAiOpen(false); }}>History</button>
          <a className="hh-btn" href={slide.downloadUrl}>Download</a>
          <button type="button" className="hh-btn hh-btn-primary" onClick={openSave} disabled={!dirty} title="Save a new version (Ctrl/Cmd+S)">Save</button>
        </div>
      </header>

      {draftOffer && excalidrawAPI && (
        <div className="hh-banner">
          <span>You have unsaved changes from {relativeTime(draftOffer.savedAt)} (based on v{draftOffer.baseVersion}).</span>
          <button type="button" className="hh-btn" onClick={() => { loadIntoEditor(draftOffer.scene, draftOffer.baseVersion, { keepDirty: true }); setDraftOffer(null); }}>Restore them</button>
          <button type="button" className="hh-btn" onClick={() => { clearDraft(window.localStorage, SLIDE_ID); setDraftOffer(null); }}>Discard</button>
        </div>
      )}
      {newer && !conflict && (
        <div className="hh-banner warn">
          <span><strong>{newer.authorName}</strong> saved v{newer.version}: “{newer.description}”. You are editing v{baseVersion}.</span>
          <button type="button" className="hh-btn" onClick={() => setCompare({ from: baseVersion, to: latestVersion, title: `Changes since your version (v${baseVersion} → v${latestVersion})` })}>See changes</button>
          <button type="button" className="hh-btn" onClick={() => { if (!dirtyRef.current || window.confirm("Drop your unsaved changes and load the latest version?")) loadLatest(); }}>Load v{latestVersion}</button>
        </div>
      )}

      <main className="hh-main">
        <div className="hh-canvas">
          <Excalidraw
            excalidrawAPI={setExcalidrawAPI}
            initialData={{ elements: initialScene.elements, appState: initialScene.appState, files: initialScene.files, scrollToContent: true }}
            onChange={handleChange}
            name={slide.title}
            validateEmbeddable={false}
            UIOptions={{ canvasActions: { saveToActiveFile: false } }}
            // Controlled only while AI runs; undefined hands view mode back to the user.
            viewModeEnabled={aiBusy ? true : undefined}
          />
        </div>
        {/* Always mounted once enabled, so the chat keeps its state while hidden. */}
        {aiEnabled && (
          <AiChat
            slideId={SLIDE_ID}
            aiModel={aiModel}
            aiUsage={aiUsage}
            aiChoices={aiChoices}
            open={aiOpen}
            busy={aiBusy}
            onSend={sendAiMessage}
            onUndoShortcut={forwardShortcutToCanvas}
            onClose={() => setAiOpen(false)}
            notify={notify}
            onPendingQuestionChange={setAiQuestionWaiting}
          />
        )}
        {historyOpen && (
          <HistoryPanel
            versions={versions}
            latestVersion={latestVersion}
            baseVersion={baseVersion}
            downloadUrl={(version) => hubApi.versionDownloadUrl(SLIDE_ID, version)}
            onSelect={(version) => setCompare({ from: version - 1, to: version })}
            onClose={() => setHistoryOpen(false)}
            onRefresh={refreshVersions}
          />
        )}
      </main>

      {saveOpen && (
        <SaveDialog baseVersion={baseVersion} initialDescription={conflict?.description} onSave={(description) => save(description)} onClose={() => setSaveOpen(false)} />
      )}
      {conflict && !compare && (
        <ConflictDialog
          conflict={conflict}
          baseVersion={baseVersion}
          onCompare={() => setCompare({ from: baseVersion, to: conflict.latest.version, title: `Their changes (v${baseVersion} → v${conflict.latest.version})` })}
          onForce={async () => {
            const result = await save(conflict.description, { force: true });
            if (result?.error) notify(result.error, "error");
          }}
          onDiscard={loadLatest}
          onClose={() => setConflict(null)}
        />
      )}
      {compare && (
        <CompareView
          from={compare.from}
          to={compare.to}
          title={compare.title}
          versions={versions}
          latestVersion={latestVersion}
          getVersionScene={getVersionScene}
          onClose={() => setCompare(null)}
          onNavigate={(version) => setCompare({ from: version - 1, to: version })}
          onRestore={compare.title ? null : restoreVersion}
          busy={busy}
        />
      )}
      {toast && <div className={`hh-toast ${toast.tone}`} role="status" key={toast.id}>{toast.message}</div>}
      <span hidden data-user={user.email} />
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Root />);
