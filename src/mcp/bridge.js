// Per-user WebSocket bridge between the HTML Hub MCP server and open /design/<slideId> browser tabs.
// Implements an explicit 6-state connection machine, heartbeat tracking, stale session cleanup,
// progress/cancellation routing, active design navigation, and serialized per-slide write queues.
import crypto from "node:crypto";

export const CONNECTION_STATES = Object.freeze({
  DISCONNECTED: "DISCONNECTED",
  CONNECTING: "CONNECTING",
  CONNECTED: "CONNECTED",
  BUSY: "BUSY",
  RECONNECTING: "RECONNECTING",
  ERROR: "ERROR",
});

const VALID_STATES = new Set(Object.values(CONNECTION_STATES));

export class McpBridgeError extends Error {
  constructor(message, code = "bridge_error", details = undefined) {
    super(message);
    this.name = "McpBridgeError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/**
 * @param {{
 *   defaultTimeoutMs?: number,
 *   staleTabMs?: number,
 *   now?: () => number,
 *   publicOrigin?: string | (() => string),
 * }} [options]
 */
export function createMcpBridge({
  defaultTimeoutMs = 25_000,
  staleTabMs = 90_000,
  now = Date.now,
  publicOrigin = "",
} = {}) {
  /** @type {Map<string, Map<string, any>>} */
  const tabsByUser = new Map();
  /** @type {Map<string, { resolve: Function, reject: Function, timer: any, timeoutMs: number, userId: string, tabId: string, action: string, operationId: string | null, onProgress?: Function }>} */
  const pending = new Map();
  /** @type {Map<string, Promise<any>>} */
  const queues = new Map();
  /** @type {Set<{ userId: string, slideId: string, resolve: Function }>} */
  const readyWaiters = new Set();
  /** @type {Map<string, string>} */
  const activeSlideByUser = new Map();
  /** @type {Set<{ userId: string, tabId: string, resolve: Function }>} */
  const closeWaiters = new Set();

  const origin = () => String(typeof publicOrigin === "function" ? publicOrigin() : publicOrigin).replace(/\/+$/, "");
  const designUrl = (slideId) => (origin() ? `${origin()}/design/${encodeURIComponent(slideId)}` : `/design/${encodeURIComponent(slideId)}`);

  function notifyReady(userId, slideId) {
    if (!slideId) return;
    for (const waiter of readyWaiters) {
      if (waiter.userId === userId && waiter.slideId === slideId) {
        readyWaiters.delete(waiter);
        waiter.resolve(true);
      }
    }
  }

  function notifyClosed(userId, tabId) {
    for (const waiter of closeWaiters) {
      if (waiter.userId === userId && waiter.tabId === tabId) {
        closeWaiters.delete(waiter);
        waiter.resolve(true);
      }
    }
  }

  function isTabReady(tab) {
    return Boolean(tab && tab.pluginConnected && (tab.state === CONNECTION_STATES.CONNECTED || tab.state === CONNECTION_STATES.BUSY));
  }

  function pruneStaleTabs(userId) {
    if (!staleTabMs || staleTabMs <= 0) return 0;
    const ts = now();
    const userIds = userId !== undefined ? [String(userId)] : [...tabsByUser.keys()];
    let removed = 0;
    for (const uid of userIds) {
      const userTabs = tabsByUser.get(uid);
      if (!userTabs) continue;
      for (const [tabId, tab] of [...userTabs.entries()]) {
        if (ts - tab.lastHeartbeatAt > staleTabMs) {
          userTabs.delete(tabId);
          removed += 1;
          try { tab.ws.close(1001, "Stale session"); } catch {}
          rejectPendingForTab(uid, tabId, "Design tab session timed out (no heartbeat)");
          notifyClosed(uid, tabId);
        }
      }
      if (!userTabs.size) tabsByUser.delete(uid);
    }
    return removed;
  }

  function waitForReady(userId, slideId, timeoutMs) {
    if (timeoutMs <= 0) return Promise.resolve(false);
    const existing = sortedDesignTabs(userId).find((t) => t.slideId === slideId && isTabReady(t));
    if (existing) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = { userId, slideId, resolve: null };
      const timer = setTimeout(() => {
        readyWaiters.delete(waiter);
        resolve(false);
      }, timeoutMs);
      waiter.resolve = (ready) => {
        clearTimeout(timer);
        resolve(ready);
      };
      readyWaiters.add(waiter);
    });
  }

