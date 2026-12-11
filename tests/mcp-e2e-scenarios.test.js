// End-to-end MCP-to-Penpot integration tests covering ALL 17 required scenarios from Section 15
// plus Phase 3 primitives, high-level operations, design system/tokens, observability, audit logs,
// and MCP tool JSON Schema validation.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createMcpOAuth, initMcpSchema } from "../src/mcp/oauth.js";
import { createMcpBridge } from "../src/mcp/bridge.js";
import { createMcpOperationStore } from "../src/mcp/operations.js";
import { createDesignSystemStore } from "../src/mcp/design-system.js";
import { createMcpAuditLog, createMcpMetrics } from "../src/mcp/observability.js";
import { createMcpTools } from "../src/mcp/tools.js";
import { createMcpProtocol } from "../src/mcp/protocol.js";
import { MCP_ERROR_CODES } from "../src/mcp/errors.js";
import { handleMessage } from "../src/penpot-plugin/shapes.js";

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** Full-featured in-memory Penpot 2.19 runtime fake supporting shapes, vectors, groups, components, library tokens, and exports. */
function makePenpotRuntime(fileId = "pf-1") {
  const ROOT = { id: "00000000-0000-0000-0000-000000000000", appendChild() {} };
  const shapes = new Map();
  const components = [];
  const colors = [];
  const typographies = [];
  let seq = 0;

  function makeShape(type, init = {}) {
    const id = init.id || `sh_${++seq}`;
    const pluginData = new Map();
    const s = {
      id,
      type,
      name: init.name ?? type,
      x: init.x ?? 0,
      y: init.y ?? 0,
      width: init.width ?? 100,
      height: init.height ?? 100,
      fills: init.fills || [],
      strokes: init.strokes || [],
      shadows: init.shadows || [],
      opacity: init.opacity ?? 1,
      hidden: false,
      blocked: false,
      parent: ROOT,
      children: [],
      interactions: [],
      componentId: init.componentId,
      resize(w, h) { this.width = w; this.height = h; },
      appendChild(child) {
        if (child.parent && Array.isArray(child.parent.children)) {
          child.parent.children = child.parent.children.filter((c) => c.id !== child.id);
        }
        child.parent = this;
        this.children.push(child);
      },
      bringToFront() {},
      sendToBack() {},
      bringForward() {},
      sendBackward() {},
      addFlexLayout() {
        this.flex = { dir: "row", rowGap: 0, columnGap: 0, topPadding: 0, rightPadding: 0, bottomPadding: 0, leftPadding: 0, alignItems: "start", justifyContent: "start" };
        return this.flex;
      },
      addGridLayout() {
        this.grid = { rowGap: 0, columnGap: 0, rows: [], columns: [], addRow(t, v) { this.rows.push({ t, v }); }, addColumn(t, v) { this.columns.push({ t, v }); } };
        return this.grid;
      },
      addInteraction(trigger, action) { this.interactions.push({ trigger, action }); },
      setPluginData(k, v) { pluginData.set(k, String(v)); },
      getPluginData(k) { return pluginData.get(k) || ""; },
      clone() {
        const c = makeShape(this.type, {
          name: this.name, x: this.x, y: this.y, width: this.width, height: this.height,
          fills: structuredClone(this.fills), strokes: structuredClone(this.strokes), componentId: this.componentId,
        });
        if (this.characters !== undefined) c.characters = this.characters;
        if (this.parent && this.parent !== ROOT) this.parent.appendChild(c);
        return c;
      },
      findShapes() {
        const out = [];
        const walk = (node) => {
          for (const ch of node.children || []) { out.push(ch); walk(ch); }
        };
        walk(this);
        return out;
      },
      remove() {
        for (const ch of [...this.children]) ch.remove();
        if (this.parent && Array.isArray(this.parent.children)) {
          this.parent.children = this.parent.children.filter((c) => c.id !== this.id);
        }
        shapes.delete(this.id);
      },
      async export() { return TINY_PNG; },
    };
    if (type === "text") {
      s.characters = init.characters || "";
      s.fontSize = "14";
      s.fontWeight = "400";
      s.align = "left";
      s.growType = "fixed";
    }
    shapes.set(id, s);
    return s;
  }

  const page1 = {
    id: "pg-1",
    name: "Page 1",
    findShapes: () => [...shapes.values()],
    getShapeById: (id) => shapes.get(id) || null,
    setPluginData() {},
    getPluginData() { return "[]"; },
  };
  const page2 = {
    id: "pg-2",
    name: "Design System",
    findShapes: () => [...shapes.values()],
    getShapeById: (id) => shapes.get(id) || null,
    setPluginData() {},
    getPluginData() { return "[]"; },
  };

  let mediaSeq = 0;
  let compSeq = 0;
  const penpot = {
    root: ROOT,
    currentFile: { id: fileId, pages: [page1, page2] },
    currentPage: page1,
    selection: [],
    openPage(page) { this.currentPage = page; },
    history: { undoBlockBegin: () => Symbol("undo"), undoBlockFinish() {} },
    getShapeById: (id) => shapes.get(id) || null,
    createBoard: () => makeShape("board"),
    createRectangle: () => makeShape("rectangle"),
    createEllipse: () => makeShape("ellipse"),
    createPath: () => makeShape("path"),
    createShapeFromSvg: (svg) => { const s = makeShape("svg-raw"); s.svg = svg; return s; },
    createText: (chars) => makeShape("text", { characters: chars }),
    group(list) {
      const g = makeShape("group", { name: "Group" });
      for (const s of list) g.appendChild(s);
      return g;
    },
    ungroup(g) {
      const parent = g.parent || ROOT;
      for (const ch of [...g.children]) {
        ch.parent = parent;
        if (Array.isArray(parent.children)) parent.children.push(ch);
      }
      g.children = [];
      shapes.delete(g.id);
    },
    async uploadMediaData(name, _bytes, mimeType) {
      mediaSeq += 1;
      return { id: `media_${mediaSeq}`, name, width: 64, height: 64, mtype: mimeType };
    },
    library: {
      local: {
        id: "lib-local",
        name: "Local Library",
        components,
        colors,
        typographies,
        createColor() {
          const c = { id: `col_${colors.length + 1}`, name: "", color: "#000000", opacity: 1 };
          colors.push(c);
          return c;
        },
        createTypography() {
          const t = { id: `typ_${typographies.length + 1}`, name: "", fontFamily: "Inter", fontSize: "14" };
          typographies.push(t);
          return t;
        },
        createComponent(list) {
          compSeq += 1;
          const compId = `comp_${compSeq}`;
          const main = list.length === 1 ? list[0] : penpot.group(list);
          main.componentId = compId;
          main.isComponentRoot = () => true;
          const comp = {
            id: compId,
            name: main.name || `Component ${compSeq}`,
            path: "",
            mainInstance: () => main,
            instance() {
              const inst = main.clone();
              inst.componentId = compId;
              inst.isComponentInstance = () => true;
              // Propagate child clones so overrides work on real nested children
              for (const ch of main.children || []) {
                const chClone = ch.clone();
                inst.appendChild(chClone);
              }
              return inst;
            },
          };
          components.push(comp);
          return comp;
        },
      },
      connected: [],
    },
  };

  return { penpot, shapes, components, colors, typographies };
}

