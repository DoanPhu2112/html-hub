import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createMcpOAuth, initMcpSchema } from "../src/mcp/oauth.js";
import { createMcpBridge } from "../src/mcp/bridge.js";
import { createMcpOperationStore } from "../src/mcp/operations.js";
import { createMcpTools } from "../src/mcp/tools.js";
import { createMcpProtocol } from "../src/mcp/protocol.js";
import { MCP_ERROR_CODES } from "../src/mcp/errors.js";

// Minimal valid 1x1 PNG bytes
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function setup({ openPreview = false, fetchImpl } = {}) {
  const db = new Database(":memory:");
  initMcpSchema(db);
  const operations = createMcpOperationStore({ db });
  const alice = { id: "u1", name: "Alice", emails: ["alice@example.com"] };
  const oauth = createMcpOAuth({
    db,
    publicOrigin: "https://hub.example.com",
    getUserById: (id) => (id === "u1" ? alice : null),
  });
  const pat = oauth.createPersonalToken("u1", "Test");
  const bridge = createMcpBridge({ publicOrigin: "https://hub.example.com" });

  const slides = [
    { id: "login-ui", title: "Login UI", categoryId: "cat-1", categoryName: "Mobile", currentVersion: 2, updatedAt: "2026-12-09T00:00:00Z" },
  ];
  const versionsBySlide = {
    "login-ui": [
      { version: 1, description: "Initial", fileSize: 1000, sha256: "aaa", penpotRevn: 1, createdAt: "2026-12-08T00:00:00Z" },
      { version: 2, description: "Updated hero", fileSize: 1450, sha256: "bbb", penpotRevn: 4, createdAt: "2026-12-09T00:00:00Z" },
    ],
  };
  const images = new Map();
  let versionCounter = 2;

  const tools = createMcpTools({
    bridge,
    operations,
    publicOrigin: "https://hub.example.com",
    listCategories: () => [{ id: "cat-1", name: "Mobile" }],
    listDesignSlides: ({ categoryId, query, limit }) => slides
      .filter((s) => (!categoryId || s.categoryId === categoryId) && (!query || s.title.toLowerCase().includes(query.toLowerCase())))
      .slice(0, limit),
    listDesignVersions: (slideId) => versionsBySlide[slideId] || [],
    createDesign: async ({ title, categoryId }) => {
      const created = { id: "new-design", title, categoryId, categoryName: "Mobile", currentVersion: 1, updatedAt: "2026-12-09T01:00:00Z" };
      slides.push(created);
      return created;
    },
    saveDesignVersion: async ({ slideId }) => {
      versionCounter += 1;
      return { version: versionCounter, slideId };
    },
    hasOpenPreview: () => openPreview,
    listSlideImages: (slideId) => [...images.values()].filter((img) => img.slideId === slideId),
    readSlideImageBase64: (slideId, imageId) => {
      const img = images.get(imageId);
      return img && img.slideId === slideId
        ? { name: img.name, mime: img.mime, width: img.width, height: img.height, sourceUrl: img.sourceUrl, data: img.base64, ...(img.svg ? { svg: img.svg } : {}) }
        : null;
    },
    storeSlideImage: (slideId, _userId, bytes, info, name, meta = {}) => {
      const existing = meta.sha256 ? [...images.values()].find((i) => i.slideId === slideId && i.sha256 === meta.sha256) : null;
      if (existing) return { ...existing, deduplicated: true };
      const id = `img_${images.size + 1}`;
      const record = {
        id,
        slideId,
        name,
        mime: info.mime,
        width: info.width,
        height: info.height,
        sha256: meta.sha256,
        sourceUrl: meta.sourceUrl || undefined,
        base64: Buffer.from(bytes).toString("base64"),
        ...(info.mime === "image/svg+xml" ? { svg: new TextDecoder().decode(bytes) } : {}),
      };
      images.set(id, record);
      return { ...record, deduplicated: false };
    },
    replaceSlideImage: (slideId, imageId, bytes, info, name, meta = {}) => {
      const existing = images.get(imageId);
      if (!existing || existing.slideId !== slideId) return null;
      const updated = { ...existing, name, mime: info.mime, width: info.width, height: info.height, sha256: meta.sha256, base64: Buffer.from(bytes).toString("base64") };
      images.set(imageId, updated);
      return updated;
    },
    deleteSlideImage: (slideId, imageId) => {
      const existing = images.get(imageId);
      if (!existing || existing.slideId !== slideId) return false;
      images.delete(imageId);
      return true;
    },
    fetchImpl,
  });

  const protocol = createMcpProtocol({ oauth, tools });

  // Attach a fake tab for Alice that auto-responds to plugin actions (supports async handlers)
  const tabHandlers = new Map();
  const ws = {
    data: { kind: "mcp-bridge", userId: "u1", tabId: "t1", slideId: "login-ui", penpotFileId: "pf-1", title: "Login UI" },
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === "request") {
        const handler = tabHandlers.get(msg.action);
        queueMicrotask(async () => {
          if (!handler) {
            bridge.websocket.message(ws, JSON.stringify({ type: "response", requestId: msg.requestId, ok: false, error: `No handler for ${msg.action}` }));
          } else {
            try {
              const data = await handler(msg.payload, msg);
              bridge.websocket.message(ws, JSON.stringify({ type: "response", requestId: msg.requestId, ok: true, data }));
            } catch (e) {
              bridge.websocket.message(ws, JSON.stringify({ type: "response", requestId: msg.requestId, ok: false, error: e.message }));
            }
          }
        });
      }
    },
    close() {},
  };
  bridge.websocket.open(ws);
  bridge.websocket.message(ws, JSON.stringify({ type: "handshake", instanceId: "inst-1", fileId: "pf-1", pageId: "pg1", pluginVersion: "2.0.0" }));

  const rpc = (method, params, token = pat.token) => protocol.handleRequest(new Request("https://hub.example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));

  return { protocol, rpc, tabHandlers, pat, bridge, operations, ws };
}

describe("MCP Streamable HTTP protocol & Phase 1/2 tools", () => {
  test("rejects unauthenticated requests with 401 and WWW-Authenticate resource_metadata", async () => {
    const { rpc } = setup();
    const res = await rpc("tools/list", {}, null);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("https://hub.example.com/.well-known/oauth-protected-resource");
  });

  test("initialize and tools/list preserve all 11 v1 tools and expose Phase 1 & 2 tools", async () => {
    const { rpc } = setup();
    const initRes = await rpc("initialize", { protocolVersion: "2025-06-18" });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("mcp-session-id")).toMatch(/^mcps_/);
    const initBody = await initRes.json();
    expect(initBody.result.protocolVersion).toBe("2025-06-18");

    const listRes = await rpc("tools/list", {});
    const listBody = await listRes.json();
    const names = listBody.result.tools.map((t) => t.name);
    // Original 11 tools preserved at front in exact order
    expect(names.slice(0, 11)).toEqual([
      "list_designs",
      "create_design",
      "open_design",
      "list_active_tabs",
      "save_design_version",
      "get_design_context",
      "get_selection",
      "export_design_screenshot",
      "apply_design_changes",
      "import_image_from_url",
      "switch_page",
    ]);
    // Phase 1 & Phase 2 additions present
    for (const required of [
      "get_connection_status", "health_check", "reconnect_design",
      "get_operation_status", "list_operations", "cancel_operation",
      "focus_design", "switch_design", "get_active_design", "close_design",
      "export_board", "export_page", "export_selection", "export_multiple_boards",
      "get_design_preview", "get_canvas_bounds", "validate_layout", "compare_design_versions",
      "get_shape", "get_shape_tree", "get_board_context", "get_design_summary", "search_shapes", "get_context_diff",
      "list_assets", "get_asset", "find_asset", "replace_asset", "delete_unused_assets",
    ]) {
      expect(names).toContain(required);
    }
  });

  test("Hub tools, navigation, and version comparison", async () => {
    const { rpc } = setup();
    const listed = await (await rpc("tools/call", { name: "list_designs", arguments: {} })).json();
    expect(JSON.parse(listed.result.content[0].text).designs).toHaveLength(1);

    const created = await (await rpc("tools/call", { name: "create_design", arguments: { title: "Checkout", categoryId: "cat-1" } })).json();
    expect(JSON.parse(created.result.content[0].text).slideId).toBe("new-design");

    const openedAlready = await (await rpc("tools/call", { name: "open_design", arguments: { slideId: "login-ui" } })).json();
    expect(JSON.parse(openedAlready.result.content[0].text).status).toBe("already_open");

    const active = await (await rpc("tools/call", { name: "get_active_design", arguments: {} })).json();
    expect(JSON.parse(active.result.content[0].text).active.slideId).toBe("login-ui");

    const conn = await (await rpc("tools/call", { name: "get_connection_status", arguments: {} })).json();
    expect(JSON.parse(conn.result.content[0].text).state).toBe("CONNECTED");

    const diffVer = await (await rpc("tools/call", { name: "compare_design_versions", arguments: { slideId: "login-ui" } })).json();
    const diffData = JSON.parse(diffVer.result.content[0].text);
    expect(diffData.changed).toBe(true);
    expect(diffData.revnDelta).toBe(3);

    const saved = await (await rpc("tools/call", { name: "save_design_version", arguments: { description: "Added hero" } })).json();
    expect(JSON.parse(saved.result.content[0].text).version).toBe(3);
  });

  test("Adaptive sync-to-async apply_design_changes, idempotency replay/conflict, and get_operation_status", async () => {
    const { rpc, tabHandlers } = setup();
    tabHandlers.set("mcp-context", () => ({
      activePage: { id: "pg1", name: "Page 1" },
      pages: [{ id: "pg1", name: "Page 1" }],
      selectionIds: [],
      revision: 1,
      totalShapes: 0,
      truncated: false,
      shapes: [],
    }));
    let applyCalls = 0;
    tabHandlers.set("mcp-apply", async () => {
      applyCalls += 1;
      await Bun.sleep(60);
      return {
        created: { "hero-board": "penpot-uuid-1" },
        succeeded: [{ action: "add", tempId: "hero-board", shapeId: "penpot-uuid-1" }],
        failed: [],
        skipped: [],
        unmoved: [],
        revision: 2,
      };
    });

    // Short waitMs returns RUNNING cleanly instead of timing out!
    const slowRes = await (await rpc("tools/call", {
      name: "apply_design_changes",
      arguments: {
        idempotencyKey: "hero-op-1",
        waitMs: 15,
        add: [{ type: "board", id: "hero-board", name: "Hero", x: 0, y: 0, width: 390, height: 844, fill: "#ffffff" }],
      },
    })).json();
    expect(slowRes.result.isError).toBeUndefined();
    const running = JSON.parse(slowRes.result.content[0].text);
    expect(["QUEUED", "RUNNING"]).toContain(running.status);
    expect(running.operationId).toMatch(/^op_/);
    expect(running.recommendedAction).toBe("get_operation_status");

    // Wait for background completion and poll get_operation_status
    await Bun.sleep(90);
    const polled = await (await rpc("tools/call", {
      name: "get_operation_status",
      arguments: { operationId: running.operationId },
    })).json();
    const done = JSON.parse(polled.result.content[0].text);
    expect(done.status).toBe("SUCCEEDED");
    expect(done.result.addedIds["hero-board"]).toBe("penpot-uuid-1");

    // Retrying with the same idempotencyKey replays result WITHOUT running mcp-apply again
    const replay = await (await rpc("tools/call", {
      name: "apply_design_changes",
      arguments: {
        idempotencyKey: "hero-op-1",
        add: [{ type: "board", id: "hero-board", name: "Hero", x: 0, y: 0, width: 390, height: 844, fill: "#ffffff" }],
      },
    })).json();
    const replayData = JSON.parse(replay.result.content[0].text);
    expect(replayData.idempotentReplay).toBe(true);
    expect(replayData.addedIds["hero-board"]).toBe("penpot-uuid-1");
    expect(applyCalls).toBe(1);

    // Reusing same idempotencyKey with different payload returns structured INVALID_PAYLOAD error
    const conflict = await (await rpc("tools/call", {
      name: "apply_design_changes",
      arguments: {
        idempotencyKey: "hero-op-1",
        add: [{ type: "board", id: "other-board", name: "Other", x: 500, y: 0, width: 390, height: 844 }],
      },
    })).json();
    expect(conflict.result.isError).toBe(true);
    const conflictErr = JSON.parse(conflict.result.content[0].text).error;
    expect(conflictErr.code).toBe(MCP_ERROR_CODES.INVALID_PAYLOAD);
    expect(conflictErr.correlationId).toMatch(/^cor_/);
  });

  test("Visual tools (export_design_screenshot, export_multiple_boards, validate_layout) and structured errors", async () => {
    const { rpc, tabHandlers } = setup();
    const b64 = Buffer.from(TINY_PNG).toString("base64");
    tabHandlers.set("mcp-export-png", () => ({
      shapeId: "b1",
      name: "Screen",
      width: 390,
      height: 844,
      format: "png",
      mimeType: "image/png",
      bytes: TINY_PNG.byteLength,
      base64: b64,
    }));
    tabHandlers.set("mcp-export-batch", () => ({
      exports: [
        { boardId: "b1", shapeId: "b1", name: "S1", width: 390, height: 844, mimeType: "image/png", bytes: TINY_PNG.byteLength, base64: b64 },
        { boardId: "b2", shapeId: "b2", name: "S2", width: 390, height: 844, mimeType: "image/png", bytes: TINY_PNG.byteLength, base64: b64 },
      ],
      failed: [],
      totalActions: 2,
      completedActions: 2,
    }));
    tabHandlers.set("mcp-context", () => ({
      activePage: { id: "pg1", name: "Page 1" },
      pages: [{ id: "pg1", name: "Page 1" }],
      revision: 3,
      shapes: [
        { id: "b1", type: "board", name: "Home", x: 0, y: 0, width: 390, height: 844, fill: "#ffffff" },
        { id: "t1", type: "text", name: "Bad", parentId: "b1", x: 10, y: 10, width: 40, height: 18, text: "A very long text that overflows", fontSize: 16, textColor: "#eeeeee" },
      ],
    }));

    const shot = await (await rpc("tools/call", { name: "export_design_screenshot", arguments: {} })).json();
    expect(shot.result.content[0]).toEqual({ type: "image", data: b64, mimeType: "image/png" });

    const multi = await (await rpc("tools/call", { name: "export_multiple_boards", arguments: {} })).json();
    expect(multi.result.content.filter((c) => c.type === "image")).toHaveLength(2);

    const validated = await (await rpc("tools/call", { name: "validate_layout", arguments: {} })).json();
    const report = JSON.parse(validated.result.content[0].text);
    expect(report.issues.some((i) => i.type === "TEXT_OVERFLOW")).toBe(true);
    expect(report.issues.some((i) => i.type === "LOW_CONTRAST")).toBe(true);

    // Structured error when AI preview blocks write
    const blocked = setup({ openPreview: true });
    blocked.tabHandlers.set("mcp-context", () => ({ shapes: [] }));
    const blockedRes = await (await blocked.rpc("tools/call", {
      name: "apply_design_changes",
      arguments: { add: [{ type: "rect", id: "r1", x: 0, y: 0, width: 50, height: 50 }] },
    })).json();
    expect(blockedRes.result.isError).toBe(true);
    const errPayload = JSON.parse(blockedRes.result.content[0].text).error;
    expect(errPayload.code).toBe(MCP_ERROR_CODES.DESIGN_BUSY);
    expect(errPayload.correlationId).toMatch(/^cor_/);
  });

  test("Asset lifecycle: PNG + sanitized SVG + dedup + batch + list/find/replace/delete_unused", async () => {
    const { rpc, tabHandlers } = setup({
      fetchImpl: async (url) => {
        if (url.includes("logo.png")) return { url, status: 200, contentType: "image/png", bytes: TINY_PNG };
        if (url.includes("icon.svg")) return { url, status: 200, contentType: "image/svg+xml", bytes: new TextEncoder().encode('<svg viewBox="0 0 24 24"><script>alert(1)</script><circle cx="12" cy="12" r="10"/></svg>') };
        throw new Error("Address blocked (not a public address)");
      },
    });
    tabHandlers.set("mcp-assets-used", () => ({ imageIds: ["img_1"] }));

    // Import PNG
    const ok = await (await rpc("tools/call", { name: "import_image_from_url", arguments: { url: "https://example.com/logo.png", name: "VCB Logo" } })).json();
    const img1 = JSON.parse(ok.result.content[0].text);
    expect(img1.imageId).toBe("img_1");
    expect(img1.deduplicated).toBe(false);

    // Re-importing identical bytes deduplicates to img_1
    const dup = await (await rpc("tools/call", { name: "import_image_from_url", arguments: { base64: Buffer.from(TINY_PNG).toString("base64") } })).json();
    expect(JSON.parse(dup.result.content[0].text).imageId).toBe("img_1");
    expect(JSON.parse(dup.result.content[0].text).deduplicated).toBe(true);

    // Import sanitized SVG
    const svg = await (await rpc("tools/call", { name: "import_image_from_url", arguments: { url: "https://example.com/icon.svg" } })).json();
    expect(svg.result.isError).toBeUndefined();
    const svgData = JSON.parse(svg.result.content[0].text);
    expect(svgData.mime).toBe("image/svg+xml");
    expect(svgData.width).toBe(24);

    // SSRF blocked with structured ASSET_FETCH_FAILED
    const ssrf = await (await rpc("tools/call", { name: "import_image_from_url", arguments: { url: "http://169.254.169.254/latest" } })).json();
    expect(ssrf.result.isError).toBe(true);
    expect(JSON.parse(ssrf.result.content[0].text).error.code).toBe(MCP_ERROR_CODES.ASSET_FETCH_FAILED);

    // List, find, get, delete_unused_assets
    const listed = await (await rpc("tools/call", { name: "list_assets", arguments: {} })).json();
    expect(JSON.parse(listed.result.content[0].text).total).toBe(2);

    const found = await (await rpc("tools/call", { name: "find_asset", arguments: { query: "vcb" } })).json();
    expect(JSON.parse(found.result.content[0].text).assets).toHaveLength(1);

    const unused = await (await rpc("tools/call", { name: "delete_unused_assets", arguments: {} })).json();
    const unusedData = JSON.parse(unused.result.content[0].text);
    expect(unusedData.deletedIds).toEqual([svgData.imageId]);
    expect(unusedData.keptIds).toEqual(["img_1"]);
  });
});