  function withSlideQueue(slideId, work) {
    const previous = queues.get(slideId) || Promise.resolve();
    const run = previous.catch(() => {}).then(work);
    const tail = run.catch(() => {});
    queues.set(slideId, tail);
    tail.then(() => { if (queues.get(slideId) === tail) queues.delete(slideId); });
    return run;
  }

  function rejectPendingForTab(userId, tabId, reason) {
    for (const [requestId, entry] of pending.entries()) {
      if (entry.userId === userId && entry.tabId === tabId) {
        clearTimeout(entry.timer);
        pending.delete(requestId);
        entry.reject(new McpBridgeError(reason, "tab_disconnected"));
      }
    }
  }

  function sortedAllTabs(userId) {
    pruneStaleTabs(userId);
    const map = tabsByUser.get(String(userId));
    if (!map || !map.size) return [];
    return [...map.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.connectedAt - a.connectedAt);
  }

  function sortedDesignTabs(userId) {
    return sortedAllTabs(userId).filter((tab) => tab.role === "design" && tab.slideId);
  }

  function pickDefaultDesignTab(userId) {
    const tabs = sortedDesignTabs(userId);
    const preferredSlideId = activeSlideByUser.get(String(userId));
    if (preferredSlideId) {
      const preferred = tabs.find((tab) => tab.slideId === preferredSlideId && isTabReady(tab));
      if (preferred) return preferred;
    }
    return tabs.find((tab) => isTabReady(tab)) || null;
  }

  function resolveTab(userId, slideId) {
    const tabs = sortedDesignTabs(userId);
    if (slideId) {
      const matching = tabs.filter((tab) => tab.slideId === slideId);
      const ready = matching.find((tab) => isTabReady(tab));
      if (ready) return ready;
      if (matching.length) {
        throw new McpBridgeError(
          `Design "${matching[0].title}" (${slideId}) is open (state: ${matching[0].state}), but its Penpot plugin is not connected yet. Call reconnect_design("${slideId}") or wait a few seconds.`,
          "plugin_not_connected",
          { slideId, state: matching[0].state, url: designUrl(slideId) },
        );
      }
      throw new McpBridgeError(
        `Design "${slideId}" is not open in any of your browser tabs. Call open_design("${slideId}") or open ${designUrl(slideId)} first, then retry.`,
        "tab_not_open",
        { slideId, url: designUrl(slideId) },
      );
    }

    const ready = pickDefaultDesignTab(userId);
    if (ready) return ready;
    if (tabs.length) {
      throw new McpBridgeError(
        `You have ${tabs.length} design tab(s) open (e.g. "${tabs[0].title}", state: ${tabs[0].state}), but the Penpot plugin is not connected yet. Call reconnect_design or wait a few seconds.`,
        "plugin_not_connected",
        { slideId: tabs[0].slideId, state: tabs[0].state, url: designUrl(tabs[0].slideId) },
      );
    }
    throw new McpBridgeError(
      `No active HTML Hub design tab is connected for your account. Call list_designs and open_design(slideId), or open a design page (${origin() || "HTML Hub"}) in your browser.`,
      "no_active_tab",
      { url: origin() || "/" },
    );
  }

  function refreshTabIdleState(tab) {
    if (!tab) return;
    if (tab.inFlight > 0) {
      if (tab.pluginConnected) tab.state = CONNECTION_STATES.BUSY;
    } else {
      tab.currentOperationId = null;
      if (tab.pluginConnected && tab.state === CONNECTION_STATES.BUSY) {
        tab.state = CONNECTION_STATES.CONNECTED;
      }
    }
  }