function createHarness() {
  const db = new Database(":memory:");
  initMcpSchema(db);
  const operations = createMcpOperationStore({ db });
  const designSystem = createDesignSystemStore({ db });
  const metrics = createMcpMetrics();
  const auditLog = createMcpAuditLog({ db });
  const alice = { id: "u1", name: "Alice", emails: ["alice@example.com"] };
  const oauth = createMcpOAuth({ db, publicOrigin: "https://hub.example", getUserById: (id) => (id === "u1" ? alice : null) });
  const pat = oauth.createPersonalToken("u1", "E2E");
  const bridge = createMcpBridge({ publicOrigin: "https://hub.example" });

  const slides = new Map([
    ["design-a", { id: "design-a", title: "Mobile App", categoryId: "c1", categoryName: "Mobile", currentVersion: 1, penpotFileId: "pf-a" }],
    ["design-b", { id: "design-b", title: "Web Dashboard", categoryId: "c1", categoryName: "Mobile", currentVersion: 1, penpotFileId: "pf-b" }],
  ]);
  const versions = new Map([
    ["design-a", [{ version: 1, description: "Created", fileSize: 500, sha256: "v1", penpotRevn: 0, isCheckpoint: false, createdAt: "2026-12-09T00:00:00Z" }]],
    ["design-b", [{ version: 1, description: "Created", fileSize: 500, sha256: "v1", penpotRevn: 0, isCheckpoint: false, createdAt: "2026-12-09T00:00:00Z" }]],
  ]);
  const images = new Map();
  const runtimes = new Map([
    ["design-a", { runtime: makePenpotRuntime("pf-a"), state: { cancelledOps: new Set() } }],
    ["design-b", { runtime: makePenpotRuntime("pf-b"), state: { cancelledOps: new Set() } }],
  ]);

  const tools = createMcpTools({
    bridge,
    operations,
    designSystem,
    metrics,
    auditLog,
    publicOrigin: "https://hub.example",
    listCategories: () => [{ id: "c1", name: "Mobile" }],
    listDesignSlides: () => [...slides.values()],
    getDesignSlide: (id) => slides.get(id) || null,
    listDesignVersions: (id) => versions.get(id) || [],
    createDesign: async ({ title, categoryId }) => {
      const id = `d-${slides.size + 1}`;
      const row = { id, title, categoryId, categoryName: "Mobile", currentVersion: 1, penpotFileId: `pf-${id}` };
      slides.set(id, row);
      versions.set(id, [{ version: 1, description: "Created", fileSize: 400, sha256: "h1", penpotRevn: 0, isCheckpoint: false, createdAt: new Date().toISOString() }]);
      runtimes.set(id, { runtime: makePenpotRuntime(row.penpotFileId), state: { cancelledOps: new Set() } });
      return row;
    },
    saveDesignVersion: async ({ slideId, description, operationId, isCheckpoint }) => {
      const list = versions.get(slideId) || [];
      const next = list.length + 1;
      list.push({ version: next, description, fileSize: 500 + next * 100, sha256: `h${next}`, penpotRevn: next, operationId: operationId || null, isCheckpoint: Boolean(isCheckpoint), createdAt: new Date().toISOString() });
      versions.set(slideId, list);
      return { version: next };
    },
    restoreDesignVersion: async ({ slideId, version, description }) => {
      const list = versions.get(slideId) || [];
      if (!list.find((v) => v.version === version)) return { error: `Version ${version} not found` };
      const next = list.length + 1;
      list.push({ version: next, description, fileSize: 500, sha256: `restored-v${version}`, penpotRevn: next, isCheckpoint: false, createdAt: new Date().toISOString() });
      return { version: next, penpotFileId: `pf-restored-${next}` };
    },
    hasOpenPreview: () => false,
    listSlideImages: (slideId) => [...images.values()].filter((i) => i.slideId === slideId),
    readSlideImageBase64: (slideId, imageId) => {
      const img = images.get(imageId);
      return img && img.slideId === slideId ? img : null;
    },
    storeSlideImage: (slideId, _uid, bytes, info, name, meta = {}) => {
      const dup = meta.sha256 ? [...images.values()].find((i) => i.slideId === slideId && i.sha256 === meta.sha256) : null;
      if (dup) return { ...dup, deduplicated: true };
      const id = `img_${images.size + 1}`;
      const rec = {
        id, slideId, name, mime: info.mime, width: info.width, height: info.height,
        sha256: meta.sha256, sourceUrl: meta.sourceUrl, data: Buffer.from(bytes).toString("base64"),
        ...(info.mime === "image/svg+xml" ? { svg: new TextDecoder().decode(bytes) } : {}),
      };
      images.set(id, rec);
      return { ...rec, deduplicated: false };
    },
    fetchImpl: async (url) => {
      if (url.endsWith(".png")) return { url, status: 200, contentType: "image/png", bytes: TINY_PNG };
      if (url.endsWith(".svg")) return { url, status: 200, contentType: "image/svg+xml", bytes: new TextEncoder().encode('<svg viewBox="0 0 24 24"><path d="M2 2h20v20H2z"/></svg>') };
      throw new Error("Blocked URL");
    },
  });

  const protocol = createMcpProtocol({ oauth, tools, metrics });

  /** Connects a live design tab wired directly to the real `shapes.js` plugin engine. */
  function attachTab(slideId, tabId, { delayPerYieldMs = 0 } = {}) {
    const { runtime, state } = runtimes.get(slideId);
    const fileId = slides.get(slideId).penpotFileId;
    const instanceId = `inst_${tabId}_${Math.random().toString(36).slice(2, 6)}`;
    const ws = {
      data: { kind: "mcp-bridge", role: "design", userId: "u1", tabId, slideId, penpotFileId: fileId, title: slides.get(slideId).title },
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.type === "cancel-op") {
          state.cancelledOps.add(msg.operationId);
          return;
        }
        if (msg.type === "reconnect") {
          queueMicrotask(() => {
            bridge.websocket.message(ws, JSON.stringify({ type: "handshake", instanceId: `${instanceId}_re`, fileId, pageId: runtime.penpot.currentPage.id, pluginVersion: "2.0.0" }));
          });
          return;
        }
        if (msg.type === "request") {
          const pluginMsg = { ...msg.payload, type: msg.action, fileId, to: instanceId, requestId: msg.requestId, operationId: msg.operationId };
          Promise.resolve(handleMessage(runtime.penpot, pluginMsg, state, fileId, instanceId, {
            onProgress: (p) => {
              bridge.websocket.message(ws, JSON.stringify({ type: "progress", ...p, requestId: msg.requestId }));
            },
            yieldFn: () => (delayPerYieldMs > 0 ? Bun.sleep(delayPerYieldMs) : Promise.resolve()),
          })).then((reply) => {
            if (!reply) return;
            bridge.websocket.message(ws, JSON.stringify({ type: "response", requestId: msg.requestId, ok: reply.ok, data: reply.data, error: reply.error }));
          });
        }
      },
      close() {},
    };
    bridge.websocket.open(ws);
    bridge.websocket.message(ws, JSON.stringify({ type: "handshake", instanceId, fileId, pageId: runtime.penpot.currentPage.id, pluginVersion: "2.0.0" }));
    return { ws, runtime, state };
  }

  function attachHubTab(tabId = "hub-1", onNavigate) {
    const ws = {
      data: { kind: "mcp-bridge", role: "hub", userId: "u1", tabId, slideId: null, title: "HTML Hub" },
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.type === "navigate" && typeof onNavigate === "function") onNavigate(msg);
      },
      close() {},
    };
    bridge.websocket.open(ws);
    return ws;
  }

  async function callTool(name, args = {}) {
    const res = await protocol.handleRequest(new Request("https://hub.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${pat.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }));
    const body = await res.json();
    const result = body.result;
    const textBlock = result.content.find((c) => c.type === "text");
    return {
      isError: Boolean(result.isError),
      content: result.content,
      data: textBlock ? JSON.parse(textBlock.text) : null,
    };
  }

  return { bridge, tools, protocol, metrics, auditLog, runtimes, attachTab, attachHubTab, callTool };
}

describe("Section 15 — All 17 E2E MCP-to-Penpot Scenarios + Phase 3 & 4", () => {
  test("Scenarios 1–5: open & auto-connect, multi-tab non-focused read, browser refresh & WS disconnect recovery", async () => {
    const h = createHarness();

    // Scenario 1: Open & auto-connect a design via hub tab
    h.attachHubTab("hub-1", (nav) => {
      queueMicrotask(() => h.attachTab(nav.slideId, `tab-${nav.slideId}`));
    });
    const opened = await h.callTool("open_design", { slideId: "design-a" });
    expect(opened.isError).toBe(false);
    expect(opened.data.status).toBe("opened");
    expect(opened.data.pluginConnected).toBe(true);

    // Scenario 2: Connect second design tab simultaneously
    const tabB = h.attachTab("design-b", "tab-b");
    const tabs = await h.callTool("list_active_tabs");
    expect(tabs.data.tabs).toHaveLength(2);

    // Scenario 3: Focus design-b, then read context from NON-focused connected tab design-a
    await h.callTool("focus_design", { slideId: "design-b" });
    expect((await h.callTool("get_active_design")).data.active.slideId).toBe("design-b");
    const nonFocusedCtx = await h.callTool("get_design_context", { slideId: "design-a" });
    expect(nonFocusedCtx.isError).toBe(false);
    expect(nonFocusedCtx.data.slideId).toBe("design-a");

    // Scenario 4 & 5: Recover after WebSocket disconnect and browser refresh (new tabId/handshake)
    h.bridge.websocket.close(tabB.ws);
    expect((await h.callTool("get_connection_status", { slideId: "design-b" })).data.state).toBe("DISCONNECTED");
    h.attachTab("design-b", "tab-b-refreshed");
    const health = await h.callTool("health_check", { slideId: "design-b" });
    expect(health.data.healthy).toBe(true);
    expect(health.data.pluginResponsive).toBe(true);
  });

  test("Scenarios 6–9: 10 boards + 310 shapes, >waitMs async tracking, idempotent retry (0 duplicates), partial resume", async () => {
    const h = createHarness();
    h.attachTab("design-a", "tab-a", { delayPerYieldMs: 4 });

    // Scenario 6 + 7: 10 mobile boards with 30 children each = 310 shapes; short waitMs triggers RUNNING tracking
    const add = [];
    for (let b = 0; b < 10; b += 1) {
      add.push({ type: "board", id: `screen_${b}`, name: `Mobile ${b + 1}`, x: b * 440, y: 0, width: 390, height: 844, fill: "#ffffff" });
      for (let i = 0; i < 30; i += 1) {
        add.push({ type: "rect", id: `item_${b}_${i}`, name: `Row ${i}`, parentId: `screen_${b}`, x: b * 440 + 16, y: 20 + i * 24, width: 358, height: 18, fill: "#f1f5f9" });
      }
    }

    const first = await h.callTool("apply_design_changes", {
      slideId: "design-a",
      idempotencyKey: "build-10-screens",
      batchSize: 25,
      waitMs: 10,
      add,
    });
    expect(first.isError).toBe(false);
    expect(["QUEUED", "RUNNING"]).toContain(first.data.status);
    const opId = first.data.operationId;

    // Wait until tracked operation completes
    let status;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await Bun.sleep(15);
      status = (await h.callTool("get_operation_status", { operationId: opId })).data;
      if (status.status === "SUCCEEDED") break;
    }
    expect(status.status).toBe("SUCCEEDED");
    expect(Object.keys(status.result.addedIds)).toHaveLength(310);
    expect(h.runtimes.get("design-a").runtime.shapes.size).toBe(310);

    // Scenario 8: Retry identical operation with same idempotencyKey -> ZERO duplicate layers!
    const retry = await h.callTool("apply_design_changes", {
      slideId: "design-a",
      idempotencyKey: "build-10-screens",
      add,
    });
    expect(retry.isError).toBe(false);
    expect(retry.data.idempotentReplay).toBe(true);
    expect(h.runtimes.get("design-a").runtime.shapes.size).toBe(310);

    // Scenario 9: Resume from a previous operation's tempIdMap without duplicating already-created boards
    const resumed = await h.callTool("apply_design_changes", {
      slideId: "design-a",
      resumeOperationId: opId,
      add: [
        { type: "board", id: "screen_0", name: "Mobile 1", x: 0, y: 0, width: 390, height: 844, fill: "#ffffff" },
        { type: "text", id: "resumed_label", name: "Resumed", parentId: "screen_0", x: 20, y: 800, width: 200, height: 24, text: "Added on resume", fontSize: 14, textColor: "#111111" },
      ],
    });
    expect(resumed.isError).toBe(false);
    expect(h.runtimes.get("design-a").runtime.shapes.size).toBe(311); // Only 1 new text shape added!
  });

  test("Scenarios 10–13: Import PNG & SVG, verify image metadata (BUG-08), export 10 boards & 15 repeated screenshots without disconnect", async () => {
    const h = createHarness();
    h.attachTab("design-a", "tab-a");

    // Scenario 10: Import PNG and SVG assets
    const pngRes = await h.callTool("import_image_from_url", { slideId: "design-a", url: "https://cdn.example/vcb.png", name: "VCB logo" });
    const svgRes = await h.callTool("import_image_from_url", { slideId: "design-a", url: "https://cdn.example/icon.svg", name: "Bank Icon" });
    expect(pngRes.isError).toBe(false);
    expect(svgRes.isError).toBe(false);
    expect(svgRes.data.mime).toBe("image/svg+xml");

    // Place 10 boards + VCB logo + SVG icon
    const boards = Array.from({ length: 10 }, (_, i) => ({
      type: "board", id: `b_${i}`, name: `Screen ${i + 1}`, x: i * 440, y: 0, width: 390, height: 844, fill: "#ffffff",
    }));
    const placed = await h.callTool("apply_design_changes", {
      slideId: "design-a",
      add: [
        ...boards,
        { type: "image", id: "vcb_layer", name: "VCB logo", imageId: pngRes.data.imageId, parentId: "b_0", x: 20, y: 20, width: 120, height: 40 },
        { type: "image", id: "svg_layer", name: "Bank Icon", imageId: svgRes.data.imageId, parentId: "b_0", x: 160, y: 20, width: 24, height: 24 },
      ],
    });
    expect(placed.isError).toBe(false);

    // Scenario 11: Verify image metadata after placement (BUG-08)
    const ctx = await h.callTool("get_board_context", { slideId: "design-a", boardId: placed.data.addedIds.b_0 });
    const logoShape = ctx.data.shapes.find((s) => s.name === "VCB logo");
    expect(logoShape.hasImageFill).toBe(true);
    expect(logoShape.fills[0]).toMatchObject({
      type: "image",
      imageId: pngRes.data.imageId,
      sourceUrl: "https://cdn.example/vcb.png",
    });

    // Scenario 12: Export actual screenshots from all 10 boards
    const batchExport = await h.callTool("export_multiple_boards", { slideId: "design-a", executionMode: "sync" });
    expect(batchExport.isError).toBe(false);
    const imagesOut = batchExport.content.filter((c) => c.type === "image");
    expect(imagesOut).toHaveLength(10);
    expect(imagesOut[0].mimeType).toBe("image/png");

    // Scenario 13: 15 consecutive screenshot exports without disconnecting
    for (let i = 0; i < 15; i += 1) {
      const shot = await h.callTool("export_board", { slideId: "design-a", boardId: placed.data.addedIds[`b_${i % 10}`] });
      expect(shot.isError).toBe(false);
      expect(shot.content[0].type).toBe("image");
    }
    expect((await h.callTool("get_connection_status", { slideId: "design-a" })).data.state).toBe("CONNECTED");
  });

  test("Scenarios 14–17: Shared component across 10 screens, layout validation, checkpoint & restore, concurrent edit conflict, Phase 3 primitives & Phase 4 metrics/audit", async () => {
    const h = createHarness();
    const { runtime } = h.attachTab("design-a", "tab-a");

    // Design tokens (create, update, sync to Penpot native library)
    const tokCreate = await h.callTool("create_design_tokens", {
      slideId: "design-a",
      theme: "light",
      tokens: [
        { category: "color", name: "brand.primary", value: "#006633" },
        { category: "typography", name: "heading.h1", value: { fontFamily: "Inter", fontSize: 24, fontWeight: "700" } },
        { category: "spacing", name: "space.md", value: 16 },
        { category: "borderRadius", name: "radius.md", value: 12 },
        { category: "shadow", name: "elevation.sm", value: { offsetY: 2, blur: 8, color: "#000000", opacity: 0.1 } },
      ],
    });
    expect(tokCreate.isError).toBe(false);
    expect(tokCreate.data.created).toHaveLength(5);
    expect(runtime.colors).toHaveLength(1);
    expect(runtime.typographies).toHaveLength(1);

    // Phase 3 extended primitives & high-level tools: frame, path/arrow/polygon, group, align, distribute, resize_to_fit, interaction
    const frame = await h.callTool("create_frame", {
      slideId: "design-a", name: "Screen 1", x: 0, y: 0, width: 390, height: 844, fill: "#ffffff",
      shadows: [{ style: "drop-shadow", color: "#000000", opacity: 0.12, offsetY: 4, blur: 12 }],
    });
    expect(frame.isError).toBe(false);
    const frameId = frame.data.shape.id;

    const prims = await h.callTool("apply_design_changes", {
      slideId: "design-a",
      add: [
        { type: "board", id: "btn_base", name: "Primary Button", parentId: frameId, x: 20, y: 40, width: 200, height: 48, fill: "#006633", radius: 10 },
        { type: "text", id: "btn_text", name: "Label", parentId: "btn_base", x: 40, y: 54, width: 160, height: 20, text: "Transfer", fontSize: 16, fontWeight: "600", textColor: "#ffffff" },
        { type: "arrow", id: "arr_1", name: "Next Arrow", parentId: frameId, x: 20, y: 120, width: 80, height: 2, x2: 100, y2: 120 },
        { type: "polygon", id: "hex_1", name: "Badge", parentId: frameId, x: 140, y: 110, width: 32, height: 32, sides: 6, fill: "#10b981" },
        // Intentional layout errors for Scenario 15
        { type: "text", id: "bad_txt", name: "OverflowText", parentId: frameId, x: 20, y: 200, width: 50, height: 18, text: "This label overflows its narrow container", fontSize: 16, textColor: "#111111" },
        { type: "rect", id: "ov_1", name: "Card A", parentId: frameId, x: 20, y: 260, width: 150, height: 80, fill: "#e2e8f0" },
        { type: "rect", id: "ov_2", name: "Card B", parentId: frameId, x: 100, y: 280, width: 150, height: 80, fill: "#cbd5e1" },
      ],
    });
    expect(prims.isError).toBe(false);

    // Scenario 14: Create shared button component & instantiate across 10 screens
    const compRes = await h.callTool("create_component", {
      slideId: "design-a",
      shapeIds: [prims.data.addedIds.btn_base],
      name: "Primary Button",
      path: "Buttons",
    });
    expect(compRes.isError).toBe(false);
    const compId = compRes.data.component.id;

    for (let s = 0; s < 10; s += 1) {
      const inst = await h.callTool("instantiate_component", {
        slideId: "design-a",
        componentId: compId,
        x: s * 220,
        y: 900,
        overrides: { Label: `Action ${s + 1}` },
      });
      expect(inst.isError).toBe(false);
    }
    const compList = await h.callTool("list_components", { slideId: "design-a" });
    expect(compList.data.components[0].instanceCountOnPage).toBeGreaterThanOrEqual(10);

    // Publish library
    const pub = await h.callTool("publish_library", { slideId: "design-a", name: "Mobile UI Kit" });
    expect(pub.isError).toBe(false);
    expect(pub.data.componentCount).toBe(1);
    expect(pub.data.tokenCount).toBe(5);

    // Scenario 15: Detect text overflow and unintended overlap
    const val = await h.callTool("validate_layout", { slideId: "design-a", boardId: frameId });
    expect(val.data.issues.some((i) => i.type === "TEXT_OVERFLOW")).toBe(true);
    expect(val.data.issues.some((i) => i.type === "UNINTENTIONAL_OVERLAP")).toBe(true);

    // Scenario 16: Save checkpoint and restore (verifying destructive confirm guard)
    const cp = await h.callTool("create_checkpoint", { slideId: "design-a", description: "Before redesign" });
    expect(cp.isError).toBe(false);
    expect(cp.data.checkpoint).toBe(true);

    const deniedRestore = await h.callTool("restore_design_version", { slideId: "design-a", version: cp.data.version, confirm: false });
    expect(deniedRestore.isError).toBe(true);
    expect(deniedRestore.data.error.code).toBe(MCP_ERROR_CODES.INVALID_PAYLOAD);

    const restored = await h.callTool("restore_design_version", { slideId: "design-a", version: cp.data.version, confirm: true });
    expect(restored.isError).toBe(false);
    expect(restored.data.restoredFromVersion).toBe(cp.data.version);

    // Scenario 17: Handle concurrent user and AI modifications without overwriting user edits
    const beforeCtx = await h.callTool("get_design_context", { slideId: "design-a" });
    const observedRev = beforeCtx.data.revision;
    // Simulate human user directly editing the canvas outside MCP!
    const userRect = runtime.penpot.createRectangle();
    userRect.name = "User Manual Edit";
    userRect.x = 500;
    userRect.y = 500;

    const conflicting = await h.callTool("apply_design_changes", {
      slideId: "design-a",
      expectedRevision: observedRev,
      add: [{ type: "rect", id: "ai_overwrite", name: "AI Edit", x: 500, y: 500, width: 100, height: 100 }],
    });
    expect(conflicting.isError).toBe(true);
    expect(conflicting.data.error.code).toBe(MCP_ERROR_CODES.REVISION_CONFLICT);
    expect(conflicting.data.error.recommendedAction).toBe("get_context_diff");

    // Phase 4: Metrics & audit logs reflect all recorded operations and destructive actions
    const metricsRes = await h.callTool("get_mcp_metrics");
    expect(metricsRes.isError).toBe(false);
    expect(metricsRes.data.metrics.requestsTotal).toBeGreaterThan(15);
    expect(metricsRes.data.auditLogs.some((a) => a.tool === "restore_design_version" && a.outcome === "ok")).toBe(true);
  });

  test("All 67 MCP tool definitions have valid JSON Schema and annotations", async () => {
    const h = createHarness();
    const defs = h.tools.listDefinitions();
    expect(defs.length).toBe(67);
    const names = new Set();
    for (const def of defs) {
      expect(typeof def.name).toBe("string");
      expect(names.has(def.name)).toBe(false);
      names.add(def.name);
      expect(typeof def.description).toBe("string");
      expect(def.description.length).toBeGreaterThan(10);
      expect(def.inputSchema.type).toBe("object");
      expect(def.annotations).toBeTruthy();
    }
  });
});
