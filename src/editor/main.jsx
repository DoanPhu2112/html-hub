import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { CaptureUpdateAction, Excalidraw, convertToExcalidrawElements, reconcileElements, restore, restoreElements } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import "./styles.css";
import { applyChanges, previewElements, summarizeElements } from "./ai-changes.js";
import { AiChat } from "./AiChat.jsx";
import { hubApi } from "./api.js";
import { CompareView } from "./CompareView.jsx";
import { clearDraft, loadDraft, saveDraft } from "./draft.js";
import { relativeTime } from "./format.js";
import {
  CLOSE_DELETED, CLOSE_NOT_FOUND, LiveSession, collectChanges, initials, liveUrl, markSynced, syncedFrom, usedFileIds, userColor,
} from "./live.js";
import { HistoryPanel, SaveDialog } from "./panels.jsx";

const SLIDE_ID = decodeURIComponent(window.location.pathname.split("/")[2] || "");
const EMPTY_SCENE = { type: "excalidraw", elements: [], appState: {}, files: {} };
// Local edits are sent at most this often; pointer positions at most every POINTER_MS.
const FLUSH_MS = 80;
const POINTER_MS = 50;
// Backup of edits that could not be sent (offline), written this long after the last change.
const DRAFT_MS = 1000;
// Same limit as the server's POST /api/slides/:id/ai.
const AI_MAX_ELEMENTS = 2000;
// Matches the phone breakpoint in styles.css, where the AI chat covers the whole screen.
const PHONE_QUERY = "(max-width: 760px)";
// Whether AI answers are previewed before they are applied (default on), per browser.
const PREVIEW_KEY = "html-hub:ai-preview";

function readPreviewSetting() {
  try {
    return window.localStorage.getItem(PREVIEW_KEY) !== "0";
  } catch {
    return true;
  }
}

/**
 * Excalidraw measures new text when it is created. If its font (Excalifont, split by unicode
 * range) has not been used on this page yet, it measures with a fallback and the label later
 * overflows its box, which happens on an empty canvas. Load the glyphs the answer needs first.
 */
async function loadFontsFor(changes) {
  const texts = [
    ...(changes.add || []).flatMap((entry) => [entry.label, entry.text, entry.name]),
    ...(changes.update || []).flatMap((entry) => [entry.text, entry.name]),
  ].filter((text) => typeof text === "string" && text);
  if (texts.length === 0 || !document.fonts?.load) return;
  const sample = [...new Set(texts.join(""))].join("");
  try {
    await Promise.race([document.fonts.load(`20px Excalifont`, sample), new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch {} // measuring with the fallback is still better than not applying
}

/** Floating bar over the canvas while an AI answer is previewed. */
function AiPreviewBar({ counts, onApply, onDiscard, onChat }) {
  const parts = [];
  if (counts.added) parts.push(`+${counts.added} added`);
  if (counts.updated) parts.push(`${counts.updated} updated`);
  if (counts.deleted) parts.push(`${counts.deleted} deleted (faded)`);
  return (
    <div className="hh-preview-bar" role="region" aria-label="AI preview">
      <span><strong>AI preview</strong> · {parts.join(" · ")}</span>
      <span className="hh-preview-actions">
        {onChat && <button type="button" className="hh-btn" onClick={onChat}>Chat</button>}
        <button type="button" className="hh-btn" onClick={onDiscard} title="Put the drawing back (Ctrl/Cmd+Z in the chat does the same)">Discard</button>
        <button type="button" className="hh-btn hh-btn-primary" onClick={onApply}>Apply</button>
      </span>
    </div>
  );
}

/** Avatars of the other people in the drawing. */
function People({ peers }) {
  if (peers.length === 0) return null;
  const shown = peers.slice(0, 5);
  const names = peers.map((peer) => peer.name).join(", ");
  return (
    <span className="hh-people" title={`Also here: ${names}`} aria-label={`Also here: ${names}`}>
      {shown.map((peer) => (
        <span key={peer.socketId} className="hh-avatar" style={{ background: userColor(peer.userId).background }}>{initials(peer.name)}</span>
      ))}
      {peers.length > shown.length && <span className="hh-avatar more">+{peers.length - shown.length}</span>}
    </span>
  );
}

function Message({ title, children }) {
  return (
    <div className="hh-message">
      <h1>{title}</h1>
      <div>{children}</div>
      <p><a href="/">← Back to HTML Hub</a></p>
    </div>
  );
}

/**
 * Starts the live session and waits for the server's first `init`. Resolves { init } or
 * { error } (deleted drawing, signed out). Retries quietly meanwhile; `onWaiting` gets a note
 * for the loading screen after a failed attempt.
 */
function connectLive(session, onWaiting) {
  return new Promise((resolve) => {
    let checking = false;
    session.setHandler((message) => {
      if (message.type === "init") {
        session.setHandler(null); // queue everything else until the editor is ready
        resolve({ init: message });
        return;
      }
      if (message.type !== "$close") return;
      if (message.code === CLOSE_NOT_FOUND || message.code === CLOSE_DELETED) {
        resolve({ error: { title: "Drawing not found", message: "It may have been deleted." } });
        return;
      }
      onWaiting("Still connecting to the live drawing…");
      // A refused handshake looks like any network error; ask the API whether we are still signed in.
      if (!message.opened && !checking) {
        checking = true;
        hubApi.me().then((me) => {
          checking = false;
          if (me.status === 401 || me.status === 403) {
            session.stop();
            resolve({ error: { title: "Sign-in required", message: me.data.error || "Reload the page to sign in again." } });
          }
        });
      }
    });
    session.start();
  });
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
      document.title = `${slide.data.slide.title} · HTML Hub`;

      const session = new LiveSession({ url: liveUrl(SLIDE_ID, window.location) });
      const live = await connectLive(session, (note) => setState({ phase: "loading", note }));
      if (live.error) return setState({ phase: "error", ...live.error });
      setState({
        phase: "ready",
        user: me.data.user,
        aiEnabled: me.data.aiEnabled === true,
        aiModel: me.data.aiModel || null,
        aiUsage: me.data.aiUsage || null,
        aiChoices: me.data.aiChoices || null,
        slide: slide.data.slide,
        versions: versions.data,
        session,
        init: live.init,
        draft: loadDraft(window.localStorage, SLIDE_ID),
      });
    })().catch((error) => setState({ phase: "error", title: "Something went wrong", message: String(error?.message || error) }));
  }, []);

  if (state.phase === "loading") {
    return <div className="hh-message"><p className="hh-muted">{state.note || "Loading drawing…"}</p></div>;
  }
  if (state.phase === "error") return <Message title={state.title}>{state.message}</Message>;
  return <Editor {...state} />;
}