  function resetEntryTimer(requestId, entry) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      pending.delete(requestId);
      const tab = tabsByUser.get(entry.userId)?.get(entry.tabId);
      if (tab) {
        tab.inFlight = Math.max(0, (tab.inFlight || 1) - 1);
        refreshTabIdleState(tab);
      }
      entry.reject(new McpBridgeError(
        `Design tab did not respond to "${entry.action}" within ${Math.round(entry.timeoutMs / 1000)}s`,
        "timeout",
        { action: entry.action, operationId: entry.operationId || undefined },
      ));
    }, entry.timeoutMs);
  }

  function dispatch(tab, action, payload, { timeoutMs = defaultTimeoutMs, operationId = null, correlationId = null, onProgress = null } = {}) {
    const requestId = `mcp_${crypto.randomBytes(9).toString("base64url")}`;
    return new Promise((resolve, reject) => {
      tab.inFlight = (tab.inFlight || 0) + 1;
      if (operationId) tab.currentOperationId = operationId;
      if (tab.pluginConnected) tab.state = CONNECTION_STATES.BUSY;

      const entry = {
        resolve,
        reject,
        timer: null,
        timeoutMs,
        userId: tab.userId,
        tabId: tab.tabId,
        action,
        operationId,
        onProgress,
      };
      pending.set(requestId, entry);
      resetEntryTimer(requestId, entry);

      try {
        const frame = { type: "request", requestId, action, payload };
        if (operationId) frame.operationId = operationId;
        if (correlationId) frame.correlationId = correlationId;
        tab.ws.send(JSON.stringify(frame));
      } catch (error) {
        clearTimeout(entry.timer);
        pending.delete(requestId);
        tab.inFlight = Math.max(0, (tab.inFlight || 1) - 1);
        refreshTabIdleState(tab);
        reject(new McpBridgeError(`Failed to send "${action}" to design tab: ${error?.message || error}`, "send_failed"));
      }
    });
  }

  function formatTabSummary(tab, defaultTabId) {
    const ts = now();
    return {
      slideId: tab.slideId,
      title: tab.title,
      tabId: tab.tabId,
      state: tab.state,
      pluginConnected: tab.pluginConnected,
      isDefault: defaultTabId !== null && tab.tabId === defaultTabId,
      connectionAgeMs: Math.max(0, ts - tab.connectedAt),
      lastHeartbeatAt: new Date(tab.lastHeartbeatAt).toISOString(),
      lastActiveAt: new Date(tab.lastActiveAt).toISOString(),
      currentOperationId: tab.currentOperationId || null,
      reconnectCount: tab.reconnectCount || 0,
      ...(tab.handshake ? { handshake: tab.handshake } : {}),
      ...(tab.lastError ? { lastError: tab.lastError } : {}),
      url: designUrl(tab.slideId),
    };
  }

  return {
    websocket: {
      open(ws) {
        const { userId: rawUserId, tabId, slideId, penpotFileId, title, role: rawRole } = ws.data || {};
        const userId = rawUserId != null ? String(rawUserId) : "";
        const role = rawRole === "hub" ? "hub" : "design";
        if (!userId || !tabId || (role === "design" && !slideId)) {
          try { ws.close(1008, "Invalid bridge parameters"); } catch {}
          return;
        }
        let userTabs = tabsByUser.get(userId);
        if (!userTabs) {
          userTabs = new Map();
          tabsByUser.set(userId, userTabs);
        }
        let priorReconnects = 0;
        if (userTabs.has(tabId)) {
          priorReconnects = (userTabs.get(tabId)?.reconnectCount || 0) + 1;
          rejectPendingForTab(userId, tabId, "Design tab reconnected");
        }
        const ts = now();
        userTabs.set(tabId, {
          ws,
          userId,
          tabId,
          role,
          slideId: role === "design" ? slideId : null,
          penpotFileId: penpotFileId || "",
          title: title || slideId || "HTML Hub",
          state: role === "hub" ? CONNECTION_STATES.CONNECTED : CONNECTION_STATES.CONNECTING,
          pluginConnected: false,
          handshake: null,
          inFlight: 0,
          currentOperationId: null,
          reconnectCount: priorReconnects,
          lastError: null,
          connectedAt: ts,
          lastActiveAt: ts,
          lastHeartbeatAt: ts,
        });
      },

      message(ws, raw) {
        const { userId: rawUserId, tabId } = ws.data || {};
        const userId = rawUserId != null ? String(rawUserId) : "";
        const tab = tabsByUser.get(userId)?.get(tabId);
        if (!tab || tab.ws !== ws) return;
        let msg;
        try {
          msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;

        const ts = now();
        tab.lastHeartbeatAt = ts;

        if (msg.type === "ping") {
          try { ws.send(JSON.stringify({ type: "pong", ts: msg.ts, serverTime: ts })); } catch {}
          return;
        }

        if (msg.type === "handshake") {
          if (typeof msg.instanceId === "string" && msg.instanceId) {
            tab.handshake = {
              instanceId: msg.instanceId,
              fileId: msg.fileId || tab.penpotFileId || null,
              pageId: msg.pageId || null,
              pluginVersion: msg.pluginVersion || "1.0.0",
              capabilities: msg.capabilities && typeof msg.capabilities === "object" ? msg.capabilities : {},
            };
            tab.pluginConnected = true;
            tab.lastError = null;
            tab.state = tab.inFlight > 0 ? CONNECTION_STATES.BUSY : CONNECTION_STATES.CONNECTED;
            tab.lastActiveAt = ts;
            notifyReady(userId, tab.slideId);
          }
          return;
        }

        if (msg.type === "status") {
          const connected = msg.pluginConnected === true;
          if (msg.handshake && typeof msg.handshake === "object" && typeof msg.handshake.instanceId === "string") {
            tab.handshake = {
              instanceId: msg.handshake.instanceId,
              fileId: msg.handshake.fileId || tab.penpotFileId || null,
              pageId: msg.handshake.pageId || null,
              pluginVersion: msg.handshake.pluginVersion || "1.0.0",
              capabilities: msg.handshake.capabilities && typeof msg.handshake.capabilities === "object" ? msg.handshake.capabilities : {},
            };
          }
          tab.pluginConnected = connected;
          if (typeof msg.error === "string" && msg.error) tab.lastError = msg.error;
          else if (connected) tab.lastError = null;

          if (typeof msg.state === "string" && VALID_STATES.has(msg.state)) {
            // Never mark CONNECTED if pluginConnected is false.
            tab.state = (!connected && (msg.state === CONNECTION_STATES.CONNECTED || msg.state === CONNECTION_STATES.BUSY))
              ? CONNECTION_STATES.CONNECTING
              : msg.state;
          } else if (connected) {
            tab.state = tab.inFlight > 0 ? CONNECTION_STATES.BUSY : CONNECTION_STATES.CONNECTED;
          } else {
            tab.state = tab.state === CONNECTION_STATES.RECONNECTING
              ? CONNECTION_STATES.RECONNECTING
              : CONNECTION_STATES.CONNECTING;
          }

          if (connected) {
            tab.lastActiveAt = ts;
            notifyReady(userId, tab.slideId);
          }
          return;
        }

        if (msg.type === "active") {
          tab.lastActiveAt = ts;
          if (tab.role === "design" && tab.slideId) {
            activeSlideByUser.set(userId, tab.slideId);
          }
          return;
        }

        if (msg.type === "progress" && typeof msg.requestId === "string") {
          const entry = pending.get(msg.requestId);
          if (!entry || entry.userId !== userId || entry.tabId !== tabId) return;
          tab.lastActiveAt = ts;
          tab.state = CONNECTION_STATES.BUSY;
          // Progress proves the plugin is alive and working: extend timeout window.
          resetEntryTimer(msg.requestId, entry);
          if (typeof entry.onProgress === "function") {
            try { entry.onProgress(msg); } catch {}
          }
          return;
        }

        if (msg.type === "response" && typeof msg.requestId === "string") {
          const entry = pending.get(msg.requestId);
          if (!entry || entry.userId !== userId || entry.tabId !== tabId) return;
          clearTimeout(entry.timer);
          pending.delete(msg.requestId);
          tab.inFlight = Math.max(0, (tab.inFlight || 1) - 1);
          tab.lastActiveAt = ts;
          refreshTabIdleState(tab);
          if (msg.ok) entry.resolve(msg.data);
          else {
            const err = new McpBridgeError(
              msg.error || "Penpot plugin reported an error",
              msg.code || "plugin_error",
              msg.details,
            );
            entry.reject(err);
          }
        }
      },

      close(ws) {
        const { userId: rawUserId, tabId } = ws.data || {};
        const userId = rawUserId != null ? String(rawUserId) : "";
        const userTabs = tabsByUser.get(userId);
        if (!userTabs) return;
        const existing = userTabs.get(tabId);
        if (existing && existing.ws === ws) {
          existing.state = CONNECTION_STATES.DISCONNECTED;
          existing.pluginConnected = false;
          userTabs.delete(tabId);
          if (!userTabs.size) tabsByUser.delete(userId);
          rejectPendingForTab(userId, tabId, "Design tab closed");
          notifyClosed(userId, tabId);
        }
      },
    },

    pruneStaleTabs,

    listTabs(userId) {
      const tabs = sortedDesignTabs(userId);
      const defaultTab = pickDefaultDesignTab(userId);
      const defaultId = defaultTab ? defaultTab.tabId : null;
      return tabs.map((tab) => formatTabSummary(tab, defaultId));
    },

    listHubTabCount(userId) {
      return sortedAllTabs(userId).filter((tab) => tab.role === "hub").length;
    },

    getConnectionStatus(userId, slideId = null) {
      const tabs = sortedDesignTabs(userId);
      const hubTabs = this.listHubTabCount(userId);
      const defaultTab = pickDefaultDesignTab(userId);
      const defaultId = defaultTab ? defaultTab.tabId : null;
      const formattedTabs = tabs.map((t) => formatTabSummary(t, defaultId));

      let target = null;
      if (slideId) {
        const matching = tabs.filter((t) => t.slideId === slideId);
        target = matching.find((t) => isTabReady(t)) || matching[0] || null;
      } else {
        target = defaultTab || tabs[0] || null;
      }

      if (!target) {
        return {
          slideId: slideId || null,
          state: CONNECTION_STATES.DISCONNECTED,
          pluginConnected: false,
          hubTabs,
          connectedDesignTabs: 0,
          tabs: formattedTabs,
        };
      }

      return {
        ...formatTabSummary(target, defaultId),
        hubTabs,
        connectedDesignTabs: tabs.filter((t) => isTabReady(t)).length,
        tabs: formattedTabs,
      };
    },

    async healthCheck(userId, { slideId = null, timeoutMs = 8_000, correlationId = null } = {}) {
      const started = now();
      const status = this.getConnectionStatus(userId, slideId);
      if (!status.pluginConnected) {
        return {
          healthy: false,
          wsAlive: status.state !== CONNECTION_STATES.DISCONNECTED,
          pluginResponsive: false,
          state: status.state,
          slideId: status.slideId,
          lastHeartbeatAt: status.lastHeartbeatAt || null,
          connectionAgeMs: status.connectionAgeMs || 0,
          currentOperationId: status.currentOperationId || null,
        };
      }
      try {
        const res = await this.request(userId, {
          slideId: status.slideId,
          action: "mcp-ping",
          payload: {},
          timeoutMs,
          correlationId,
        });
        return {
          healthy: true,
          wsAlive: true,
          pluginResponsive: true,
          roundTripMs: Math.max(0, now() - started),
          state: status.state,
          slideId: res.slideId,
          title: res.title,
          activePage: res.data?.activePage || null,
          shapeCount: res.data?.shapeCount,
          revision: res.data?.revision,
          lastHeartbeatAt: status.lastHeartbeatAt,
          connectionAgeMs: status.connectionAgeMs,
          currentOperationId: status.currentOperationId,
        };
      } catch (error) {
        return {
          healthy: false,
          wsAlive: true,
          pluginResponsive: false,
          roundTripMs: Math.max(0, now() - started),
          state: status.state,
          slideId: status.slideId,
          error: error?.message || "Health check failed",
        };
      }
    },

    async reconnectDesign(userId, { slideId = null, waitForReadyMs = 15_000 } = {}) {
      const uid = String(userId);
      const tabs = sortedDesignTabs(uid);
      const target = slideId
        ? (tabs.find((t) => t.slideId === slideId && !isTabReady(t)) || tabs.find((t) => t.slideId === slideId))
        : (tabs.find((t) => !isTabReady(t)) || pickDefaultDesignTab(uid) || tabs[0]);

      if (!target) {
        throw new McpBridgeError(
          slideId
            ? `Design "${slideId}" is not open in any browser tab. Call open_design("${slideId}") first.`
            : "No design browser tab is open to reconnect. Call open_design(slideId) first.",
          slideId ? "tab_not_open" : "no_active_tab",
          { slideId, url: slideId ? designUrl(slideId) : (origin() || "/") },
        );
      }

      target.state = CONNECTION_STATES.RECONNECTING;
      target.pluginConnected = false;
      target.reconnectCount = (target.reconnectCount || 0) + 1;
      const waitPromise = waitForReady(uid, target.slideId, waitForReadyMs);
      try {
        target.ws.send(JSON.stringify({ type: "reconnect", slideId: target.slideId }));
      } catch (error) {
        throw new McpBridgeError(`Failed to send reconnect command: ${error?.message || error}`, "send_failed");
      }
      const ready = await waitPromise;
      return {
        slideId: target.slideId,
        title: target.title,
        state: ready ? target.state : CONNECTION_STATES.RECONNECTING,
        pluginConnected: ready,
        reconnectCount: target.reconnectCount,
        url: designUrl(target.slideId),
      };
    },

    focusDesign(userId, { slideId }) {
      const uid = String(userId);
      const tabs = sortedDesignTabs(uid).filter((t) => t.slideId === slideId);
      const target = tabs.find((t) => isTabReady(t)) || tabs[0];
      if (!target) {
        throw new McpBridgeError(
          `Design "${slideId}" is not open in any browser tab. Call open_design("${slideId}") first.`,
          "tab_not_open",
          { slideId, url: designUrl(slideId) },
        );
      }
      activeSlideByUser.set(uid, slideId);
      target.lastActiveAt = now();
      try { target.ws.send(JSON.stringify({ type: "focus", slideId })); } catch {}
      return {
        slideId: target.slideId,
        title: target.title,
        state: target.state,
        pluginConnected: target.pluginConnected,
        active: true,
        url: designUrl(target.slideId),
      };
    },

    getActiveDesign(userId) {
      const uid = String(userId);
      const tabs = sortedDesignTabs(uid);
      const active = pickDefaultDesignTab(uid) || tabs[0] || null;
      const hubTabs = this.listHubTabCount(uid);
      if (!active) {
        return {
          active: null,
          openDesignTabs: 0,
          hubTabs,
        };
      }
      return {
        active: formatTabSummary(active, active.tabId),
        openDesignTabs: tabs.length,
        hubTabs,
      };
    },

    async closeDesign(userId, { slideId, waitMs = 1500 } = {}) {
      const uid = String(userId);
      const tabs = sortedDesignTabs(uid).filter((t) => t.slideId === slideId);
      if (!tabs.length) {
        throw new McpBridgeError(
          `Design "${slideId}" is not currently open in any browser tab.`,
          "tab_not_open",
          { slideId, url: designUrl(slideId) },
        );
      }
      const target = tabs[0];
      const closedPromise = new Promise((resolve) => {
        const waiter = { userId: uid, tabId: target.tabId, resolve: null };
        const timer = setTimeout(() => {
          closeWaiters.delete(waiter);
          resolve(false);
        }, waitMs);
        waiter.resolve = (v) => {
          clearTimeout(timer);
          resolve(v);
        };
        closeWaiters.add(waiter);
      });
      try {
        target.ws.send(JSON.stringify({ type: "close", slideId }));
      } catch (error) {
        throw new McpBridgeError(`Could not send close command to tab: ${error?.message || error}`, "send_failed");
      }
      const closed = await closedPromise;
      if (closed && activeSlideByUser.get(uid) === slideId) {
        activeSlideByUser.delete(uid);
      }
      return {
        slideId,
        closed,
        ...(closed ? {} : { note: "Close signal sent, but browsers restrict scripts from closing user-opened tabs. The user may need to close the tab manually." }),
      };
    },

    sendCancel(userId, slideId, operationId, { rollback = true } = {}) {
      const uid = String(userId);
      const tabs = sortedDesignTabs(uid).filter((t) => !slideId || t.slideId === slideId);
      let sent = false;
      for (const tab of tabs) {
        try {
          tab.ws.send(JSON.stringify({ type: "cancel-op", operationId, rollback }));
          sent = true;
        } catch {}
      }
      return sent;
    },

    async openDesign(userId, {
      slideId,
      title = slideId,
      activate = true,
      autoConnect = true,
      waitForReadyMs = 25_000,
      canNavigateTab = () => true,
    }) {
      const uid = String(userId);
      const url = designUrl(slideId);
      const designTabs = sortedDesignTabs(uid);
      const existingReady = designTabs.find((tab) => tab.slideId === slideId && isTabReady(tab));
      if (existingReady) {
        if (activate) {
          const wasActive = activeSlideByUser.get(uid) === slideId || (designTabs.length === 1 && designTabs[0].tabId === existingReady.tabId);
          activeSlideByUser.set(uid, slideId);
          existingReady.lastActiveAt = now();
          if (!wasActive) {
            try { existingReady.ws.send(JSON.stringify({ type: "focus", slideId })); } catch {}
          }
        }
        return {
          slideId,
          title: existingReady.title || title,
          url,
          status: "already_open",
          connectionState: existingReady.state,
          pluginConnected: true,
        };
      }

      const existingLoading = designTabs.find((tab) => tab.slideId === slideId);
      if (existingLoading) {
        if (activate) {
          activeSlideByUser.set(uid, slideId);
          existingLoading.lastActiveAt = now();
        }
        if (autoConnect && existingLoading.state !== CONNECTION_STATES.CONNECTING) {
          try { existingLoading.ws.send(JSON.stringify({ type: "reconnect", slideId })); } catch {}
        }
        const ready = await waitForReady(uid, slideId, waitForReadyMs);
        return {
          slideId,
          title: existingLoading.title || title,
          url,
          status: ready ? "opened" : "navigated_waiting_plugin",
          connectionState: ready ? CONNECTION_STATES.CONNECTED : existingLoading.state,
          pluginConnected: ready,
          ...(ready ? {} : { note: "Design tab is open, but the Penpot plugin is still connecting. Call reconnect_design or wait a few seconds and retry." }),
        };
      }

      const allTabs = sortedAllTabs(uid);
      // Prefer an idle Hub home tab so we don't navigate away from another open design; otherwise pick a safe design tab.
      const hubTab = allTabs.find((tab) => tab.role === "hub");
      const targetTab = hubTab || designTabs.find((tab) => canNavigateTab(tab.slideId));
      if (!targetTab) {
        if (designTabs.length) {
          throw new McpBridgeError(
            `Cannot switch away from your open design tab because it has an unapplied AI Chat preview. Apply/Discard it or open ${url} in a new tab.`,
            "preview_blocking_navigation",
            { slideId, url },
          );
        }
        throw new McpBridgeError(
          `No HTML Hub browser tab is connected for your account. Open ${url} (or keep the HTML Hub home page open) and retry.`,
          "no_browser_tab",
          { slideId, url },
        );
      }

      const relativePath = `/design/${encodeURIComponent(slideId)}`;
      const waitPromise = waitForReady(uid, slideId, waitForReadyMs);
      try {
        targetTab.ws.send(JSON.stringify({ type: "navigate", url: relativePath, slideId }));
      } catch (error) {
        throw new McpBridgeError(`Could not send navigation command to browser tab: ${error?.message || error}`, "send_failed");
      }

      const ready = await waitPromise;
      if (activate && ready) activeSlideByUser.set(uid, slideId);
      return {
        slideId,
        title,
        url,
        status: ready ? "opened" : "navigated_waiting_plugin",
        connectionState: ready ? CONNECTION_STATES.CONNECTED : CONNECTION_STATES.CONNECTING,
        pluginConnected: ready,
        ...(ready ? {} : { note: "Browser tab was directed to the design, and the Penpot plugin is still loading. Wait a few seconds or call get_connection_status." }),
      };
    },

    resolveDefaultSlideId(userId) {
      const tab = resolveTab(userId, null);
      return { slideId: tab.slideId, title: tab.title, penpotFileId: tab.penpotFileId };
    },

    getStats() {
      let activeTabs = 0;
      let connectedTabs = 0;
      let reconnectCount = 0;
      for (const userTabs of tabsByUser.values()) {
        for (const tab of userTabs.values()) {
          if (tab.role === "design") {
            activeTabs += 1;
            if (isTabReady(tab)) connectedTabs += 1;
            reconnectCount += tab.reconnectCount || 0;
          }
        }
      }
      return {
        activeTabs,
        connectedTabs,
        queueSize: queues.size,
        pendingRequests: pending.size,
        reconnectCount,
      };
    },

    async request(userId, {
      slideId = null,
      action,
      payload = {},
      timeoutMs = defaultTimeoutMs,
      serialize = false,
      operationId = null,
      correlationId = null,
      onProgress = null,
    }) {
      const execute = async () => {
        const tab = resolveTab(userId, slideId);
        const data = await dispatch(tab, action, payload, { timeoutMs, operationId, correlationId, onProgress });
        return { slideId: tab.slideId, title: tab.title, penpotFileId: tab.penpotFileId, data };
      };
      if (!serialize) return await execute();
      const targetTab = resolveTab(userId, slideId);
      return await withSlideQueue(targetTab.slideId, execute);
    },
  };
}
