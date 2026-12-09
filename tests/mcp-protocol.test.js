import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createMcpOAuth, initMcpSchema } from "../src/mcp/oauth.js";
import { createMcpBridge } from "../src/mcp/bridge.js";
import { createMcpTools } from "../src/mcp/tools.js";
import { createMcpProtocol } from "../src/mcp/protocol.js";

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
  const images = new Map();
  let versionCounter = 2;

  const tools = createMcpTools({
    bridge,
    publicOrigin: "https://hub.example.com",
    listCategories: () => [{ id: "cat-1", name: "Mobile" }],
    listDesignSlides: ({ categoryId, query, limit }) => slides
      .filter((s) => (!categoryId || s.categoryId === categoryId) && (!query || s.title.toLowerCase().includes(query.toLowerCase())))
      .slice(0, limit),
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
      return img && img.slideId === slideId ? { name: img.name, mime: img.mime, data: img.base64 } : null;
    },
    storeSlideImage: (slideId, _userId, bytes, info, name) => {
      const id = `img_${images.size + 1}`;
      const record = { id, slideId, name, mime: info.mime, width: info.width, height: info.height, base64: Buffer.from(bytes).toString("base64") };
      images.set(id, record);
      return record;
    },
    fetchImpl,
  });

  const protocol = createMcpProtocol({ oauth, tools });

  // Attach a fake tab for Alice that auto-responds to plugin actions
  const tabHandlers = new Map();
  const ws = {
    data: { kind: "mcp-bridge", userId: "u1", tabId: "t1", slideId: "login-ui", penpotFileId: "pf-1", title: "Login UI" },
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === "request") {
        const handler = tabHandlers.get(msg.action);
        queueMicrotask(() => {
          if (!handler) {
            bridge.websocket.message(ws, JSON.stringify({ type: "response", requestId: msg.requestId, ok: false, error: `No handler for ${msg.action}` }));
          } else {
            try {
              const data = handler(msg.payload);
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
  bridge.websocket.message(ws, JSON.stringify({ type: "status", pluginConnected: true }));

  const rpc = (method, params, token = pat.token) => protocol.handleRequest(new Request("https://hub.example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));

  return { protocol, rpc, tabHandlers, pat, bridge };
}

describe("MCP Streamable HTTP protocol & tools", () => {
  test("rejects unauthenticated requests with 401 and WWW-Authenticate resource_metadata", async () => {
    const { rpc } = setup();
    const res = await rpc("tools/list", {}, null);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("https://hub.example.com/.well-known/oauth-protected-resource");
  });

  test("initialize and tools/list expose all 11 tools", async () => {
    const { rpc } = setup();
    const initRes = await rpc("initialize", { protocolVersion: "2025-06-18" });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("mcp-session-id")).toMatch(/^mcps_/);
    const initBody = await initRes.json();
    expect(initBody.result.protocolVersion).toBe("2025-06-18");

    const listRes = await rpc("tools/list", {});
    const listBody = await listRes.json();
    const names = listBody.result.tools.map((t) => t.name);
    expect(names).toEqual([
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
  });

  test("Hub tools: list_designs, create_design, open_design, list_active_tabs, save_design_version", async () => {
    const { rpc } = setup();
    const listed = await (await rpc("tools/call", { name: "list_designs", arguments: {} })).json();
    const listData = JSON.parse(listed.result.content[0].text);
    expect(listData.categories).toEqual([{ id: "cat-1", name: "Mobile" }]);
    expect(listData.designs).toHaveLength(1);

    const created = await (await rpc("tools/call", { name: "create_design", arguments: { title: "Checkout", categoryId: "cat-1" } })).json();
    const createdData = JSON.parse(created.result.content[0].text);
    expect(createdData.slideId).toBe("new-design");
    expect(createdData.url).toBe("https://hub.example.com/design/new-design");

    const openedAlready = await (await rpc("tools/call", { name: "open_design", arguments: { slideId: "login-ui" } })).json();
    expect(JSON.parse(openedAlready.result.content[0].text).status).toBe("already_open");

    const tabs = await (await rpc("tools/call", { name: "list_active_tabs", arguments: {} })).json();
    expect(JSON.parse(tabs.result.content[0].text).tabs[0].isDefault).toBe(true);

    const saved = await (await rpc("tools/call", { name: "save_design_version", arguments: { description: "Added hero" } })).json();
    expect(JSON.parse(saved.result.content[0].text).version).toBe(3);
  });

  test("Canvas tools: get_design_context, export_design_screenshot, apply_design_changes, switch_page", async () => {
    const { rpc, tabHandlers } = setup();
    tabHandlers.set("mcp-context", () => ({
      activePage: { id: "pg1", name: "Page 1" },
      pages: [{ id: "pg1", name: "Page 1" }, { id: "pg2", name: "Page 2" }],
      selectionIds: [],
      totalShapes: 0,
      truncated: false,
      shapes: [],
    }));
    tabHandlers.set("mcp-export-png", () => ({
      shapeId: "b1",
      name: "Screen",
      width: 390,
      height: 844,
      base64: Buffer.from(TINY_PNG).toString("base64"),
    }));
    tabHandlers.set("mcp-apply", (payload) => ({
      created: { "hero-board": "penpot-uuid-1" },
      skipped: [],
      unmoved: [],
      receivedAddCount: payload.changes.add.length,
    }));
    tabHandlers.set("mcp-switch-page", ({ pageId }) => ({ activePage: { id: pageId, name: "Page 2" } }));

    const ctx = await (await rpc("tools/call", { name: "get_design_context", arguments: {} })).json();
    expect(JSON.parse(ctx.result.content[0].text).pages).toHaveLength(2);

    const shot = await (await rpc("tools/call", { name: "export_design_screenshot", arguments: {} })).json();
    expect(shot.result.content[0].type).toBe("image");
    expect(shot.result.content[0].mimeType).toBe("image/png");

    const applied = await (await rpc("tools/call", {
      name: "apply_design_changes",
      arguments: {
        add: [{ type: "board", id: "hero-board", name: "Hero", x: 0, y: 0, width: 390, height: 844, fill: "#ffffff" }],
      },
    })).json();
    const appliedData = JSON.parse(applied.result.content[0].text);
    expect(appliedData.addedIds["hero-board"]).toBe("penpot-uuid-1");

    const switched = await (await rpc("tools/call", { name: "switch_page", arguments: { pageId: "pg2" } })).json();
    expect(JSON.parse(switched.result.content[0].text).activePage.id).toBe("pg2");
  });

  test("blocks apply_design_changes and save_design_version when an AI Chat preview is open", async () => {
    const { rpc, tabHandlers } = setup({ openPreview: true });
    tabHandlers.set("mcp-context", () => ({ shapes: [] }));

    const applyRes = await (await rpc("tools/call", {
      name: "apply_design_changes",
      arguments: { add: [{ type: "rect", id: "r1", x: 0, y: 0, width: 50, height: 50 }] },
    })).json();
    expect(applyRes.result.isError).toBe(true);
    expect(applyRes.result.content[0].text).toContain("preview");

    const saveRes = await (await rpc("tools/call", {
      name: "save_design_version",
      arguments: { description: "Should fail" },
    })).json();
    expect(saveRes.result.isError).toBe(true);
    expect(saveRes.result.content[0].text).toContain("preview");
  });

  test("import_image_from_url validates PNG and rejects SVG or SSRF errors", async () => {
    const { rpc } = setup({
      fetchImpl: async (url) => {
        if (url.includes("logo.png")) return { url, status: 200, contentType: "image/png", bytes: TINY_PNG };
        if (url.includes("vector.svg")) return { url, status: 200, contentType: "image/svg+xml", bytes: new TextEncoder().encode("<svg></svg>") };
        throw new Error("Address blocked (not a public address)");
      },
    });

    const ok = await (await rpc("tools/call", { name: "import_image_from_url", arguments: { url: "https://example.com/logo.png" } })).json();
    expect(ok.result.isError).toBeUndefined();
    const img = JSON.parse(ok.result.content[0].text);
    expect(img.imageId).toBe("img_1");
    expect(img.width).toBe(1);

    const svg = await (await rpc("tools/call", { name: "import_image_from_url", arguments: { url: "https://example.com/vector.svg" } })).json();
    expect(svg.result.isError).toBe(true);
    expect(svg.result.content[0].text).toContain("SVG");

    const ssrf = await (await rpc("tools/call", { name: "import_image_from_url", arguments: { url: "http://169.254.169.254/latest" } })).json();
    expect(ssrf.result.isError).toBe(true);
    expect(ssrf.result.content[0].text).toContain("blocked");
  });
});
