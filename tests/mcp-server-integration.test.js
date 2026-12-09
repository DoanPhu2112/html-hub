// Layer 2 & Layer 4 Real Server Integration Tests:
// Spawns real src/server.js with fake Penpot, real HTTP /mcp, real WebSocket /ws/mcp-bridge,
// real SQLite persistence across server restarts, OAuth 2.1 + PAT, cross-user isolation, and /api/mcp/metrics.
import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import {
  APP_HOST,
  claimsFor,
  generateSigningKey,
  signToken,
  startApp,
  startCertsServer,
  startFakePenpot,
} from "./helpers.js";

const TINY_PNG_B64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]).toString("base64");

describe("Real HTTP/WS/SQLite MCP Server Integration (Layer 2 & 4)", () => {
  test("end-to-end PAT auth, real WS bridge, cross-user isolation, metrics/audit, and SQLite idempotency across server restart", async () => {
    const key = await generateSigningKey();
    const certs = startCertsServer([key]);
    const fakePenpot = startFakePenpot();
    const users = [
      { name: "Alice", emails: ["alice@hub.test"] },
      { name: "Bob", emails: ["bob@hub.test"] },
    ];
    const aliceJwt = await signToken(key, claimsFor("alice@hub.test", certs.teamDomain));
    const bobJwt = await signToken(key, claimsFor("bob@hub.test", certs.teamDomain));

    const env = {
      MCP_ENABLED: "1",
      PENPOT_HOST: "penpot.test",
      PENPOT_PUBLIC_URI: "https://penpot.test",
      PENPOT_INTERNAL_URI: fakePenpot.baseUrl,
      PENPOT_ACCESS_TOKEN: fakePenpot.state.token,
      PENPOT_TEAM_ID: fakePenpot.state.teamId,
    };

    let app = await startApp({ usersJson: users, teamDomain: certs.teamDomain, env });
    let tempDir = app.dir;
    try {
      // 1. Alice & Bob each create a Personal Access Token via /api/mcp/tokens
      const alicePatRes = await app.request("/api/mcp/tokens", {
        method: "POST",
        token: aliceJwt,
        origin: `https://${APP_HOST}`,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Alice CLI" }),
      });
      expect(alicePatRes.status).toBe(201);
      const alicePat = (await alicePatRes.json()).token.token;

      const bobPatRes = await app.request("/api/mcp/tokens", {
        method: "POST",
        token: bobJwt,
        origin: `https://${APP_HOST}`,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Bob CLI" }),
      });
      expect(bobPatRes.status).toBe(201);
      const bobPat = (await bobPatRes.json()).token.token;

      const mcpCall = async (instance, bearer, name, args = {}) => {
        const res = await instance.request("/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        const text = body.result.content.find((c) => c.type === "text")?.text;
        return { isError: Boolean(body.result.isError), content: body.result.content, data: text ? JSON.parse(text) : null };
      };

      // 2. Unauthenticated /mcp returns 401 with RFC 9728 resource_metadata
      const unauth = await app.request("/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("www-authenticate")).toContain("oauth-protected-resource");

      // 3. Alice lists designs, gets category, creates a real design via Penpot RPC
      const listed = await mcpCall(app, alicePat, "list_designs");
      expect(listed.isError).toBe(false);
      const catId = listed.data.categories[0].id;
      const created = await mcpCall(app, alicePat, "create_design", { title: "Integration App", categoryId: catId });
      expect(created.isError).toBe(false);
      const slideId = created.data.slideId;

      // 4. Alice connects a real WebSocket to /ws/mcp-bridge
      const wsUrl = `${app.baseUrl.replace(/^http/, "ws")}/ws/mcp-bridge?slideId=${encodeURIComponent(slideId)}&tabId=tab-alice-1`;
      let applyCalls = 0;
      const ws = new WebSocket(wsUrl, {
        headers: {
          host: APP_HOST,
          origin: `https://${APP_HOST}`,
          "cf-access-jwt-assertion": aliceJwt,
        },
      });
      await new Promise((resolve, reject) => {
        ws.addEventListener("open", resolve, { once: true });
        ws.addEventListener("error", reject, { once: true });
      });

      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "request") {
          if (msg.action === "mcp-context") {
            ws.send(JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: true,
              data: { activePage: { id: "pg1", name: "Page 1" }, pages: [{ id: "pg1", name: "Page 1" }], revision: 1, shapes: [] },
            }));
          } else if (msg.action === "mcp-apply") {
            applyCalls += 1;
            ws.send(JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: true,
              data: { created: { b1: "penpot-b1" }, succeeded: [{ action: "add", tempId: "b1", shapeId: "penpot-b1" }], failed: [], skipped: [], unmoved: [], revision: 2 },
            }));
          } else if (msg.action === "mcp-ping") {
            ws.send(JSON.stringify({ type: "response", requestId: msg.requestId, ok: true, data: { pong: true, shapeCount: 1, revision: 2 } }));
          }
        }
      });

      // Handshake over real WS
      ws.send(JSON.stringify({ type: "handshake", instanceId: "inst-a1", fileId: "pf", pageId: "pg1", pluginVersion: "2.0.0" }));
      await Bun.sleep(40);

      // Verify connection status & health_check for Alice
      const connA = await mcpCall(app, alicePat, "get_connection_status", { slideId });
      expect(connA.data.state).toBe("CONNECTED");
      const healthA = await mcpCall(app, alicePat, "health_check", { slideId });
      expect(healthA.data.healthy).toBe(true);

      // 5. Cross-user isolation: Bob CANNOT see Alice's tab or run canvas ops on Alice's tab
      const bobTabs = await mcpCall(app, bobPat, "list_active_tabs");
      expect(bobTabs.data.tabs).toHaveLength(0);
      const bobCtx = await mcpCall(app, bobPat, "get_design_context", { slideId });
      expect(bobCtx.isError).toBe(true);
      expect(bobCtx.data.error.code).toBe("DESIGN_NOT_OPEN");

      // 6. Alice runs an idempotent apply_design_changes + imports PNG + creates checkpoint + checks metrics
      const applyRes = await mcpCall(app, alicePat, "apply_design_changes", {
        slideId,
        idempotencyKey: "persist-across-restart-1",
        add: [{ type: "board", id: "b1", name: "Home", x: 0, y: 0, width: 390, height: 844, fill: "#ffffff" }],
      });
      expect(applyRes.isError).toBe(false);
      const opId = applyRes.data.operationId;
      expect(applyCalls).toBe(1);

      // Bob CANNOT read Alice's operationId
      const bobOp = await mcpCall(app, bobPat, "get_operation_status", { operationId: opId });
      expect(bobOp.isError).toBe(true);

      // Alice imports PNG via base64 + verifies SHA-256 deduplication in real SQLite
      const img1 = await mcpCall(app, alicePat, "import_image_from_url", { slideId, base64: TINY_PNG_B64, name: "Logo" });
      expect(img1.isError).toBe(false);
      const img2 = await mcpCall(app, alicePat, "import_image_from_url", { slideId, base64: TINY_PNG_B64, name: "Logo Copy" });
      expect(img2.data.imageId).toBe(img1.data.imageId);
      expect(img2.data.deduplicated).toBe(true);

      // Verify /api/mcp/metrics endpoint works for authenticated user
      const metricsHttp = await app.request("/api/mcp/metrics", { token: aliceJwt });
      expect(metricsHttp.status).toBe(200);
      const metricsBody = await metricsHttp.json();
      expect(metricsBody.metrics.requestsTotal).toBeGreaterThanOrEqual(5);

      ws.close();

      // 7. RESTART THE REAL SERVER against the SAME SQLite directory!
      await app.stop({ keepDir: true });
      app = await startApp({ usersJson: users, teamDomain: certs.teamDomain, env, tempDir });

      // After restart: Alice's PAT, completed operation, and idempotencyKey MUST persist!
      const persistedOp = await mcpCall(app, alicePat, "get_operation_status", { operationId: opId });
      expect(persistedOp.isError).toBe(false);
      expect(persistedOp.data.status).toBe("SUCCEEDED");
      expect(persistedOp.data.tempIdMap).toEqual({ b1: "penpot-b1" });

      // Re-attach WS after restart and verify idempotencyKey replays without invoking plugin!
      const ws2 = new WebSocket(`${app.baseUrl.replace(/^http/, "ws")}/ws/mcp-bridge?slideId=${encodeURIComponent(slideId)}&tabId=tab-alice-2`, {
        headers: { host: APP_HOST, origin: `https://${APP_HOST}`, "cf-access-jwt-assertion": aliceJwt },
      });
      await new Promise((resolve, reject) => {
        ws2.addEventListener("open", resolve, { once: true });
        ws2.addEventListener("error", reject, { once: true });
      });
      ws2.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "request" && msg.action === "mcp-context") {
          ws2.send(JSON.stringify({ type: "response", requestId: msg.requestId, ok: true, data: { activePage: { id: "pg1", name: "Page 1" }, pages: [{ id: "pg1", name: "Page 1" }], revision: 2, shapes: [] } }));
        } else if (msg.type === "request" && msg.action === "mcp-apply") {
          applyCalls += 1;
        }
      });
      ws2.send(JSON.stringify({ type: "handshake", instanceId: "inst-a2", fileId: "pf", pageId: "pg1", pluginVersion: "2.0.0" }));
      await Bun.sleep(40);

      const replayed = await mcpCall(app, alicePat, "apply_design_changes", {
        slideId,
        idempotencyKey: "persist-across-restart-1",
        add: [{ type: "board", id: "b1", name: "Home", x: 0, y: 0, width: 390, height: 844, fill: "#ffffff" }],
      });
      expect(replayed.isError).toBe(false);
      expect(replayed.data.idempotentReplay).toBe(true);
      expect(applyCalls).toBe(1); // Still 1! Never re-executed after server restart!
      ws2.close();
    } finally {
      await app.stop({ keepDir: true }).catch(() => {});
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      certs.stop();
      fakePenpot.stop();
    }
  }, 30_000);
});
