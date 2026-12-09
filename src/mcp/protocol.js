// Streamable HTTP MCP transport (JSON-RPC 2.0 over POST /mcp, DELETE /mcp).
// Zero third-party SDK dependencies: matches src/ai-web/mcp-server.js style and works with
// ChatGPT Custom Connectors, Claude Desktop / Claude.ai Custom Connectors, and mcp-remote.
import crypto from "node:crypto";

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
 *   tools: { listDefinitions: () => any[], call: (name: string, args: any, user: any) => Promise<any> },
 *   serverInfo?: { name: string, version: string },
 * }} deps
 */
export function createMcpProtocol({ oauth, tools, serverInfo = { name: "html-hub-penpot", version: "1.0.0" } }) {
  async function handleOne(message, user) {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return { response: rpcError(message?.id ?? null, -32600, "Invalid JSON-RPC request") };
    }
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;

    if (method === "initialize") {
      const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_VERSION;
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : DEFAULT_VERSION;
      const sessionId = `mcps_${crypto.randomBytes(16).toString("base64url")}`;
      return {
        sessionId,
        response: isNotification ? null : rpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo,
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
      return { response: isNotification ? null : rpcResult(id, { tools: tools.listDefinitions() }) };
    }

    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      if (typeof name !== "string" || !name) {
        return { response: isNotification ? null : rpcError(id, -32602, "Missing tool name") };
      }
      try {
        const outcome = await tools.call(name, args, user);
        if (outcome && outcome.unknownTool) {
          return { response: isNotification ? null : rpcError(id, -32602, `Unknown tool: ${name}`) };
        }
        return { response: isNotification ? null : rpcResult(id, outcome) };
      } catch (error) {
        return {
          response: isNotification ? null : rpcResult(id, {
            isError: true,
            content: [{ type: "text", text: error?.message || "Tool execution failed" }],
          }),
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

      if (Array.isArray(payload)) {
        if (!payload.length) return jsonResponse(rpcError(null, -32600, "Empty batch"), 400);
        const results = [];
        let sessionId = incomingSession;
        for (const item of payload) {
          const out = await handleOne(item, auth.user);
          if (out.sessionId) sessionId = out.sessionId;
          if (out.response) results.push(out.response);
        }
        const headers = sessionId ? { "mcp-session-id": sessionId } : {};
        if (!results.length) return new Response(null, { status: 202, headers: { "cache-control": "no-store", ...headers } });
        return jsonResponse(results, 200, headers);
      }

      const out = await handleOne(payload, auth.user);
      const sessionId = out.sessionId || incomingSession;
      const headers = sessionId ? { "mcp-session-id": sessionId } : {};
      if (!out.response) {
        return new Response(null, { status: 202, headers: { "cache-control": "no-store", ...headers } });
      }
      return jsonResponse(out.response, 200, headers);
    },
  };
}