const peerFrom = ({ socketId, userId, name }) => ({ socketId, userId, name });

/** What Excalidraw draws for another person: cursor, name tag and selection outline. */
function collaboratorFor(peer, presence = {}) {
  return { ...presence, id: peer.socketId, socketId: peer.socketId, username: peer.name, color: userColor(peer.userId) };
}

function Editor({ slide, user, aiEnabled, aiModel, aiUsage, aiChoices, versions: initialVersions, session, init, draft }) {
  const [excalidrawAPI, setExcalidrawAPI] = useState(null);
  const [versions, setVersions] = useState(initialVersions.versions);
  const [latestVersion, setLatestVersion] = useState(init.baseVersion);
  // Whether the live copy differs from the latest version (the server tells us).
  const [edited, setEdited] = useState(init.editedSinceVersion);
  const [connection, setConnection] = useState("live"); // live | reconnecting
  // Local edits the server does not have yet (only while disconnected).
  const [pending, setPending] = useState(false);
  const [peers, setPeers] = useState(() => init.peers.map(peerFrom));
  const [fatal, setFatal] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [compare, setCompare] = useState(null);
  const [draftOffer, setDraftOffer] = useState(() => {
    // A backup whose edits all reached the server since (or that is empty) is not worth asking about.
    if (!draft) return null;
    if (draft.epoch === init.epoch && collectChanges(draft.elements, syncedFrom(init.elements)).length === 0) {
      clearDraft(window.localStorage, SLIDE_ID);
      return null;
    }
    return draft;
  });
  const [draftUnavailable, setDraftUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiQuestionWaiting, setAiQuestionWaiting] = useState(false);
  // An AI answer shown on the canvas but not applied yet: { messageId, before, next, changes, counts }.
  const [aiPreview, setAiPreview] = useState(null);
  const aiPreviewRef = useRef(null);
  const [aiPreviewFirst, setAiPreviewFirst] = useState(() => readPreviewSetting());
  // Apply/discard decisions made in this session, by message id (the chat shows them).
  const [aiDecisions, setAiDecisions] = useState({});

  // Live sync bookkeeping (see live.js): the room epoch, the element versions the server has,
  // the background color it has, and the image files it has.
  const epochRef = useRef(init.epoch);
  const syncedRef = useRef(syncedFrom(init.elements));
  const backgroundRef = useRef(init.viewBackgroundColor);
  const serverFilesRef = useRef(new Set(init.fileIds));
  const fetchingFilesRef = useRef(new Set());
  const uploadingFilesRef = useRef(new Set());
  const failedFilesRef = useRef(new Set());
  // Remote updates held back while an AI preview is on the canvas; merged in on Apply/Discard.
  const remoteBufferRef = useRef([]);
  const collaboratorsRef = useRef(new Map(init.peers.map((peer) => [peer.socketId, collaboratorFor(peer, peer.presence || {})])));
  const flushTimer = useRef(null);
  const draftTimer = useRef(null);
  const draftWrittenRef = useRef(false);
  const pendingRef = useRef(false);
  const selectionKeyRef = useRef("");
  const pointerTimer = useRef(null);
  const lastPointerRef = useRef(null);
  const versionCache = useRef(new Map());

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

  // ---------------------------------------------------------------------------
  // Images: shared over HTTP; the socket only carries the elements that use them.
  // ---------------------------------------------------------------------------

  const fetchMissingFiles = useCallback((elements) => {
    if (!excalidrawAPI) return;
    const files = excalidrawAPI.getFiles();
    for (const id of usedFileIds(elements)) {
      // Not on the server yet: its "file-added" message will bring it.
      if (files[id] || fetchingFilesRef.current.has(id) || !serverFilesRef.current.has(id)) continue;
      fetchingFilesRef.current.add(id);
      hubApi.liveFile(SLIDE_ID, id).then((response) => {
        fetchingFilesRef.current.delete(id);
        if (response.ok) excalidrawAPI.addFiles([response.data]);
      });
    }
  }, [excalidrawAPI]);

  const uploadFiles = useCallback((elements) => {
    const files = excalidrawAPI.getFiles();
    for (const id of usedFileIds(elements)) {
      if (!files[id]?.dataURL || serverFilesRef.current.has(id) || uploadingFilesRef.current.has(id) || failedFilesRef.current.has(id)) continue;
      uploadingFilesRef.current.add(id);
      hubApi.putLiveFile(SLIDE_ID, files[id]).then((response) => {
        uploadingFilesRef.current.delete(id);
        if (response.ok) {
          serverFilesRef.current.add(id);
        } else if (response.status !== 0) {
          failedFilesRef.current.add(id);
          notify(response.data.error || "Could not share an image with the others", "error");
        }
      });
    }
  }, [excalidrawAPI, notify]);

  // ---------------------------------------------------------------------------
  // Sending local edits
  // ---------------------------------------------------------------------------

  const setPendingState = useCallback((value) => {
    if (pendingRef.current !== value) {
      pendingRef.current = value;
      setPending(value);
    }
    if (!value) {
      clearTimeout(draftTimer.current);
      // Only remove a backup this tab wrote; one from an earlier visit waits for the banner.
      if (draftWrittenRef.current) {
        draftWrittenRef.current = false;
        clearDraft(window.localStorage, SLIDE_ID);
      }
    }
  }, []);

  const scheduleDraft = useCallback(() => {
    clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => {
      if (!pendingRef.current || !excalidrawAPI) return;
      const ok = saveDraft(window.localStorage, SLIDE_ID, { epoch: epochRef.current, elements: excalidrawAPI.getSceneElementsIncludingDeleted() });
      draftWrittenRef.current = ok;
      setDraftUnavailable(!ok);
    }, DRAFT_MS);
  }, [excalidrawAPI]);

  /** Sends every element changed since it was last synced (and the background color). */
  const flush = useCallback(() => {
    clearTimeout(flushTimer.current);
    flushTimer.current = null;
    // A preview is not an edit: nothing is shared until it is applied.
    if (!excalidrawAPI || aiPreviewRef.current) return;
    const elements = excalidrawAPI.getSceneElementsIncludingDeleted();
    uploadFiles(elements);
    const changes = collectChanges(elements, syncedRef.current);
    const background = excalidrawAPI.getAppState().viewBackgroundColor;
    const backgroundChanged = background !== backgroundRef.current;
    if (changes.length === 0 && !backgroundChanged) {
      setPendingState(false);
      return;
    }
    const sent = session.send({
      type: "update", epoch: epochRef.current, elements: changes, viewBackgroundColor: backgroundChanged ? background : undefined,
    });
    if (sent) {
      markSynced(syncedRef.current, changes);
      backgroundRef.current = background;
      setPendingState(false);
    } else {
      setPendingState(true);
      scheduleDraft();
    }
  }, [excalidrawAPI, session, uploadFiles, setPendingState, scheduleDraft]);

  const handleChange = useCallback((elements, appState) => {
    if (aiPreviewRef.current) return;
    if (!flushTimer.current) flushTimer.current = setTimeout(flush, FLUSH_MS);
    const selected = appState.selectedElementIds || {};
    const key = Object.keys(selected).filter((id) => selected[id]).sort().join(",");
    if (key !== selectionKeyRef.current) {
      selectionKeyRef.current = key;
      session.send({ type: "presence", selectedElementIds: selected });
    }
  }, [flush, session]);

  const handlePointerUpdate = useCallback(({ pointer, button }) => {
    lastPointerRef.current = { pointer, button };
    if (pointerTimer.current) return;
    pointerTimer.current = setTimeout(() => {
      pointerTimer.current = null;
      const last = lastPointerRef.current;
      if (last?.pointer) session.send({ type: "presence", pointer: { x: last.pointer.x, y: last.pointer.y, tool: last.pointer.tool }, button: last.button });
    }, POINTER_MS);
  }, [session]);

  // ---------------------------------------------------------------------------
  // Applying what the server sends
  // ---------------------------------------------------------------------------

  /** Excalidraw's own merge: per element, the higher version wins; text being typed stays local. */
  const mergeRemote = useCallback(
    (local, remote) => reconcileElements(local, restoreElements(remote, null), excalidrawAPI.getAppState()),
    [excalidrawAPI],
  );

  const applyRemote = useCallback((remote, background) => {
    const update = { captureUpdate: CaptureUpdateAction.NEVER }; // not undoable: undo is for your own edits
    if (remote.length) update.elements = mergeRemote(excalidrawAPI.getSceneElementsIncludingDeleted(), remote);
    if (background) update.appState = { viewBackgroundColor: background };
    excalidrawAPI.updateScene(update);
    if (remote.length) fetchMissingFiles(remote);
  }, [excalidrawAPI, mergeRemote, fetchMissingFiles]);

  const pushCollaborators = useCallback(() => {
    excalidrawAPI?.updateScene({ collaborators: new Map(collaboratorsRef.current) });
  }, [excalidrawAPI]);

  const setPeerList = useCallback((list) => {
    collaboratorsRef.current = new Map(list.map((peer) => [peer.socketId, collaboratorFor(peer, peer.presence || {})]));
    setPeers(list.map(peerFrom));
    pushCollaborators();
  }, [pushCollaborators]);

  /**
   * Replaces the canvas with the server's state (a restore, or reconnecting after one). Edits that
   * never reached the server are kept in the local backup and offered in the banner.
   */
  const loadServerState = useCallback((state, { scroll = false } = {}) => {
    const local = excalidrawAPI.getSceneElementsIncludingDeleted();
    if (collectChanges(local, syncedRef.current).length > 0) {
      const backup = { epoch: epochRef.current, elements: local, savedAt: Date.now() };
      if (saveDraft(window.localStorage, SLIDE_ID, backup)) setDraftOffer(backup);
    }
    aiPreviewRef.current = null;
    setAiPreview(null);
    remoteBufferRef.current = [];
    clearTimeout(flushTimer.current);
    flushTimer.current = null;
    epochRef.current = state.epoch;
    syncedRef.current = syncedFrom(state.elements);
    backgroundRef.current = state.viewBackgroundColor;
    serverFilesRef.current = new Set(state.fileIds);
    const restored = restore({ elements: state.elements, appState: state.viewBackgroundColor ? { viewBackgroundColor: state.viewBackgroundColor } : {} }, null, null);
    excalidrawAPI.updateScene({
      elements: restored.elements,
      appState: { viewBackgroundColor: restored.appState.viewBackgroundColor },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    excalidrawAPI.history.clear();
    if (scroll) excalidrawAPI.scrollToContent(undefined, { fitToContent: true });
    setLatestVersion(state.baseVersion);
    setEdited(state.editedSinceVersion);
    setPendingState(false);
    fetchMissingFiles(state.elements);
  }, [excalidrawAPI, fetchMissingFiles, setPendingState]);

  const handleReconnectInit = useCallback((message) => {
    setConnection("live");
    setLatestVersion(message.baseVersion);
    setEdited(message.editedSinceVersion);
    setPeerList(message.peers);
    refreshVersions();
    if (message.epoch !== epochRef.current) {
      loadServerState(message, { scroll: true });
      notify("The drawing was restored to another version while you were offline.", "info");
      return;
    }
    serverFilesRef.current = new Set(message.fileIds);
    // Start over from what the server really has: anything it missed is sent again by flush().
    syncedRef.current = syncedFrom(message.elements);
    const localBackground = excalidrawAPI.getAppState().viewBackgroundColor;
    const backgroundEditedOffline = localBackground !== backgroundRef.current;
    backgroundRef.current = message.viewBackgroundColor;
    const background = backgroundEditedOffline ? undefined : message.viewBackgroundColor;
    if (aiPreviewRef.current) remoteBufferRef.current.push({ elements: message.elements, viewBackgroundColor: background });
    else applyRemote(message.elements, background);
    flush();
  }, [excalidrawAPI, applyRemote, flush, loadServerState, notify, refreshVersions, setPeerList]);

  const onMessage = (message) => {
    switch (message.type) {
      case "update": {
        if (message.epoch !== epochRef.current) return;
        markSynced(syncedRef.current, message.elements);
        if (message.viewBackgroundColor) backgroundRef.current = message.viewBackgroundColor;
        if (aiPreviewRef.current) remoteBufferRef.current.push(message);
        else applyRemote(message.elements, message.viewBackgroundColor);
        return;
      }
      case "presence": {
        const current = collaboratorsRef.current.get(message.socketId);
        if (!current) return;
        const { type, socketId, ...presence } = message;
        collaboratorsRef.current.set(socketId, { ...current, ...presence });
        pushCollaborators();
        return;
      }
      case "peer-joined":
        collaboratorsRef.current.set(message.socketId, collaboratorFor(message));
        setPeers((list) => [...list.filter((peer) => peer.socketId !== message.socketId), peerFrom(message)]);
        pushCollaborators();
        return;
      case "peer-left":
        collaboratorsRef.current.delete(message.socketId);
        setPeers((list) => list.filter((peer) => peer.socketId !== message.socketId));
        pushCollaborators();
        return;
      case "status":
        setEdited(message.editedSinceVersion);
        return;
      case "version-saved":
        setLatestVersion(message.currentVersion);
        setEdited(message.editedSinceVersion);
        refreshVersions();
        if (message.version && message.version.authorName !== user.name) {
          notify(`${message.version.authorName} saved v${message.currentVersion}: “${message.version.description}”`, "info");
        }
        return;
      case "reset":
        if (message.epoch === epochRef.current) return;
        loadServerState(message, { scroll: true });
        refreshVersions();
        setCompare(null);
        if (message.by !== user.name) {
          notify(message.reason === "restored"
            ? `${message.by} restored v${message.restoredVersion} for everyone.`
            : `${message.by} replaced the drawing with v${message.baseVersion}.`, "info");
        }
        return;
      case "file-added":
        serverFilesRef.current.add(message.id);
        fetchMissingFiles(excalidrawAPI.getSceneElements());
        return;
      case "error":
        notify(message.error || "Live sync error", "error");
        return;
      case "deleted":
        setFatal({ title: "This drawing was deleted", message: "Someone deleted it while you had it open." });
        return;
      case "init":
        handleReconnectInit(message);
        return;
      case "$open":
        return;
      case "$close":
        if (message.code === CLOSE_DELETED) {
          setFatal({ title: "This drawing was deleted", message: "Someone deleted it while you had it open." });
          return;
        }
        if (message.code === CLOSE_NOT_FOUND) {
          setFatal({ title: "Drawing not found", message: "It may have been deleted." });
          return;
        }
        setConnection("reconnecting");
        collaboratorsRef.current.clear();
        setPeers([]);
        pushCollaborators();
        if (!message.opened && message.attempt >= 1) {
          hubApi.me().then((me) => {
            if (me.status !== 401 && me.status !== 403) return;
            session.stop();
            setFatal({ title: "Sign-in required", message: "Your sign-in expired. Reload the page to sign in again; edits that did not reach the server are kept in this browser." });
          });
        }
        return;
      default:
    }
  };
  const onMessageRef = useRef(onMessage);
  onMessageRef.current = onMessage;

  // Once Excalidraw has loaded initialData (isLoading turns false; onChange only fires after that):
  // show the others, fetch images, then take the queued messages. Applied earlier, remote updates
  // would be overwritten by the initial scene.
  useEffect(() => {
    if (!excalidrawAPI) return undefined;
    let attached = false;
    const attach = () => {
      if (attached) return;
      attached = true;
      pushCollaborators();
      fetchMissingFiles(init.elements);
      session.setHandler((message) => onMessageRef.current(message));
    };
    let unsubscribe = () => {};
    if (!excalidrawAPI.getAppState().isLoading) attach();
    else {
      unsubscribe = excalidrawAPI.onChange((elements, appState) => {
        if (appState.isLoading) return;
        unsubscribe();
        attach();
      });
    }
    return () => {
      unsubscribe();
      session.setHandler(null);
    };
  }, [excalidrawAPI, session]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------
  // Versions
  // ---------------------------------------------------------------------------

  const save = useCallback(async (description) => {
    // The snapshot is taken on the server: make sure it has every edit first.
    flush();
    if (!(await session.roundTrip())) return { error: "Not connected to the live drawing. Try again once it reconnects." };
    const response = await hubApi.saveLive(SLIDE_ID, description);
    if (response.status === 201) {
      setSaveOpen(false);
      setLatestVersion(response.data.currentVersion);
      setEdited(false);
      await refreshVersions();
      notify(`Saved v${response.data.currentVersion}`, "success");
      return { ok: true };
    }
    if (response.status === 409 && response.data.code === "no_changes") {
      setSaveOpen(false);
      setEdited(false);
      notify(response.data.error, "info");
      return { ok: false };
    }
    return { error: response.data.error || `Save failed (${response.status})` };
  }, [flush, session, refreshVersions, notify]);

  const restoreVersion = useCallback(async (version) => {
    const warning = `Restore v${version} for everyone? It replaces the live drawing and is saved as a new version. Unsaved live edits are kept in History first.`;
    if (!window.confirm(warning)) return;
    setBusy(true);
    const response = await hubApi.restore(SLIDE_ID, version);
    setBusy(false);
    if (response.status === 201) {
      // The server's "reset" message loads it, here and for everyone else.
      setCompare(null);
      await refreshVersions();
      notify(`Restored v${version} as v${response.data.currentVersion}`, "success");
    } else {
      notify(response.data.error || "Restore failed", response.status === 409 ? "info" : "error");
    }
  }, [notify, refreshVersions]);

  const mergeDraft = useCallback(() => {
    const backup = draftOffer;
    setDraftOffer(null);
    clearDraft(window.localStorage, SLIDE_ID);
    if (!backup) return;
    const merged = mergeRemote(excalidrawAPI.getSceneElementsIncludingDeleted(), backup.elements);
    excalidrawAPI.updateScene({ elements: merged, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    flush();
    notify("Your kept edits were merged in and shared.", "success");
  }, [draftOffer, excalidrawAPI, mergeRemote, flush, notify]);

  // ---------------------------------------------------------------------------
  // AI
  // ---------------------------------------------------------------------------

  /** Records an apply/discard decision: shown in the chat at once, stored on the server. */
  const recordDecision = useCallback((messageId, applied) => {
    if (!messageId) return;
    setAiDecisions((current) => ({ ...current, [messageId]: applied }));
    hubApi.aiSetApplied(SLIDE_ID, messageId, applied).then((response) => {
      if (!response.ok) notify(response.data.error || "Could not save the decision", "error");
    });
  }, [notify]);

  /** Merges the remote updates held back during a preview into `elements`. */
  const takeBufferedRemote = useCallback((elements) => {
    const buffered = remoteBufferRef.current.splice(0);
    let merged = elements;
    let background;
    for (const message of buffered) {
      if (message.elements?.length) merged = mergeRemote(merged, message.elements);
      if (message.viewBackgroundColor) background = message.viewBackgroundColor;
    }
    return { merged, background, changed: buffered.length > 0 };
  }, [mergeRemote]);

  /**
   * Keeps the previewed answer as one undoable step: back to the state before the preview without
   * history (plus whatever others changed meanwhile), then the result with history, so Ctrl/Cmd+Z
   * returns to exactly what was there before the AI edit. Sharing happens through onChange.
   */
  const applyAiPreview = useCallback(() => {
    const preview = aiPreviewRef.current;
    if (!preview) return;
    aiPreviewRef.current = null;
    setAiPreview(null);
    const { merged, background, changed } = takeBufferedRemote(preview.before);
    // Others edited while the preview was open: apply the answer to the current drawing instead.
    const next = changed ? applyChanges(merged, preview.changes, convertToExcalidrawElements) : preview.next;
    excalidrawAPI.updateScene({ elements: merged, ...(background ? { appState: { viewBackgroundColor: background } } : {}), captureUpdate: CaptureUpdateAction.NEVER });
    excalidrawAPI.updateScene({ elements: next, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    if (changed) fetchMissingFiles(merged);
    recordDecision(preview.messageId, true);
  }, [excalidrawAPI, takeBufferedRemote, fetchMissingFiles, recordDecision]);

  const discardAiPreview = useCallback(() => {
    const preview = aiPreviewRef.current;
    if (!preview) return;
    aiPreviewRef.current = null;
    setAiPreview(null);
    const { merged, background, changed } = takeBufferedRemote(preview.before);
    excalidrawAPI.updateScene({ elements: merged, ...(background ? { appState: { viewBackgroundColor: background } } : {}), captureUpdate: CaptureUpdateAction.NEVER });
    if (changed) fetchMissingFiles(merged);
    recordDecision(preview.messageId, false);
  }, [excalidrawAPI, takeBufferedRemote, fetchMissingFiles, recordDecision]);

  const toggleAiPreviewFirst = useCallback((value) => {
    setAiPreviewFirst(value);
    try {
      window.localStorage.setItem(PREVIEW_KEY, value ? "1" : "0");
    } catch {}
  }, []);

  /**
   * One chat turn: sends the prompt, the conversation id and a summary of the canvas, then shows
   * the answer as a preview or applies it as one undoable step. Only this person's canvas is
   * read-only meanwhile; other people's edits keep arriving. An applied answer is shared like any
   * other edit. Progress events (model, rounds, thinking) go to `onProgress` while it runs.
   * Returns the API response for the chat to display.
   */
  const sendAiMessage = useCallback(async (prompt, conversationId, onProgress = () => {}, signal = undefined, choice = {}) => {
    // Writing on while a preview is open means "keep it": apply it, then send.
    if (aiPreviewRef.current) applyAiPreview();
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
      await loadFontsFor(changes);
      const before = excalidrawAPI.getSceneElementsIncludingDeleted();
      const next = applyChanges(before, changes, convertToExcalidrawElements);
      const messageId = changes.messages?.[1]?.id;
      if (aiPreviewFirst) {
        // Shown, not applied: no history, not shared, canvas read-only until Apply or Discard.
        flush(); // share any edit still waiting before the canvas switches to the preview
        const preview = { messageId, before, next, changes, counts: { added: changes.add.length, updated: changes.update.length, deleted: changes.delete.length } };
        aiPreviewRef.current = preview;
        setAiPreview(preview);
        excalidrawAPI.updateScene({ elements: previewElements(before, next), captureUpdate: CaptureUpdateAction.NEVER });
      } else {
        excalidrawAPI.updateScene({ elements: next, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
        recordDecision(messageId, true);
      }
      if (changes.add?.length) excalidrawAPI.scrollToContent(undefined, { fitToContent: true, animate: true });
      // On a phone the chat covers the canvas: close it to show the result (and the preview bar).
      // A question asked back stays visible through the badge on the AI button.
      if (window.matchMedia(PHONE_QUERY).matches) {
        setAiOpen(false);
        notify(`${changes.message || `${count} change(s) ready.`}${changes.followUp ? " Tap AI to continue." : ""}`, "success");
      }
    }
    return response;
  }, [excalidrawAPI, notify, aiPreviewFirst, applyAiPreview, recordDecision, flush]);

  /**
   * Excalidraw handles shortcuts on its own container, so Ctrl/Cmd+Z typed in the chat would undo
   * the textarea instead. Re-dispatch it there (React picks it up through event delegation).
   */
  const forwardShortcutToCanvas = useCallback((event) => {
    // While previewing, undo means "not this": discard the preview.
    if (aiPreviewRef.current && event.key.toLowerCase() === "z" && !event.shiftKey) {
      discardAiPreview();
      return;
    }
    const container = document.querySelector(".hh-canvas .excalidraw-container");
    container?.dispatchEvent(new KeyboardEvent("keydown", {
      key: event.key, code: event.code, keyCode: event.keyCode, metaKey: event.metaKey, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey, bubbles: true, cancelable: true,
    }));
  }, [discardAiPreview]);

  const openSave = useCallback(() => {
    if (aiPreviewRef.current) {
      notify("Apply or discard the AI preview first.");
      return;
    }
    if (connection !== "live") {
      notify("Not connected to the live drawing. Save once it reconnects.");
      return;
    }
    setSaveOpen(true);
  }, [notify, connection]);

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

  // Everything is on the server within a moment; only edits made while offline need a warning.
  useEffect(() => {
    const onBeforeUnload = (event) => {
      if (flushTimer.current) flush();
      if (!pendingRef.current) return;
      if (excalidrawAPI) {
        saveDraft(window.localStorage, SLIDE_ID, { epoch: epochRef.current, elements: excalidrawAPI.getSceneElementsIncludingDeleted() });
        draftWrittenRef.current = true;
      }
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [excalidrawAPI, flush]);

  if (fatal) return <Message title={fatal.title}>{fatal.message}</Message>;

  let status;
  if (connection !== "live") {
    status = { tone: " warn", text: pending ? "Offline · edits kept on this device" : "Reconnecting…", title: "Edits made now are shared when the connection is back." };
  } else if (edited) {
    status = { tone: " dirty", text: `Live · edited since v${latestVersion}`, title: "Everyone sees these edits. Save version to name a point in History." };
  } else {
    status = { tone: "", text: `Live · saved as v${latestVersion}`, title: "The live drawing matches the latest version." };
  }

  return (
    <div className={`hh-app${aiPreview ? " hh-has-preview" : ""}`}>
      <header className="hh-topbar">
        <a className="hh-back" href={`/#${encodeURIComponent(slide.categoryId)}`}>← Hub</a>
        <div className="hh-title">
          <strong>{slide.title}</strong>
          <span className="hh-muted hh-small">{slide.categoryName} · owner {slide.ownerName}</span>
        </div>
        <span className="hh-badge" title="Latest saved version">v{latestVersion}</span>
        <span className={`hh-status${status.tone}`} title={status.title}>
          <span className={`hh-live-dot${connection === "live" ? "" : " off"}`} aria-hidden="true" />{status.text}
        </span>
        {draftUnavailable && pending && <span className="hh-muted hh-small" title="The drawing is too large to back up in this browser">No local backup</span>}
        <People peers={peers} />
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
          <a className="hh-btn" href={slide.downloadUrl} title="Download the latest saved version">Download</a>
          <button
            type="button"
            className={`hh-btn${edited ? " hh-btn-primary" : ""}`}
            onClick={openSave}
            disabled={connection !== "live"}
            title="Save the live drawing as a named version in History (Ctrl/Cmd+S)"
          >Save version</button>
        </div>
      </header>

      {draftOffer && excalidrawAPI && (
        <div className="hh-banner warn">
          <span>
            This browser kept edits from {relativeTime(draftOffer.savedAt)} that did not reach the server
            {draftOffer.epoch !== epochRef.current ? " (the drawing has been restored to another version since)" : ""}.
          </span>
          <button type="button" className="hh-btn" onClick={mergeDraft}>Merge them in</button>
          <button type="button" className="hh-btn" onClick={() => { clearDraft(window.localStorage, SLIDE_ID); setDraftOffer(null); }}>Discard</button>
        </div>
      )}

      <main className="hh-main">
        <div className="hh-canvas">
          <Excalidraw
            excalidrawAPI={setExcalidrawAPI}
            initialData={{
              elements: init.elements,
              appState: init.viewBackgroundColor ? { viewBackgroundColor: init.viewBackgroundColor } : {},
              scrollToContent: true,
            }}
            onChange={handleChange}
            onPointerUpdate={handlePointerUpdate}
            isCollaborating
            name={slide.title}
            validateEmbeddable={false}
            UIOptions={{ canvasActions: { saveToActiveFile: false } }}
            // Controlled only while AI runs; undefined hands view mode back to the user.
            viewModeEnabled={aiBusy || aiPreview ? true : undefined}
          />
          {aiPreview && (
            <AiPreviewBar
              counts={aiPreview.counts}
              onApply={applyAiPreview}
              onDiscard={discardAiPreview}
              onChat={aiOpen ? null : () => setAiOpen(true)}
            />
          )}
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
            preview={aiPreview ? { messageId: aiPreview.messageId } : null}
            onApplyPreview={applyAiPreview}
            onDiscardPreview={discardAiPreview}
            decisions={aiDecisions}
            previewFirst={aiPreviewFirst}
            onPreviewFirstChange={toggleAiPreviewFirst}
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
            baseVersion={latestVersion}
            downloadUrl={(version) => hubApi.versionDownloadUrl(SLIDE_ID, version)}
            onSelect={(version) => setCompare({ from: version - 1, to: version })}
            onClose={() => setHistoryOpen(false)}
            onRefresh={refreshVersions}
          />
        )}
      </main>

      {saveOpen && (
        <SaveDialog baseVersion={latestVersion} onSave={(description) => save(description)} onClose={() => setSaveOpen(false)} />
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
          onRestore={restoreVersion}
          busy={busy}
        />
      )}
      {toast && <div className={`hh-toast ${toast.tone}`} role="status" key={toast.id}>{toast.message}</div>}
      <span hidden data-user={user.email} />
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Root />);
