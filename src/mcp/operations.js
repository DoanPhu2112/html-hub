// SQLite-backed tracked operation lifecycle & idempotency store for Penpot MCP mutations and batch exports.
import crypto from "node:crypto";
import { MCP_ERROR_CODES, McpStructuredError } from "./errors.js";

export const OPERATION_STATES = Object.freeze([
  "QUEUED",
  "RUNNING",
  "SUCCEEDED",
  "PARTIALLY_SUCCEEDED",
  "FAILED",
  "CANCELLED",
]);

export const TERMINAL_OPERATION_STATES = new Set([
  "SUCCEEDED",
  "PARTIALLY_SUCCEEDED",
  "FAILED",
  "CANCELLED",
]);

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** Deterministic JSON serialization (sorted object keys) for stable payload hashing. */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function hashPayload(value) {
  return crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Idempotently creates the mcp_operations table and reconciles stale in-flight rows on startup. */
export function initMcpOperationsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_operations (
      operation_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      slide_id TEXT NOT NULL,
      page_id TEXT,
      action TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('QUEUED','RUNNING','SUCCEEDED','PARTIALLY_SUCCEEDED','FAILED','CANCELLED')),
      idempotency_key TEXT,
      payload_hash TEXT,
      total_actions INTEGER NOT NULL DEFAULT 0,
      completed_actions INTEGER NOT NULL DEFAULT 0,
      progress REAL NOT NULL DEFAULT 0,
      phase TEXT,
      correlation_id TEXT,
      temp_id_map_json TEXT,
      result_json TEXT,
      error_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_ops_user_created ON mcp_operations(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_mcp_ops_slide ON mcp_operations(user_id, slide_id, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_ops_user_idem
      ON mcp_operations(user_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
  `);

  // Any operation left QUEUED/RUNNING from a previous process exit cannot complete anymore.
  const nowTs = Date.now();
  const interrupted = JSON.stringify({
    code: MCP_ERROR_CODES.PLUGIN_DISCONNECTED,
    message: "Server restarted while operation was in progress",
    retryable: true,
    recommendedAction: "get_design_context",
  });
  db.query(`
    UPDATE mcp_operations
    SET status = 'FAILED', error_json = $err, updated_at = $now, finished_at = $now
    WHERE status IN ('QUEUED', 'RUNNING')
  `).run({ $err: interrupted, $now: nowTs });
}

function parseJson(raw, fallback = null) {
  if (!raw || typeof raw !== "string") return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function formatRow(row) {
  if (!row) return null;
  const out = {
    operationId: row.operation_id,
    slideId: row.slide_id,
    pageId: row.page_id || undefined,
    action: row.action,
    status: row.status,
    idempotencyKey: row.idempotency_key || undefined,
    totalActions: row.total_actions,
    completedActions: row.completed_actions,
    progress: Number(row.progress) || 0,
    phase: row.phase || undefined,
    correlationId: row.correlation_id || undefined,
    tempIdMap: parseJson(row.temp_id_map_json, {}),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
  if (row.finished_at != null) out.finishedAt = new Date(row.finished_at).toISOString();
  const result = parseJson(row.result_json, null);
  if (result !== null) out.result = result;
  const error = parseJson(row.error_json, null);
  if (error !== null) out.error = error;
  return out;
}

function computeProgress(completed, total, status) {
  if (status === "SUCCEEDED") return 100;
  if (!total || total <= 0) return status === "RUNNING" ? 0 : 100;
  return Math.min(100, Math.max(0, Math.round((completed / total) * 10000) / 100));
}

/**
 * @param {{ db: import("bun:sqlite").Database, now?: () => number, ttlMs?: number }} options
 */
export function createMcpOperationStore({ db, now = Date.now, ttlMs = DEFAULT_TTL_MS }) {
  initMcpOperationsSchema(db);

  /** @type {Map<string, Promise<any>>} */
  const activePromises = new Map();
  /** @type {Set<string>} */
  const cancelledIds = new Set();
  /** @type {Map<string, () => void>} */
  const cancelCallbacks = new Map();
  let lastPruneAt = 0;

  function pruneIfNeeded() {
    const ts = now();
    if (ts - lastPruneAt < 60_000) return;
    lastPruneAt = ts;
    const cutoff = ts - ttlMs;
    db.query(`
      DELETE FROM mcp_operations
      WHERE finished_at IS NOT NULL AND finished_at < $cutoff
    `).run({ $cutoff: cutoff });
  }

  function getRow(operationId) {
    return db.query("SELECT * FROM mcp_operations WHERE operation_id = $id").get({ $id: operationId }) || null;
  }

  return {
    createOrReuse({ userId, slideId, pageId = null, action, totalActions = 0, idempotencyKey = null, payloadForHash = null, correlationId = null }) {
      pruneIfNeeded();
      const uid = String(userId);
      const cleanKey = typeof idempotencyKey === "string" && idempotencyKey.trim() ? idempotencyKey.trim().slice(0, 128) : null;
      const payloadHash = payloadForHash !== null ? hashPayload(payloadForHash) : null;

      if (cleanKey) {
        const existing = db.query(`
          SELECT * FROM mcp_operations WHERE user_id = $userId AND idempotency_key = $key
        `).get({ $userId: uid, $key: cleanKey });
        if (existing) {
          if (payloadHash && existing.payload_hash && existing.payload_hash !== payloadHash) {
            throw new McpStructuredError(
              MCP_ERROR_CODES.INVALID_PAYLOAD,
              `Idempotency key "${cleanKey}" was already used with a different payload`,
              {
                retryable: false,
                operationId: existing.operation_id,
                operationState: existing.status,
                details: { reason: "idempotency_key_conflict", idempotencyKey: cleanKey },
              },
            );
          }
          return { reused: true, operation: formatRow(existing) };
        }
      }

      const operationId = `op_${crypto.randomBytes(9).toString("base64url")}`;
      const ts = now();
      db.query(`
        INSERT INTO mcp_operations (
          operation_id, user_id, slide_id, page_id, action, status,
          idempotency_key, payload_hash, total_actions, completed_actions,
          progress, phase, correlation_id, temp_id_map_json, created_at, updated_at
        ) VALUES (
          $operationId, $userId, $slideId, $pageId, $action, 'QUEUED',
          $idempotencyKey, $payloadHash, $totalActions, 0,
          0, 'queued', $correlationId, '{}', $ts, $ts
        )
      `).run({
        $operationId: operationId,
        $userId: uid,
        $slideId: slideId,
        $pageId: pageId,
        $action: action,
        $idempotencyKey: cleanKey,
        $payloadHash: payloadHash,
        $totalActions: Math.max(0, Number(totalActions) || 0),
        $correlationId: correlationId,
        $ts: ts,
      });

      return { reused: false, operation: formatRow(getRow(operationId)) };
    },

    markRunning(operationId, phase = "running") {
      const row = getRow(operationId);
      if (!row || TERMINAL_OPERATION_STATES.has(row.status)) return formatRow(row);
      const ts = now();
      db.query(`
        UPDATE mcp_operations
        SET status = 'RUNNING', phase = $phase, updated_at = $ts
        WHERE operation_id = $id AND status IN ('QUEUED', 'RUNNING')
      `).run({ $id: operationId, $phase: phase, $ts: ts });
      return formatRow(getRow(operationId));
    },

    updateProgress(operationId, { completedActions, totalActions, phase, tempIdMap } = {}) {
      const row = getRow(operationId);
      if (!row || TERMINAL_OPERATION_STATES.has(row.status)) return formatRow(row);
      const total = Number.isFinite(totalActions) ? Math.max(0, totalActions) : row.total_actions;
      const completed = Number.isFinite(completedActions) ? Math.max(row.completed_actions, completedActions) : row.completed_actions;
      const mergedMap = tempIdMap && typeof tempIdMap === "object"
        ? { ...parseJson(row.temp_id_map_json, {}), ...tempIdMap }
        : parseJson(row.temp_id_map_json, {});
      const progress = computeProgress(completed, total, "RUNNING");
      const ts = now();
      db.query(`
        UPDATE mcp_operations
        SET status = 'RUNNING',
            total_actions = $total,
            completed_actions = $completed,
            progress = $progress,
            phase = $phase,
            temp_id_map_json = $tempIdMap,
            updated_at = $ts
        WHERE operation_id = $id AND status IN ('QUEUED', 'RUNNING')
      `).run({
        $id: operationId,
        $total: total,
        $completed: completed,
        $progress: progress,
        $phase: phase || row.phase || "running",
        $tempIdMap: JSON.stringify(mergedMap),
        $ts: ts,
      });
      return formatRow(getRow(operationId));
    },

    complete(operationId, { status = "SUCCEEDED", completedActions, totalActions, tempIdMap, result, phase = "done" } = {}) {
      const row = getRow(operationId);
      if (!row) return null;
      const finalStatus = TERMINAL_OPERATION_STATES.has(status) ? status : "SUCCEEDED";
      const total = Number.isFinite(totalActions) ? Math.max(0, totalActions) : row.total_actions;
      const completed = Number.isFinite(completedActions) ? Math.max(0, completedActions) : (finalStatus === "SUCCEEDED" ? total : row.completed_actions);
      const mergedMap = tempIdMap && typeof tempIdMap === "object"
        ? { ...parseJson(row.temp_id_map_json, {}), ...tempIdMap }
        : parseJson(row.temp_id_map_json, {});
      const progress = computeProgress(completed, total, finalStatus);
      const ts = now();
      db.query(`
        UPDATE mcp_operations
        SET status = $status,
            total_actions = $total,
            completed_actions = $completed,
            progress = $progress,
            phase = $phase,
            temp_id_map_json = $tempIdMap,
            result_json = $result,
            error_json = NULL,
            updated_at = $ts,
            finished_at = $ts
        WHERE operation_id = $id
      `).run({
        $id: operationId,
        $status: finalStatus,
        $total: total,
        $completed: completed,
        $progress: progress,
        $phase: phase,
        $tempIdMap: JSON.stringify(mergedMap),
        $result: result !== undefined ? JSON.stringify(result) : null,
        $ts: ts,
      });
      cancelledIds.delete(operationId);
      cancelCallbacks.delete(operationId);
      return formatRow(getRow(operationId));
    },

    fail(operationId, errorPayload, { status = "FAILED", completedActions, tempIdMap, partialResult } = {}) {
      const row = getRow(operationId);
      if (!row) return null;
      const finalStatus = status === "CANCELLED" ? "CANCELLED" : "FAILED";
      const completed = Number.isFinite(completedActions) ? completedActions : row.completed_actions;
      const mergedMap = tempIdMap && typeof tempIdMap === "object"
        ? { ...parseJson(row.temp_id_map_json, {}), ...tempIdMap }
        : parseJson(row.temp_id_map_json, {});
      const progress = computeProgress(completed, row.total_actions, finalStatus);
      const ts = now();
      db.query(`
        UPDATE mcp_operations
        SET status = $status,
            completed_actions = $completed,
            progress = $progress,
            phase = $phase,
            temp_id_map_json = $tempIdMap,
            result_json = $result,
            error_json = $error,
            updated_at = $ts,
            finished_at = $ts
        WHERE operation_id = $id
      `).run({
        $id: operationId,
        $status: finalStatus,
        $completed: completed,
        $progress: progress,
        $phase: finalStatus === "CANCELLED" ? "cancelled" : "failed",
        $tempIdMap: JSON.stringify(mergedMap),
        $result: partialResult !== undefined ? JSON.stringify(partialResult) : row.result_json,
        $error: errorPayload ? JSON.stringify(errorPayload) : null,
        $ts: ts,
      });
      cancelledIds.delete(operationId);
      cancelCallbacks.delete(operationId);
      return formatRow(getRow(operationId));
    },

    get(userId, operationId) {
      const row = db.query(`
        SELECT * FROM mcp_operations WHERE operation_id = $id AND user_id = $userId
      `).get({ $id: operationId, $userId: String(userId) });
      return formatRow(row);
    },

    list(userId, { slideId = null, status = null, limit = 20 } = {}) {
      const clauses = ["user_id = $userId"];
      const params = { $userId: String(userId), $limit: Math.min(100, Math.max(1, Number(limit) || 20)) };
      if (slideId) {
        clauses.push("slide_id = $slideId");
        params.$slideId = slideId;
      }
      if (status && OPERATION_STATES.includes(status)) {
        clauses.push("status = $status");
        params.$status = status;
      }
      const rows = db.query(`
        SELECT * FROM mcp_operations
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at DESC
        LIMIT $limit
      `).all(params);
      return rows.map(formatRow);
    },

    cancel(userId, operationId) {
      const row = db.query(`
        SELECT * FROM mcp_operations WHERE operation_id = $id AND user_id = $userId
      `).get({ $id: operationId, $userId: String(userId) });
      if (!row) return null;
      if (TERMINAL_OPERATION_STATES.has(row.status)) {
        return { operation: formatRow(row), alreadyTerminal: true, cancelling: false };
      }
      cancelledIds.add(operationId);
      const cb = cancelCallbacks.get(operationId);
      if (cb) {
        try { cb(); } catch {}
      }
      if (row.status === "QUEUED") {
        const updated = this.fail(operationId, {
          code: MCP_ERROR_CODES.INTERNAL_ERROR,
          message: "Operation cancelled before execution started",
          retryable: false,
        }, { status: "CANCELLED" });
        return { operation: updated, alreadyTerminal: false, cancelling: false };
      }
      return { operation: formatRow(row), alreadyTerminal: false, cancelling: true };
    },

    isCancelled(operationId) {
      return cancelledIds.has(operationId);
    },

    onCancel(operationId, fn) {
      cancelCallbacks.set(operationId, fn);
      return () => {
        if (cancelCallbacks.get(operationId) === fn) cancelCallbacks.delete(operationId);
      };
    },

    attachPromise(operationId, promise) {
      activePromises.set(operationId, promise);
      promise.finally(() => {
        if (activePromises.get(operationId) === promise) activePromises.delete(operationId);
      });
      return promise;
    },

    async waitFor(userId, operationId, waitMs) {
      const live = activePromises.get(operationId);
      if (!live || waitMs <= 0) return this.get(userId, operationId);
      let timer = null;
      try {
        await Promise.race([
          live.catch(() => {}),
          new Promise((resolve) => { timer = setTimeout(resolve, waitMs); }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
      return this.get(userId, operationId);
    },
  };
}
