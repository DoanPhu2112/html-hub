// Production observability metrics and SQLite security audit logs for HTML Hub Penpot MCP.
import crypto from "node:crypto";
import { MCP_ERROR_CODES } from "./errors.js";

export function initMcpAuditSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      slide_id TEXT,
      operation_id TEXT,
      correlation_id TEXT,
      outcome TEXT NOT NULL,
      summary_json TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_audit_user_created ON mcp_audit_logs(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_mcp_audit_slide ON mcp_audit_logs(slide_id, created_at DESC);
  `);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeDurations(samples) {
  if (!samples.length) return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    avgMs: Math.round((sum / sorted.length) * 100) / 100,
    p50Ms: Math.round(percentile(sorted, 50) * 100) / 100,
    p95Ms: Math.round(percentile(sorted, 95) * 100) / 100,
    maxMs: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
}

/**
 * Rolling metrics tracker covering request latency, operation duration, queue size,
 * uptime, timeout rate, reconnection count, batch success rate, and screenshot success rate.
 */
export function createMcpMetrics({ now = Date.now, maxSamples = 500 } = {}) {
  const startedAt = now();
  const requestLatencies = [];
  const operationDurations = [];
  const screenshotDurations = [];
  const byTool = new Map();

  const counters = {
    requestsTotal: 0,
    requestErrors: 0,
    timeoutCount: 0,
    operationsTotal: 0,
    operationsSucceeded: 0,
    operationsPartiallySucceeded: 0,
    operationsFailed: 0,
    operationsCancelled: 0,
    screenshotTotal: 0,
    screenshotSucceeded: 0,
    reconnectCount: 0,
  };

  function pushSample(arr, val) {
    if (!Number.isFinite(val) || val < 0) return;
    arr.push(val);
    if (arr.length > maxSamples) arr.shift();
  }

  return {
    recordRequest({ tool, durationMs, ok, errorCode }) {
      counters.requestsTotal += 1;
      if (!ok) counters.requestErrors += 1;
      if (errorCode === MCP_ERROR_CODES.OPERATION_TIMEOUT) counters.timeoutCount += 1;
      pushSample(requestLatencies, durationMs);
      if (tool) {
        const entry = byTool.get(tool) || { calls: 0, errors: 0 };
        entry.calls += 1;
        if (!ok) entry.errors += 1;
        byTool.set(tool, entry);
      }
    },

    recordOperation({ status, durationMs }) {
      counters.operationsTotal += 1;
      if (status === "SUCCEEDED") counters.operationsSucceeded += 1;
      else if (status === "PARTIALLY_SUCCEEDED") counters.operationsPartiallySucceeded += 1;
      else if (status === "CANCELLED") counters.operationsCancelled += 1;
      else counters.operationsFailed += 1;
      pushSample(operationDurations, durationMs);
    },

    recordScreenshot({ ok, durationMs }) {
      counters.screenshotTotal += 1;
      if (ok) counters.screenshotSucceeded += 1;
      pushSample(screenshotDurations, durationMs);
    },

    recordReconnect() {
      counters.reconnectCount += 1;
    },

    snapshot({ queueSize = 0, activeTabs = 0, connectedTabs = 0, bridgeReconnects = 0 } = {}) {
      const rate = (numVal, den) => (den > 0 ? Math.round((numVal / den) * 10000) / 10000 : 1);
      const errRate = (numVal, den) => (den > 0 ? Math.round((numVal / den) * 10000) / 10000 : 0);
      return {
        uptimeMs: Math.max(0, now() - startedAt),
        requestsTotal: counters.requestsTotal,
        requestErrors: counters.requestErrors,
        timeoutCount: counters.timeoutCount,
        timeoutRate: errRate(counters.timeoutCount, counters.requestsTotal),
        requestLatency: summarizeDurations(requestLatencies),
        operations: {
          total: counters.operationsTotal,
          succeeded: counters.operationsSucceeded,
          partiallySucceeded: counters.operationsPartiallySucceeded,
          failed: counters.operationsFailed,
          cancelled: counters.operationsCancelled,
          batchSuccessRate: rate(counters.operationsSucceeded + counters.operationsPartiallySucceeded, counters.operationsTotal),
          duration: summarizeDurations(operationDurations),
        },
        screenshots: {
          total: counters.screenshotTotal,
          succeeded: counters.screenshotSucceeded,
          successRate: rate(counters.screenshotSucceeded, counters.screenshotTotal),
          duration: summarizeDurations(screenshotDurations),
        },
        connections: {
          activeTabs,
          connectedTabs,
          queueSize,
          reconnectCount: Math.max(counters.reconnectCount, bridgeReconnects),
        },
        byTool: Object.fromEntries(byTool.entries()),
      };
    },
  };
}

/**
 * SQLite-backed per-user security audit log for sensitive and destructive MCP operations.
 */
export function createMcpAuditLog({ db, now = Date.now }) {
  initMcpAuditSchema(db);

  return {
    record({ userId, tool, slideId = null, operationId = null, correlationId = null, outcome = "ok", summary = null }) {
      const id = `aud_${crypto.randomBytes(8).toString("base64url")}`;
      const ts = now();
      db.query(`
        INSERT INTO mcp_audit_logs (id, user_id, tool, slide_id, operation_id, correlation_id, outcome, summary_json, created_at)
        VALUES ($id, $userId, $tool, $slideId, $operationId, $correlationId, $outcome, $summaryJson, $ts)
      `).run({
        $id: id,
        $userId: String(userId),
        $tool: String(tool),
        $slideId: slideId || null,
        $operationId: operationId || null,
        $correlationId: correlationId || null,
        $outcome: String(outcome),
        $summaryJson: summary !== null ? JSON.stringify(summary) : null,
        $ts: ts,
      });
      return { id, createdAt: new Date(ts).toISOString() };
    },

    list(userId, { slideId = null, limit = 30 } = {}) {
      const clauses = ["user_id = $userId"];
      const params = { $userId: String(userId), $limit: Math.min(200, Math.max(1, Number(limit) || 30)) };
      if (slideId) {
        clauses.push("slide_id = $slideId");
        params.$slideId = slideId;
      }
      const rows = db.query(`
        SELECT * FROM mcp_audit_logs
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at DESC
        LIMIT $limit
      `).all(params);
      return rows.map((r) => {
        let summary = null;
        try { summary = r.summary_json ? JSON.parse(r.summary_json) : null; } catch {}
        return {
          id: r.id,
          tool: r.tool,
          slideId: r.slide_id || undefined,
          operationId: r.operation_id || undefined,
          correlationId: r.correlation_id || undefined,
          outcome: r.outcome,
          ...(summary !== null ? { summary } : {}),
          createdAt: new Date(r.created_at).toISOString(),
        };
      });
    },
  };
}
