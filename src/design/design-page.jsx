// /design/<slideId>: the hub's top bar (Save version, History, Download) around the Penpot workspace,
// which runs in an iframe from PENPOT_HOST. The page keeps a presence heartbeat so the server can
// autosave after the last person leaves, and notices when someone restores another version.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { hubApi } from "../editor/api.js";
import { AiChat } from "../editor/AiChat.jsx";
import { Crumbs, DownloadButton, RightPanelToggle, VersionChip } from "../editor/topbar.jsx";
import { HistoryPanel, SaveDialog } from "../editor/panels.jsx";
import { McpModal } from "./McpModal.jsx";
import { abandonedToClear, autoConnectView, bytesToBase64, cleanupKeep, createDesignBridge, createReconciler, ensureConnected, imageIdsInChanges, nextAutoload } from "./ai-bridge.js";
import "../editor/styles.css";
import "./styles.css";

const SLIDE_ID = decodeURIComponent(window.location.pathname.split("/").pop() || "");
const TAB_ID = (crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);
const HEARTBEAT_MS = 10_000;

const MANIFEST_URL = `${window.location.origin}/penpot-plugin/manifest.json`;
const noop = () => {};
const RIGHT_PANEL_KEY = "hub-design-right-panel-hidden";
const readRightPanelHidden = () => { try { return window.localStorage.getItem(RIGHT_PANEL_KEY) === "1"; } catch { return false; } };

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
  importReport: (slideId) => fetch(`/api/designs/${encodeURIComponent(slideId)}/import-report`, {
    credentials: "same-origin",
  }).then((response) => (response.ok ? response.json() : null)).catch(() => null),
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
  // AI chat & MCP: the plugin bridge, whether the plugin is connected, and the open (not yet applied) preview.
  const [ai, setAi] = useState(null); // { enabled, model, usage, choices } from /api/auth/me
  const [mcp, setMcp] = useState(null); // { url } when mcpEnabled is true from /api/auth/me
  const [mcpOpen, setMcpOpen] = useState(false);
  const [importInfo, setImportInfo] = useState(null); // { importSource, report, hasSourceFig, sourceFigUrl }
  const [importReportOpen, setImportReportOpen] = useState(() => new URLSearchParams(window.location.search).get("imported") === "1");
  const [mcpWsConnected, setMcpWsConnected] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [pluginConnected, setPluginConnected] = useState(false);
  const pluginConnectedRef = useRef(false);
  const mcpWsRef = useRef(null);
  const [aiPreview, setAiPreview] = useState(null); // { messageId, groupId, changes }
  const [aiDecisions, setAiDecisions] = useState({});
  const [aiNotice, setAiNotice] = useState(null);
  const [toast, setToast] = useState(null);
  const [copied, setCopied] = useState(false);
  // Penpot's gate script installs and opens the plugin by itself: its last state and when it first reported.
  const [autoload, setAutoload] = useState(null); // { state, since }
  const [, setClock] = useState(0);
  const [rightHidden, setRightHidden] = useState(readRightPanelHidden);
  const frameRef = useRef(null);
  const bridgeRef = useRef(null);
  const aiPreviewRef = useRef(null);
  const aiBusyRef = useRef(false);
  // An apply or discard is waiting for the plugin: a second click must not run it again.
  const applyingRef = useRef(false);
  const discardingRef = useRef(false);
  const reconcilerRef = useRef(null);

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
      // Allow ?wasm=0 on /design/<id> as an escape hatch for GPUs with broken WebGL drivers.
      if (new URLSearchParams(window.location.search).get("wasm") === "0" && session.data.workspaceUrl) {
        try {
          const u = new URL(session.data.workspaceUrl);
          u.searchParams.set("wasm", "false");
          session.data.workspaceUrl = u.toString();
        } catch {}
      }
      fileIdRef.current = session.data.penpotFileId;
      setState({ phase: "ready", slide: slide.data.slide, session: session.data });
      loadVersions();
      if (slide.data.slide.importSource || new URLSearchParams(window.location.search).get("imported") === "1") {
        designApi.importReport(SLIDE_ID).then((info) => {
          if (info && (info.report || info.hasSourceFig)) setImportInfo(info);
        });
      }
      const me = await hubApi.me();
      if (me.ok) {
        if (me.data.aiEnabled === true) setAi({ model: me.data.aiModel || null, usage: me.data.aiUsage || null, choices: me.data.aiChoices || null });
        if (me.data.mcpEnabled === true) setMcp({ url: me.data.mcpUrl || `${window.location.origin}/mcp` });
      }
    })();
  }, [loadVersions]);

  const notify = useCallback((message, tone = "info") => setToast({ message, tone, id: Date.now() }), []);
  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), toast.tone === "error" ? 6000 : 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  const setPreview = useCallback((preview) => {
    aiPreviewRef.current = preview;
    setAiPreview(preview);
  }, []);

  const recordDecision = useCallback((messageId, applied) => {
    if (!messageId) return;
    setAiDecisions((current) => ({ ...current, [messageId]: applied }));
    hubApi.aiSetApplied(SLIDE_ID, messageId, applied).then((response) => {
      if (!response.ok) notify(response.data.error || "Could not save the decision", "error");
    });
  }, [notify]);

  const pluginWanted = Boolean(ai || mcp);

  // Ask the gate script inside Penpot to open the plugin again.
  const reconnectPlugin = useCallback(() => {
    if (state.phase !== "ready") return;
    let penpotOrigin;
    try { penpotOrigin = new URL(state.session.workspaceUrl).origin; } catch { return; }
    setAutoload({ state: "waiting", since: Date.now() });
    try { frameRef.current?.contentWindow?.postMessage({ type: "hub-ai:open" }, penpotOrigin); } catch {}
  }, [state]);

  // The bridge to the HTML Hub AI plugin (used by built-in AI chat and Remote MCP).
  useEffect(() => {
    if (!pluginWanted || !fileIdRef.current) return undefined;
    const bridge = createDesignBridge({ fileId: fileIdRef.current });
    bridgeRef.current = bridge;
    // Preview groups in the file that no live page shows (their tab was reloaded or closed): remove them through the
    // plugin, then clear their registry entries so saves are no longer blocked. Runs when the plugin connects and
    // after every heartbeat; never while a send, apply or discard of this page is in flight (it waits for them).
    const reconciler = createReconciler(async (stillFree) => {
      if (!bridge.connected) return;
      const listed = await hubApi.aiPreviews(SLIDE_ID);
      if (!listed.ok || !stillFree()) return;
      const local = aiPreviewRef.current?.messageId;
      const { kept } = await bridge.request("cleanup", { keep: cleanupKeep(listed.data.open || [], local) });
      if (!stillFree()) return;
      for (const id of abandonedToClear(listed.data.abandoned, kept, local)) await hubApi.aiPreviewClear(SLIDE_ID, Number(id));
    }, { isBlocked: () => aiBusyRef.current || applyingRef.current || discardingRef.current });
    reconcilerRef.current = reconciler;
    const stop = bridge.onChange((connected) => {
      pluginConnectedRef.current = connected;
      setPluginConnected(connected);
      if (connected && ai) reconciler.trigger();
    });
    const stopState = bridge.onStateChange((bridgeState, info) => {
      if (mcpWsRef.current && mcpWsRef.current.readyState === WebSocket.OPEN) {
        try {
          mcpWsRef.current.send(JSON.stringify({
            type: "status",
            state: bridgeState,
            pluginConnected: Boolean(info?.connected),
            handshake: info?.handshake || null,
          }));
        } catch {}
      }
    });
    const stopProgress = bridge.onProgress((progress) => {
      if (mcpWsRef.current && mcpWsRef.current.readyState === WebSocket.OPEN) {
        try {
          mcpWsRef.current.send(JSON.stringify({
            type: "progress",
            requestId: progress.requestId,
            operationId: progress.operationId,
            completedActions: progress.completedActions,
            totalActions: progress.totalActions,
            progress: progress.progress,
            phase: progress.phase,
            tempIdMap: progress.tempIdMap,
          }));
        } catch {}
      }
    });
    return () => {
      stop();
      stopState();
      stopProgress();
      bridge.close();
      bridgeRef.current = null;
      reconcilerRef.current = null;
      pluginConnectedRef.current = false;
      setPluginConnected(false);
    };
  }, [pluginWanted, ai, setPreview]);

  // Remote MCP WebSocket bridge: relays commands from Claude Desktop / ChatGPT to the Penpot plugin in this tab.
  useEffect(() => {
    if (state.phase !== "ready" || !mcp) return undefined;
    let disposed = false;
    let retryMs = 1000;
    let retryTimer = null;
    let pingTimer = null;
    let pongTimer = null;
    const inflightByWsReq = new Map(); // ws requestId -> plugin requestId / operationId

    const wsUrl = () => {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      return `${proto}//${window.location.host}/ws/mcp-bridge?slideId=${encodeURIComponent(SLIDE_ID)}&tabId=${encodeURIComponent(TAB_ID)}`;
    };

    const sendJson = (ws, payload) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify(payload)); } catch {}
      }
    };

    const connect = () => {
      if (disposed) return;
      const ws = new WebSocket(wsUrl());
      mcpWsRef.current = ws;

      ws.addEventListener("open", () => {
        if (disposed) { ws.close(); return; }
        retryMs = 1000;
        setMcpWsConnected(true);
        const bridge = bridgeRef.current;
        sendJson(ws, {
          type: "status",
          state: bridge?.state || (pluginConnectedRef.current ? "CONNECTED" : "CONNECTING"),
          pluginConnected: pluginConnectedRef.current,
          handshake: bridge?.handshake || null,
        });
        pingTimer = setInterval(() => {
          sendJson(ws, { type: "ping", ts: Date.now() });
          clearTimeout(pongTimer);
          pongTimer = setTimeout(() => {
            try { ws.close(4000, "Pong timeout"); } catch {}
          }, 10_000);
        }, 15_000);
      });

      ws.addEventListener("message", async (event) => {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "pong") {
          clearTimeout(pongTimer);
          return;
        }
        if (msg.type === "navigate" && typeof msg.url === "string" && /^\/design\/[a-z0-9-]+$/i.test(msg.url)) {
          if (aiPreviewRef.current) return;
          window.location.assign(msg.url);
          return;
        }
        if (msg.type === "focus") {
          try { window.focus(); } catch {}
          sendJson(ws, { type: "active" });
          return;
        }
        if (msg.type === "close") {
          try { window.close(); } catch {}
          return;
        }
        if (msg.type === "reconnect") {
          bridgeRef.current?.markReconnecting();
          reconnectPlugin();
          return;
        }
        if (msg.type === "cancel-op" && typeof msg.operationId === "string") {
          bridgeRef.current?.sendCancel(msg.operationId, msg.rollback !== false);
          return;
        }
        if (msg.type !== "request" || typeof msg.requestId !== "string") return;
        const bridge = bridgeRef.current;
        if (!bridge?.connected) {
          sendJson(ws, { type: "response", requestId: msg.requestId, ok: false, code: "PLUGIN_DISCONNECTED", error: "Penpot plugin is not connected in this tab." });
          return;
        }
        const timeoutMs = msg.action === "mcp-apply" || msg.action === "mcp-export-batch"
          ? 45_000
          : msg.action === "mcp-export-png"
            ? 35_000
            : 25_000;
        if (msg.action === "mcp-apply") notify("MCP client editing canvas…");
        const payload = msg.operationId ? { ...(msg.payload || {}), operationId: msg.operationId } : (msg.payload || {});
        // Relay plugin progress frames stamped with the server's requestId.
        const stopForward = bridge.onProgress((p) => {
          if (msg.operationId && p.operationId === msg.operationId) {
            sendJson(ws, {
              type: "progress",
              requestId: msg.requestId,
              operationId: p.operationId,
              completedActions: p.completedActions,
              totalActions: p.totalActions,
              progress: p.progress,
              phase: p.phase,
              tempIdMap: p.tempIdMap,
            });
          }
        });
        inflightByWsReq.set(msg.requestId, msg.operationId || null);
        try {
          const data = await bridge.request(msg.action, payload, timeoutMs);
          sendJson(ws, { type: "response", requestId: msg.requestId, ok: true, data });
        } catch (error) {
          sendJson(ws, { type: "response", requestId: msg.requestId, ok: false, error: error?.message || "Plugin request failed" });
        } finally {
          stopForward();
          inflightByWsReq.delete(msg.requestId);
        }
      });

      ws.addEventListener("close", () => {
        clearInterval(pingTimer);
        clearTimeout(pongTimer);
        if (mcpWsRef.current === ws) mcpWsRef.current = null;
        setMcpWsConnected(false);
        if (!disposed) {
          const jitter = Math.round(retryMs * (0.8 + Math.random() * 0.4));
          retryTimer = setTimeout(connect, jitter);
          retryMs = Math.min(15_000, Math.round(retryMs * 2));
        }
      });

      ws.addEventListener("error", () => {
        try { ws.close(); } catch {}
      });
    };

    const markActive = () => {
      if (document.visibilityState === "visible") sendJson(mcpWsRef.current, { type: "active" });
    };
    window.addEventListener("focus", markActive);
    document.addEventListener("visibilitychange", markActive);
    connect();

    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      clearInterval(pingTimer);
      clearTimeout(pongTimer);
      window.removeEventListener("focus", markActive);
      document.removeEventListener("visibilitychange", markActive);
      if (mcpWsRef.current) {
        try { mcpWsRef.current.close(); } catch {}
        mcpWsRef.current = null;
      }
      setMcpWsConnected(false);
    };
  }, [state.phase, mcp, notify, reconnectPlugin]);

  // A decision is recorded (and saves unblocked) only after the plugin confirms it; otherwise the preview stays open.
  // Attached pictures as the plugin needs them ({ name, mime, data: base64 }), fetched once per page.
  const mediaCacheRef = useRef(new Map());
  const mediaFor = useCallback(async (changes) => {
    const ids = imageIdsInChanges(changes);
    if (!ids.length) return undefined;
    const media = {};
    for (const imageId of ids) {
      if (!mediaCacheRef.current.has(imageId)) {
        const picture = await hubApi.aiImageBytes(SLIDE_ID, imageId);
        if (!picture) throw new Error(`the attached image ${imageId} could not be loaded`);
        mediaCacheRef.current.set(imageId, { name: imageId, mime: picture.mime, data: bytesToBase64(picture.bytes) });
      }
      media[imageId] = mediaCacheRef.current.get(imageId);
    }
    return media;
  }, []);

  const applyAiPreview = useCallback(async () => {
    const preview = aiPreviewRef.current;
    const bridge = bridgeRef.current;
    if (!preview || applyingRef.current || discardingRef.current) return;
    applyingRef.current = true;
    try {
      ensureConnected(bridge);
      // The plugin answers { alreadyApplied: true } when this group was applied before (e.g. the first reply was
      // lost): that is a success too, with nothing added twice.
      // Pictures go along again in case the plugin restarted since the preview (it uploads each one only once).
      const media = await mediaFor(preview.changes);
      const result = await bridge.request("apply", { changes: preview.changes, groupId: preview.groupId, media }, media ? 60_000 : undefined);
      setPreview(null);
      recordDecision(preview.messageId, true);
      const notes = [];
      if (result?.skipped?.length) notes.push(`${result.skipped.length} change(s) were skipped because those shapes changed or no longer exist: ${result.skipped.join(", ")}`);
      if (result?.unmoved?.length) notes.push(`${result.unmoved.length} shape(s) could not be moved out of their board (Penpot plugin limit): ${result.unmoved.join(", ")}`);
      setAiNotice(notes.length ? notes.join(" ") : null);
      // The plugin judges "changed since" against its last summary: refresh it after every apply.
      bridge.request("summary-request", {}).catch(noop);
    } catch (error) {
      notify(`Could not apply (the preview stays open, try again or discard it): ${error.message}`, "error");
    } finally {
      applyingRef.current = false;
      reconcilerRef.current?.resume();
    }
  }, [notify, recordDecision, setPreview, mediaFor]);

  const discardAiPreview = useCallback(async () => {
    const preview = aiPreviewRef.current;
    const bridge = bridgeRef.current;
    if (!preview || applyingRef.current || discardingRef.current) return;
    discardingRef.current = true;
    try {
      ensureConnected(bridge);
      await bridge.request("discard", { groupId: preview.groupId });
    } catch (error) {
      notify(`Could not remove the preview (it stays open, try again): ${error.message}`, "error");
      return;
    } finally {
      discardingRef.current = false;
      reconcilerRef.current?.resume();
    }
    setPreview(null);
    recordDecision(preview.messageId, false);
  }, [notify, recordDecision, setPreview]);

  /** One chat turn: summary from the plugin, the AI call, then the answer's changes shown as a preview. */
  const sendAiMessage = useCallback(async (prompt, conversationId, onProgress = noop, signal = undefined, choice = {}, images = [], options = {}) => {
    const bridge = bridgeRef.current;
    if (!bridge?.connected) {
      notify("Open Plugins → HTML Hub AI in Penpot first.", "error");
      return null;
    }
    // Writing on while a preview is open means "keep it": apply it, then send.
    if (aiPreviewRef.current) await applyAiPreview();
    if (aiPreviewRef.current) return null; // the apply was not confirmed: the preview stays open
    aiBusyRef.current = true;
    setAiBusy(true);
    try {
      let elements;
      try {
        elements = await bridge.request("summary-request", {});
      } catch (error) {
        notify(`Could not read the page: ${error.message}`, "error");
        return null;
      }
      const body = { prompt, elements, conversationId: conversationId || undefined, model: choice.model, effort: choice.effort, images: images.length ? images : undefined, ...(options.web ? { web: true } : {}) };
      const response = await hubApi.aiEditStream(SLIDE_ID, body, onProgress, signal);
      if (response.aborted) return response;
      if (!response.ok) {
        if (!Array.isArray(response.data.messages)) notify(response.data.error || `AI edit failed (${response.status})`, "error");
        return response;
      }
      const changes = response.data;
      const count = (changes.add?.length || 0) + (changes.update?.length || 0) + (changes.delete?.length || 0);
      const messageId = changes.messages?.[1]?.id;
      if (count > 0 && messageId) {
        try {
          const proposed = { add: changes.add, update: changes.update, delete: changes.delete };
          const media = await mediaFor(proposed);
          const groupId = await bridge.request("preview", { changes: proposed, messageId: String(messageId), media }, media ? 60_000 : undefined);
          const opened = await hubApi.aiPreviewOpen(SLIDE_ID, messageId, groupId, TAB_ID);
          if (!opened.ok) {
            bridge.request("discard", { groupId }).catch(noop);
            notify(opened.data.error || "Could not register the preview", "error");
          } else {
            setPreview({ messageId, groupId, changes: { add: changes.add, update: changes.update, delete: changes.delete } });
          }
        } catch (error) {
          notify(`Could not show the preview: ${error.message}`, "error");
        }
      }
      return response;
    } finally {
      aiBusyRef.current = false;
      setAiBusy(false);
      reconcilerRef.current?.resume();
    }
  }, [notify, applyAiPreview, setPreview, mediaFor]);

  const copyManifest = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(MANIFEST_URL);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      notify("Copy failed: select the URL and copy it by hand.", "error");
    }
  }, [notify]);

  // Presence: every HEARTBEAT_MS while open, "leaving" when the tab goes away.
  useEffect(() => {
    if (state.phase !== "ready") return undefined;
    const beat = async () => {
      const result = await designApi.presence(SLIDE_ID, { tabId: TAB_ID });
      if (!result) return;
      setOthers(result.others);
      if (fileIdRef.current && result.penpotFileId !== fileIdRef.current) setReplaced(true);
      // Previews whose tab is gone are only cleaned up by a page with the plugin running: check on every heartbeat.
      if (bridgeRef.current?.connected) reconcilerRef.current?.trigger();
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
        if (state.phase === "ready" && !aiPreviewRef.current) setSaveOpen(true);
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
      else if (event.data.type === "penpot-gate:ai-autoload" && typeof event.data.state === "string") {
        setAutoload((previous) => nextAutoload(previous, event.data.state, Date.now()));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [state]);

  // Re-render when the auto-connect wait runs out, so the panel falls back to the manual steps.
  const autoloadState = autoload?.state ?? null;
  const autoloadSince = autoload?.since ?? 0;
  useEffect(() => {
    if (pluginConnected || autoConnectView({ pluginConnected, autoload: autoloadState, waitedMs: Date.now() - autoloadSince }) !== "connecting") return undefined;
    const timer = setTimeout(() => setClock((n) => n + 1), Math.max(0, autoloadSince + 30_000 - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [pluginConnected, autoloadState, autoloadSince]);

  // The gate script waits for the page to ask: install/open the plugin when built-in AI or Remote MCP is enabled.
  // Proactively sends hub-ai:ping + hub-ai:want on ready, on iframe load, and whenever autoload reports "waiting"
  // so no race condition can leave the plugin uninitialized.
  useEffect(() => {
    if (!pluginWanted || state.phase !== "ready") return undefined;
    let penpotOrigin;
    try { penpotOrigin = new URL(state.session.workspaceUrl).origin; } catch { return undefined; }
    const poke = () => {
      try {
        frameRef.current?.contentWindow?.postMessage({ type: "hub-ai:ping" }, penpotOrigin);
        frameRef.current?.contentWindow?.postMessage({ type: "hub-ai:want" }, penpotOrigin);
      } catch {}
    };
    poke();
    const frame = frameRef.current;
    frame?.addEventListener("load", poke);
    return () => frame?.removeEventListener("load", poke);
  }, [pluginWanted, autoloadState, autoloadSince, state]);

  // Automatic plugin reconnect with backoff if the plugin fails to connect or drops unexpectedly.
  const autoRetryCountRef = useRef(0);
  useEffect(() => {
    if (pluginConnected) {
      autoRetryCountRef.current = 0;
      return undefined;
    }
    if (!pluginWanted || state.phase !== "ready") return undefined;
    if (autoloadState === "unavailable" || autoloadState === "installing") return undefined;
    if (autoRetryCountRef.current >= 3) return undefined;
    const delays = [12_000, 15_000, 20_000];
    const delay = delays[autoRetryCountRef.current] || 20_000;
    const timer = setTimeout(() => {
      if (pluginConnectedRef.current) return;
      autoRetryCountRef.current += 1;
      reconnectPlugin();
    }, delay);
    return () => clearTimeout(timer);
  }, [pluginConnected, pluginWanted, state.phase, autoloadState, reconnectPlugin]);

  // Tell the gate script whether to hide Penpot's right sidebar: when it changes, when Penpot (re)loads, and when the
  // gate script reports in (it posts penpot-gate:ai-autoload after each load).
  const phase = state.phase;
  const workspaceUrl = state.session?.workspaceUrl;
  const sendRightPanel = useCallback(() => {
    let penpotOrigin;
    try { penpotOrigin = new URL(workspaceUrl).origin; } catch { return; }
    try { frameRef.current?.contentWindow?.postMessage({ type: "hub-ui:right-panel", hidden: rightHidden }, penpotOrigin); } catch {}
  }, [workspaceUrl, rightHidden]);
  useEffect(() => {
    if (phase !== "ready") return undefined;
    sendRightPanel();
    const frame = frameRef.current;
    frame?.addEventListener("load", sendRightPanel);
    return () => frame?.removeEventListener("load", sendRightPanel);
  }, [phase, sendRightPanel, autoloadSince, autoloadState]);
  const toggleRightPanel = useCallback(() => {
    setRightHidden((hidden) => {
      try { window.localStorage.setItem(RIGHT_PANEL_KEY, hidden ? "0" : "1"); } catch {}
      return !hidden;
    });
  }, []);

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
  const connectView = autoConnectView({ pluginConnected, autoload: autoloadState, waitedMs: Date.now() - autoloadSince });
  return (
    <div className="hh-app">
      <header className="hh-topbar">
        <Crumbs slide={slide} />
        <VersionChip version={latestVersion} open={historyOpen} onClick={() => setHistoryOpen((open) => !open)} />
        {others.length > 0 && <span className="hh-muted hh-small" title="Also has this design open">With {others.join(", ")}</span>}
        {notice && <span className={`hh-status${notice.tone}`}>{notice.text}</span>}
        <div className="hh-topbar-actions">
          {importInfo?.report && (
            <button
              type="button"
              className={`hh-btn${importReportOpen ? " active" : ""}`}
              onClick={() => setImportReportOpen((open) => !open)}
              title="View Figma conversion report and download original .fig file"
            >Import report{importInfo.report.warnings?.length ? ` (${importInfo.report.warnings.length})` : ""}</button>
          )}
          {mcp && (
            <button
              type="button"
              className={`hh-btn hh-ai-pill${mcpOpen ? " active" : ""}`}
              onClick={() => setMcpOpen(true)}
              title={mcpWsConnected && pluginConnected ? "MCP connected — click to connect Claude Desktop or ChatGPT" : "Connect Claude Desktop or ChatGPT via MCP"}
              aria-label="MCP"
              aria-pressed={mcpOpen}
            ><span aria-hidden="true">⇄</span> MCP</button>
          )}
          {ai && (
            <button type="button" className={`hh-btn hh-ai-pill${aiOpen ? " active" : ""}${aiBusy ? " busy" : ""}`} onClick={() => setAiOpen((open) => !open)} title="Chat with AI about this design" aria-label="AI" aria-pressed={aiOpen}><span aria-hidden="true">✦</span> AI</button>
          )}
          <RightPanelToggle hidden={rightHidden} onClick={toggleRightPanel} />
          <DownloadButton href={slide.downloadUrl} title="Download the latest saved version (.penpot)" />
          <button type="button" className="hh-btn hh-btn-primary" disabled={Boolean(aiPreview)} onClick={() => setSaveOpen(true)} title={aiPreview ? "Apply or discard the AI preview first" : "Save the Penpot file as a named version in History (Ctrl/Cmd+S)"}>Save version</button>
        </div>
      </header>

      {replaced && (
        <div className="hh-banner warn">
          <span>Someone restored another version of this design. Reload to keep working on it.</span>
          <button type="button" className="hh-btn" onClick={() => window.location.reload()}>Reload</button>
        </div>
      )}
      {aiNotice && (
        <div className="hh-banner warn" role="status">
          <span>{aiNotice}</span>
          <button type="button" className="hh-btn" onClick={() => setAiNotice(null)}>Dismiss</button>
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
          <iframe ref={frameRef} className="hh-design-frame" title={`Penpot: ${slide.title}`} src={session.workspaceUrl} allow="clipboard-read; clipboard-write" />
        </div>
        {ai && !pluginConnected && (aiOpen || aiPreview) && (
          <aside className="hh-chat hh-plugin-help" aria-label="AI chat">
            <header className="hh-chat-head">
              <strong className="hh-chat-title">AI chat</strong>
              <button type="button" className="hh-link hh-chat-close" onClick={() => setAiOpen(false)} aria-label="Close AI chat">✕</button>
            </header>
            <div className="hh-plugin-help-body">
              {connectView === "connecting" ? (
                <>
                  <p><strong>Connecting AI…</strong></p>
                  <p className="hh-muted hh-small">Setting up the AI plugin in Penpot. The first time takes up to 30 seconds and reloads the design once.</p>
                </>
              ) : (
                <>
                  <p>The AI could not connect by itself. Try again, or in Penpot open <strong>Plugins → HTML Hub AI</strong>. If it is not listed, install it from this manifest URL:</p>
                  <button type="button" className="hh-btn hh-btn-primary" onClick={reconnectPlugin}>Reconnect</button>
                  <input readOnly value={MANIFEST_URL} onFocus={(event) => event.target.select()} aria-label="Plugin manifest URL" />
                  <button type="button" className="hh-btn" onClick={copyManifest}>{copied ? "Copied" : "Copy URL"}</button>
                </>
              )}
              {aiPreview && (
                <div className="hh-banner warn">
                  <span>An AI preview is still open in Penpot. Reconnect the plugin to apply or discard it.</span>
                  <button type="button" className="hh-btn hh-btn-primary" onClick={applyAiPreview}>Apply</button>
                  <button type="button" className="hh-btn" onClick={discardAiPreview}>Discard</button>
                </div>
              )}
              <p className="hh-muted hh-small">This panel switches to the chat as soon as the plugin is running.</p>
            </div>
          </aside>
        )}
        {ai && (
          <AiChat
            slideId={SLIDE_ID}
            aiModel={ai.model}
            aiUsage={ai.usage}
            aiChoices={ai.choices}
            open={aiOpen && pluginConnected}
            busy={aiBusy}
            onSend={sendAiMessage}
            onAttachImage={(file) => hubApi.aiImageUpload(SLIDE_ID, file)}
            webResearch
            preview={aiPreview ? { messageId: aiPreview.messageId } : null}
            onApplyPreview={applyAiPreview}
            onDiscardPreview={discardAiPreview}
            decisions={aiDecisions}
            previewFirst
            onUndoShortcut={noop}
            onClose={() => setAiOpen(false)}
            notify={notify}
            noun="design"
          />
        )}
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
        {importReportOpen && importInfo?.report && (
          <aside className="hh-chat hh-import-report" aria-label="Figma import report">
            <header className="hh-chat-head">
              <strong className="hh-chat-title">
                {importInfo.importSource === "figma" ? "Figma Import Report" : "Design Import Report"}
              </strong>
              <button type="button" className="hh-link hh-chat-close" onClick={() => setImportReportOpen(false)} aria-label="Close import report">✕</button>
            </header>
            <div className="hh-import-report-body">
              <div className="hh-muted hh-small">
                Source: <strong>{importInfo.report.sourceFileName || slide.title}</strong>
                {importInfo.report.figmaSchemaVersion ? ` · Figma v${importInfo.report.figmaSchemaVersion}` : ""}
                {importInfo.report.durationMs ? ` · ${(importInfo.report.durationMs / 1000).toFixed(1)}s` : ""}
              </div>
              {importInfo.report.stats && (
                <div className="hh-import-stats">
                  {Object.entries({
                    Pages: importInfo.report.stats.pages,
                    Frames: importInfo.report.stats.frames,
                    Shapes: importInfo.report.stats.shapes,
                    Vectors: importInfo.report.stats.vectors,
                    Texts: importInfo.report.stats.texts,
                    Images: importInfo.report.stats.images,
                    Components: importInfo.report.stats.components,
                    Variants: importInfo.report.stats.variants,
                    Instances: importInfo.report.stats.instances,
                    Tokens: importInfo.report.stats.tokens,
                    Interactions: importInfo.report.stats.interactions,
                  }).filter(([, v]) => Number(v) > 0).map(([label, val]) => (
                    <span className="hh-import-stat" key={label}><strong>{val}</strong> {label}</span>
                  ))}
                </div>
              )}
              {Array.isArray(importInfo.report.missingFonts) && importInfo.report.missingFonts.length > 0 && (
                <div className="hh-import-section">
                  <h4>Fonts not in Penpot defaults</h4>
                  <p className="hh-muted hh-small">Mapped to Inter fallback. Upload these fonts to Penpot team fonts for exact typography:</p>
                  <ul>
                    {importInfo.report.missingFonts.map((f) => <li key={f}><code>{f}</code></li>)}
                  </ul>
                </div>
              )}
              {Array.isArray(importInfo.report.warnings) && importInfo.report.warnings.length > 0 ? (
                <div className="hh-import-section">
                  <h4>Conversion notes ({importInfo.report.warnings.length})</h4>
                  <ul className="hh-import-warnings">
                    {importInfo.report.warnings.map((w) => (
                      <li key={w.code}>
                        <div><strong>{w.code}</strong> <span className="hh-muted">×{w.count}</span></div>
                        <div className="hh-small">{w.message}</div>
                        {w.sampleNodes?.length > 0 && (
                          <div className="hh-muted hh-small">e.g. {w.sampleNodes.join(", ")}</div>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="hh-small">Converted cleanly with no compatibility warnings.</p>
              )}
              {importInfo.hasSourceFig && importInfo.sourceFigUrl && (
                <a className="hh-btn" href={importInfo.sourceFigUrl} download>Download original .fig</a>
              )}
            </div>
          </aside>
        )}
      </main>

      {toast && <div className={`hh-toast ${toast.tone}`} role="status" key={toast.id}>{toast.message}</div>}
      {saveOpen && <SaveDialog noun="design" baseVersion={latestVersion} onSave={save} onClose={() => setSaveOpen(false)} />}
      {mcpOpen && mcp && (
        <McpModal
          mcpUrl={mcp.url}
          wsConnected={mcpWsConnected}
          pluginConnected={pluginConnected}
          onReconnectPlugin={reconnectPlugin}
          onClose={() => setMcpOpen(false)}
          notify={notify}
        />
      )}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<DesignPage />);
