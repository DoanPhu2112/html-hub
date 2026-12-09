// Per-user WebSocket bridge between the HTML Hub MCP server and open /design/<slideId> browser tabs.
// Each user's tabs are strictly isolated by userId; write operations on the same slideId are serialized.
import crypto from "node:crypto";

export class McpBridgeError extends Error {
  constructor(message, code = "bridge_error") {
    super(message);
    this.name = "McpBridgeError";
    this.code = code;
  }
}

/**
 * @param {{
 *   defaultTimeoutMs?: number,
 *   now?: () => number,
 *   publicOrigin?: string | (() => string),
 * }} [options]
 */
export function createMcpBridge({ defaultTimeoutMs = 25_000, now = Date.now, publicOrigin = "" } = {}) {
  /** @type {Map<string, Map<string, { ws: any, userId: string, tabId: string, role: "design" | "hub", slideId: string | null, penpotFileId: string, title: string, pluginConnected: boolean, lastActiveAt: number, connectedAt: number }>>} */
  const tabsByUser = new Map();
  /** @type {Map<string, { resolve: Function, reject: Function, timer: any, userId: string, tabId: string }>} */
  const pending = new Map();
  /** @type {Map<string, Promise<any>>} */
  const queues = new Map();
  /** @type {Set<{ userId: string, slideId: string, resolve: Function }>} */
  const readyWaiters = new Set();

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

  function waitForReady(userId, slideId, timeoutMs) {
    if (timeoutMs <= 0) return Promise.resolve(false);
    const existing = sortedDesignTabs(userId).find((t) => t.slideId === slideId && t.pluginConnected);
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
    const map = tabsByUser.get(String(userId));
    if (!map || !map.size) return [];
    return [...map.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.connectedAt - a.connectedAt);
  }

  function sortedDesignTabs(userId) {
    return sortedAllTabs(userId).filter((tab) => tab.role === "design" && tab.slideId);
  }

  function resolveTab(userId, slideId) {
    const tabs = sortedDesignTabs(userId);
    if (slideId) {
      const matching = tabs.filter((tab) => tab.slideId === slideId);
      const ready = matching.find((tab) => tab.pluginConnected);
      if (ready) return ready;
      if (matching.length) {
        throw new McpBridgeError(
          `Design "${matching[0].title}" (${slideId}) is open, but its Penpot plugin is not connected yet. Wait a few seconds or click Reconnect in the MCP dialog.`,
          "plugin_not_connected",
        );
      }
      throw new McpBridgeError(
        `Design "${slideId}" is not open in any of your browser tabs. Call open_design("${slideId}") or open ${designUrl(slideId)} first, then retry.`,
        "tab_not_open",
      );
    }

    const ready = tabs.find((tab) => tab.pluginConnected);
    if (ready) return ready;
    if (tabs.length) {
      throw new McpBridgeError(
        `You have ${tabs.length} design tab(s) open (e.g. "${tabs[0].title}"), but the Penpot plugin is not connected yet. Wait a few seconds or click Reconnect in the MCP dialog.`,
        "plugin_not_connected",
      );
    }
    throw new McpBridgeError(
      `No active HTML Hub design tab is connected for your account. Call list_designs and open_design(slideId), or open a design page (${origin() || "HTML Hub"}) in your browser.`,
      "no_active_tab",
    );
  }

  function dispatch(tab, action, payload, timeoutMs) {
    const requestId = `mcp_${crypto.randomBytes(9).toString("base64url")}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new McpBridgeError(`Design tab did not respond to "${action}" within ${Math.round(timeoutMs / 1000)}s`, "timeout"));
      }, timeoutMs);
      pending.set(requestId, { resolve, reject, timer, userId: tab.userId, tabId: tab.tabId });
      try {
        tab.ws.send(JSON.stringify({ type: "request", requestId, action, payload }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(requestId);
        reject(new McpBridgeError(`Failed to send "${action}" to design tab: ${error?.message || error}`, "send_failed"));
      }
    });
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
        if (userTabs.has(tabId)) {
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
          pluginConnected: false,
          connectedAt: ts,
          lastActiveAt: ts,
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

        if (msg.type === "ping") {
          try { ws.send(JSON.stringify({ type: "pong" })); } catch {}
          return;
        }
        if (msg.type === "status") {
          tab.pluginConnected = msg.pluginConnected === true;
          if (tab.pluginConnected) {
            tab.lastActiveAt = now();
            notifyReady(userId, tab.slideId);
          }
          return;
        }
        if (msg.type === "active") {
          tab.lastActiveAt = now();
          return;
        }
        if (msg.type === "response" && typeof msg.requestId === "string") {
          const entry = pending.get(msg.requestId);
          if (!entry || entry.userId !== userId || entry.tabId !== tabId) return;
          clearTimeout(entry.timer);
          pending.delete(msg.requestId);
          tab.lastActiveAt = now();
          if (msg.ok) entry.resolve(msg.data);
          else entry.reject(new McpBridgeError(msg.error || "Penpot plugin reported an error", "plugin_error"));
        }
      },

      close(ws) {
        const { userId: rawUserId, tabId } = ws.data || {};
        const userId = rawUserId != null ? String(rawUserId) : "";
        const userTabs = tabsByUser.get(userId);
        if (!userTabs) return;
        const existing = userTabs.get(tabId);
        if (existing && existing.ws === ws) {
          userTabs.delete(tabId);
          if (!userTabs.size) tabsByUser.delete(userId);
          rejectPendingForTab(userId, tabId, "Design tab closed");
        }
      },
    },

    listTabs(userId) {
      const tabs = sortedDesignTabs(userId);
      const defaultTab = tabs.find((tab) => tab.pluginConnected) || null;
      return tabs.map((tab) => ({
        slideId: tab.slideId,
        title: tab.title,
        tabId: tab.tabId,
        pluginConnected: tab.pluginConnected,
        isDefault: defaultTab !== null && tab.tabId === defaultTab.tabId,
        lastActiveAt: new Date(tab.lastActiveAt).toISOString(),
        url: designUrl(tab.slideId),
      }));
    },

    listHubTabCount(userId) {
      return sortedAllTabs(userId).filter((tab) => tab.role === "hub").length;
    },

    async openDesign(userId, { slideId, title = slideId, waitForReadyMs = 25_000, canNavigateTab = () => true }) {
      const uid = String(userId);
      const url = designUrl(slideId);
      const designTabs = sortedDesignTabs(uid);
      const existingReady = designTabs.find((tab) => tab.slideId === slideId && tab.pluginConnected);
      if (existingReady) {
        existingReady.lastActiveAt = now();
        return { slideId, title: existingReady.title || title, url, status: "already_open", pluginConnected: true };
      }

      const existingLoading = designTabs.find((tab) => tab.slideId === slideId);
      if (existingLoading) {
        const ready = await waitForReady(uid, slideId, waitForReadyMs);
        return {
          slideId,
          title: existingLoading.title || title,
          url,
          status: ready ? "opened" : "navigated_waiting_plugin",
          pluginConnected: ready,
          ...(ready ? {} : { note: "Design tab is open, but the Penpot plugin is still connecting. Wait a few seconds and retry." }),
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
          );
        }
        throw new McpBridgeError(
          `No HTML Hub browser tab is connected for your account. Open ${url} (or keep the HTML Hub home page open) and retry.`,
          "no_browser_tab",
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
      return {
        slideId,
        title,
        url,
        status: ready ? "opened" : "navigated_waiting_plugin",
        pluginConnected: ready,
        ...(ready ? {} : { note: "Browser tab was directed to the design, and the Penpot plugin is still loading. Wait a few seconds before calling canvas tools." }),
      };
    },

    resolveDefaultSlideId(userId) {
      const tab = resolveTab(userId, null);
      return { slideId: tab.slideId, title: tab.title, penpotFileId: tab.penpotFileId };
    },

    async request(userId, { slideId = null, action, payload = {}, timeoutMs = defaultTimeoutMs, serialize = false }) {
      const execute = async () => {
        const tab = resolveTab(userId, slideId);
        const data = await dispatch(tab, action, payload, timeoutMs);
        return { slideId: tab.slideId, title: tab.title, penpotFileId: tab.penpotFileId, data };
      };
      if (!serialize) return await execute();
      const targetTab = resolveTab(userId, slideId);
      return await withSlideQueue(targetTab.slideId, execute);
    },
  };
}
