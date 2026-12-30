// Streamable HTTP MCP transport (JSON-RPC 2.0 over POST /mcp, DELETE /mcp).
// Zero third-party SDK dependencies: works with ChatGPT Custom Connectors, Claude Desktop / Claude.ai, and mcp-remote.
// Assigns correlation IDs, emits structured JSON logs, and guarantees structured error envelopes.
import crypto from "node:crypto";
import { logMcpEvent, newCorrelationId, toolErrorResult } from "./errors.js";

const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_VERSION = "2025-06-18";

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message, data) {
  return { jsonrpc: "2.0", id, error: data !== undefined ? { code, message, data } : { code, message } };
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

/**
 * @param {{
 *   oauth: ReturnType<import("./oauth.js").createMcpOAuth>,
 *   tools: { listDefinitions: (user: any) => any[], call: (name: string, args: any, user: any, meta?: { correlationId: string }) => Promise<any> },
 *   serverInfo?: { name: string, version: string },
 *   logger?: { log?: Function, warn?: Function, error?: Function } | null,
 * }} deps
 */
export function createMcpProtocol({
  oauth,
  tools,
  skills = null,
  instructions: baseInstructions = "",
  serverInfo = { name: "html-hub-penpot", version: "2.0.0" },
  logger = null,
  metrics = null,
}) {
  async function handleOne(message, user, incomingCorrelationId) {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return { response: rpcError(message?.id ?? null, -32600, "Invalid JSON-RPC request") };
    }
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;

    if (method === "initialize") {
      const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_VERSION;
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : DEFAULT_VERSION;
      const sessionId = `mcps_${crypto.randomBytes(16).toString("base64url")}`;
      const capabilities = {
        tools: { listChanged: false },
        ...(skills ? {
          prompts: { listChanged: true },
          resources: { listChanged: true, subscribe: false },
        } : {}),
      };
      const instructions = [baseInstructions, skills?.buildServerInstructions()].filter(Boolean).join("\n\n");
      return {
        sessionId,
        response: isNotification ? null : rpcResult(id, {
          protocolVersion,
          capabilities,
          serverInfo,
          ...(instructions ? { instructions } : {}),
        }),
      };
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return { response: null };
    }

    if (method === "ping") {
      return { response: isNotification ? null : rpcResult(id, {}) };
    }

    if (method === "tools/list") {
      return { response: isNotification ? null : rpcResult(id, { tools: tools.listDefinitions(user) }) };
    }

    if (skills && method === "prompts/list") {
      return { response: isNotification ? null : rpcResult(id, { prompts: skills.listMcpPrompts() }) };
    }

    if (skills && method === "prompts/get") {
      const name = params?.name;
      if (typeof name !== "string" || !name) {
        return { response: isNotification ? null : rpcError(id, -32602, "Missing prompt name") };
      }
      const prompt = skills.getMcpPrompt(name, params?.arguments || {});
      if (!prompt) {
        return { response: isNotification ? null : rpcError(id, -32602, `Unknown prompt: ${name}`) };
      }
      return { response: isNotification ? null : rpcResult(id, prompt) };
    }

    if (skills && method === "resources/list") {
      return { response: isNotification ? null : rpcResult(id, { resources: skills.listMcpResources() }) };
    }

    if (skills && method === "resources/read") {
      const uri = params?.uri;
      if (typeof uri !== "string" || !uri) {
        return { response: isNotification ? null : rpcError(id, -32602, "Missing resource uri") };
      }
      const resource = skills.readMcpResource(uri);
      if (!resource) {
        return { response: isNotification ? null : rpcError(id, -32602, `Unknown resource: ${uri}`) };
      }
      return { response: isNotification ? null : rpcResult(id, resource) };
    }

    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      if (typeof name !== "string" || !name) {
        return { response: isNotification ? null : rpcError(id, -32602, "Missing tool name") };
      }
      const correlationId = incomingCorrelationId || newCorrelationId();
      const started = Date.now();
      try {
        const outcome = await tools.call(name, args, user, { correlationId });
        if (outcome && outcome.unknownTool) {
          return { response: isNotification ? null : rpcError(id, -32602, `Unknown tool: ${name}`) };
        }
        const durationMs = Date.now() - started;
        let errorCode;
        if (outcome?.isError && outcome?.content?.[0]?.text) {
          try { errorCode = JSON.parse(outcome.content[0].text)?.error?.code; } catch {}
        }
        if (metrics) {
          metrics.recordRequest({ tool: name, durationMs, ok: !outcome?.isError, errorCode });
          if (name.startsWith("export_") || name === "get_design_preview") {
            metrics.recordScreenshot({ ok: !outcome?.isError, durationMs });
          }
        }
        if (logger) {
          logMcpEvent({
            correlationId,
            userId: String(user?.id ?? ""),
            tool: name,
            slideId: typeof (args.slideId ?? args.fileId) === "string" ? args.slideId ?? args.fileId : undefined,
            durationMs,
            outcome: outcome?.isError ? "error" : "ok",
            ...(errorCode ? { errorCode } : {}),
          }, logger);
        }
        return { response: isNotification ? null : rpcResult(id, outcome) };
      } catch (error) {
        const durationMs = Date.now() - started;
        const errRes = toolErrorResult(error, { correlationId });
        let errorCode;
        try { errorCode = JSON.parse(errRes.content[0].text)?.error?.code; } catch {}
        if (metrics) {
          metrics.recordRequest({ tool: name, durationMs, ok: false, errorCode });
          if (name.startsWith("export_") || name === "get_design_preview") {
            metrics.recordScreenshot({ ok: false, durationMs });
          }
        }
        if (logger) {
          logMcpEvent({
            level: "warn",
            correlationId,
            userId: String(user?.id ?? ""),
            tool: name,
            slideId: typeof (args.slideId ?? args.fileId) === "string" ? args.slideId ?? args.fileId : undefined,
            durationMs,
            outcome: "exception",
            errorCode,
            message: error?.message || "Tool execution failed",
          }, logger);
        }
        return {
          response: isNotification ? null : rpcResult(id, errRes),
        };
      }
    }

    if (isNotification) return { response: null };
    return { response: rpcError(id, -32601, `Method not found: ${method}`) };
  }

  return {
    async handleRequest(request) {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "allow": "POST, DELETE, OPTIONS",
            "cache-control": "no-store",
          },
        });
      }

      const auth = oauth.authenticateBearer(request);
      if (!auth.ok) return auth.response;

      if (request.method === "DELETE") {
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }

      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed. Use POST /mcp for Streamable HTTP." }, 405, { allow: "POST, DELETE, OPTIONS" });
      }

      let payload;
      try {
        payload = await request.json();
      } catch {
        return jsonResponse(rpcError(null, -32700, "Parse error: invalid JSON"), 400);
      }

      const incomingSession = request.headers.get("mcp-session-id") || "";
      const incomingCorrelation = (request.headers.get("x-correlation-id") || "").trim().slice(0, 64) || "";

      if (Array.isArray(payload)) {
        if (!payload.length) return jsonResponse(rpcError(null, -32600, "Empty batch"), 400);
        const results = [];
        let sessionId = incomingSession;
        for (const item of payload) {
          const out = await handleOne(item, auth.user, incomingCorrelation);
          if (out.sessionId) sessionId = out.sessionId;
          if (out.response) results.push(out.response);
        }
        const headers = sessionId ? { "mcp-session-id": sessionId } : {};
        if (!results.length) return new Response(null, { status: 202, headers: { "cache-control": "no-store", ...headers } });
        return jsonResponse(results, 200, headers);
      }

      const out = await handleOne(payload, auth.user, incomingCorrelation);
      const sessionId = out.sessionId || incomingSession;
      const headers = {
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        ...(incomingCorrelation ? { "x-correlation-id": incomingCorrelation } : {}),
      };
      if (!out.response) {
        return new Response(null, { status: 202, headers: { "cache-control": "no-store", ...headers } });
      }
      return jsonResponse(out.response, 200, headers);
    },
  };
}
