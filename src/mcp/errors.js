// Canonical structured MCP error codes, error envelopes, and structured JSON logging with correlation IDs.
import crypto from "node:crypto";

export const MCP_ERROR_CODES = Object.freeze({
  PLUGIN_DISCONNECTED: "PLUGIN_DISCONNECTED",
  DESIGN_NOT_OPEN: "DESIGN_NOT_OPEN",
  DESIGN_BUSY: "DESIGN_BUSY",
  OPERATION_TIMEOUT: "OPERATION_TIMEOUT",
  INVALID_PAYLOAD: "INVALID_PAYLOAD",
  INVALID_SHAPE_ID: "INVALID_SHAPE_ID",
  INVALID_PARENT_ID: "INVALID_PARENT_ID",
  FILE_NOT_FOUND: "FILE_NOT_FOUND",
  ASSET_NOT_FOUND: "ASSET_NOT_FOUND",
  ASSET_FETCH_FAILED: "ASSET_FETCH_FAILED",
  SCREENSHOT_RENDER_FAILED: "SCREENSHOT_RENDER_FAILED",
  INVALID_EXPORT_BOUNDS: "INVALID_EXPORT_BOUNDS",
  REVISION_CONFLICT: "REVISION_CONFLICT",
  READ_ONLY: "READ_ONLY",
  INTERNAL_ERROR: "INTERNAL_ERROR",
});

export class McpStructuredError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{
   *   retryable?: boolean,
   *   operationId?: string,
   *   operationState?: string,
   *   recommendedAction?: string,
   *   correlationId?: string,
   *   details?: Record<string, any>,
   * }} [meta]
   */
  constructor(code, message, meta = {}) {
    super(String(message || "MCP error"));
    this.name = "McpStructuredError";
    this.code = code || MCP_ERROR_CODES.INTERNAL_ERROR;
    this.retryable = Boolean(meta.retryable);
    if (meta.operationId) this.operationId = meta.operationId;
    if (meta.operationState) this.operationState = meta.operationState;
    if (meta.recommendedAction) this.recommendedAction = meta.recommendedAction;
    if (meta.correlationId) this.correlationId = meta.correlationId;
    if (meta.details && typeof meta.details === "object") this.details = meta.details;
  }

  toPayload(extra = {}) {
    const out = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
    const correlationId = extra.correlationId || this.correlationId;
    const operationId = extra.operationId || this.operationId;
    const operationState = extra.operationState || this.operationState;
    const recommendedAction = extra.recommendedAction || this.recommendedAction;
    const details = extra.details || this.details;
    if (correlationId) out.correlationId = correlationId;
    if (operationId) out.operationId = operationId;
    if (operationState) out.operationState = operationState;
    if (recommendedAction) out.recommendedAction = recommendedAction;
    if (details && Object.keys(details).length > 0) out.details = details;
    return out;
  }
}

export function newCorrelationId() {
  return `cor_${crypto.randomBytes(6).toString("hex")}`;
}

/** Maps a bridge or plugin error into a McpStructuredError with actionable recovery guidance. */
export function toStructuredError(err, fallbackCode = MCP_ERROR_CODES.INTERNAL_ERROR, extra = {}) {
  if (err instanceof McpStructuredError) {
    return new McpStructuredError(err.code, err.message, {
      retryable: err.retryable,
      operationId: extra.operationId || err.operationId,
      operationState: extra.operationState || err.operationState,
      recommendedAction: extra.recommendedAction || err.recommendedAction,
      correlationId: extra.correlationId || err.correlationId,
      details: extra.details ? { ...(err.details || {}), ...extra.details } : err.details,
    });
  }

  const rawCode = err && typeof err === "object" ? err.code : undefined;
  const rawMessage = err instanceof Error ? err.message : String(err || "Tool execution failed");
  const rawDetails = err && typeof err === "object" && err.details && typeof err.details === "object" ? err.details : undefined;

  if (rawCode && Object.values(MCP_ERROR_CODES).includes(rawCode)) {
    return new McpStructuredError(rawCode, rawMessage, {
      retryable: Boolean(err.retryable),
      recommendedAction: err.recommendedAction,
      details: rawDetails,
      ...extra,
    });
  }

  switch (rawCode) {
    case "plugin_not_connected":
    case "tab_disconnected":
    case "send_failed":
      return new McpStructuredError(MCP_ERROR_CODES.PLUGIN_DISCONNECTED, rawMessage, {
        retryable: true,
        recommendedAction: "reconnect_design",
        details: rawDetails,
        ...extra,
      });
    case "tab_not_open":
    case "no_active_tab":
    case "no_browser_tab":
    case "preview_blocking_navigation":
      return new McpStructuredError(MCP_ERROR_CODES.DESIGN_NOT_OPEN, rawMessage, {
        retryable: rawCode !== "preview_blocking_navigation",
        recommendedAction: "open_design",
        details: rawDetails,
        ...extra,
      });
    case "design_busy":
      return new McpStructuredError(MCP_ERROR_CODES.DESIGN_BUSY, rawMessage, {
        retryable: true,
        recommendedAction: "get_connection_status",
        details: rawDetails,
        ...extra,
      });
    case "timeout":
      return new McpStructuredError(MCP_ERROR_CODES.OPERATION_TIMEOUT, rawMessage, {
        retryable: true,
        recommendedAction: extra.operationId ? "get_operation_status" : "health_check",
        details: rawDetails,
        ...extra,
      });
    default: {
      // Infer structured code from well-known plugin error messages when no explicit code was attached.
      const lower = rawMessage.toLowerCase();
      let code = fallbackCode;
      let retryable = false;
      let recommendedAction;
      if (lower.includes("not found on the current page") || lower.includes("no shape has this id")) {
        code = MCP_ERROR_CODES.INVALID_SHAPE_ID;
        recommendedAction = "get_design_context";
      } else if (lower.includes("no board has the id") || lower.includes("not a board")) {
        code = MCP_ERROR_CODES.INVALID_PARENT_ID;
        recommendedAction = "get_design_context";
      } else if (lower.includes("zero-width") || lower.includes("zero-height") || lower.includes("no board or shape to export") || lower.includes("empty canvas")) {
        code = MCP_ERROR_CODES.INVALID_EXPORT_BOUNDS;
        recommendedAction = "get_canvas_bounds";
      } else if (lower.includes("empty png") || lower.includes("empty jpeg") || lower.includes("export()") || lower.includes("exported png")) {
        code = MCP_ERROR_CODES.SCREENSHOT_RENDER_FAILED;
        retryable = true;
      } else if (lower.includes("not connected") || lower.includes("dropped") || lower.includes("no write access")) {
        code = MCP_ERROR_CODES.PLUGIN_DISCONNECTED;
        retryable = true;
        recommendedAction = "reconnect_design";
      } else if (lower.includes("revision")) {
        code = MCP_ERROR_CODES.REVISION_CONFLICT;
        recommendedAction = "get_design_context";
      }
      return new McpStructuredError(code, rawMessage, {
        retryable,
        recommendedAction,
        details: rawDetails,
        ...extra,
      });
    }
  }
}

/** Formats an error into a standard MCP tool response with structured JSON payload. */
export function toolErrorResult(err, extra = {}) {
  const structured = toStructuredError(err, extra.fallbackCode || MCP_ERROR_CODES.INTERNAL_ERROR, extra);
  const payload = structured.toPayload(extra);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: payload }) }],
  };
}

/** Emits a structured single-line JSON log entry for MCP observability without leaking secrets. */
export function logMcpEvent(event, logger = console) {
  const level = event.level || (event.errorCode ? "warn" : "info");
  const entry = {
    ts: new Date().toISOString(),
    component: "mcp",
    ...event,
  };
  delete entry.level;
  const line = `[mcp] ${JSON.stringify(entry)}`;
  if (level === "error" && typeof logger.error === "function") logger.error(line);
  else if (level === "warn" && typeof logger.warn === "function") logger.warn(line);
  else if (typeof logger.log === "function") logger.log(line);
}
