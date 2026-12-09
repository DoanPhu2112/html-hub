#!/usr/bin/env bun
// Real end-to-end Playwright Chromium + Real HTML Hub + Real Penpot 2.19.5 MCP verification script.
// Tests all 17 scenarios from Section 15 + Phase 3 primitives/components/tokens/checkpoints + Phase 4 metrics/audit
// against a REAL self-hosted Penpot 2.19.5 workspace framed inside HTML Hub.
import { existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

const HUB = (process.argv[2] || "http://localhost:4173").replace(/\/+$/, "");
const PLAYWRIGHT_PATH = process.env.PLAYWRIGHT_CORE || "/home/leeduy0403/.bun/install/cache/playwright-core@1.58.2@@@1/index.mjs";
const { chromium } = await import(PLAYWRIGHT_PATH);

function readDevSetting(key) {
  const file = path.join(import.meta.dir, "..", ".localdev", "dev-settings");
  const line = readFileSync(file, "utf8").split("\n").find((l) => l.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1).trim() : "";
}

const PENPOT_URL = readDevSetting("PENPOT_PUBLIC_URI") || "http://localhost:9001";
const PENPOT_EMAIL = process.env.PENPOT_EMAIL || readDevSetting("AUTH_DEV_EMAIL") || "dev@example.com";
const PENPOT_PASSWORD = process.env.PENPOT_PASSWORD || readDevSetting("LOCAL_PENPOT_DEV_PASSWORD");
if (!PENPOT_PASSWORD) throw new Error("Missing LOCAL_PENPOT_DEV_PASSWORD in .localdev/dev-settings");

function makeSamplePng(w = 16, h = 12) {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const b of bytes) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.concat(Array.from({ length: h }, () => Buffer.from([0, ...Array(w).fill([0x00, 0x66, 0x33]).flat()])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const results = [];
function record(id, name, ok, detail = "") {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  [${id}] ${name}${detail ? ` — ${detail}` : ""}`);
}

async function runCase(id, name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    record(id, name, true, `${detail || ""}${detail ? " " : ""}(${Date.now() - started}ms)`);
  } catch (error) {
    record(id, name, false, `${error?.message || error} (${Date.now() - started}ms)`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// Create a Personal Access Token on the local hub (AUTH_DEV_EMAIL active)
const patRes = await fetch(`${HUB}/api/mcp/tokens`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: HUB },
  body: JSON.stringify({ name: "Real E2E QA" }),
});
if (!patRes.ok) throw new Error(`Could not create MCP PAT (${patRes.status}): ${await patRes.text()}`);
const patObj = (await patRes.json()).token;
const TOKEN = patObj.token;

async function mcp(name, args = {}) {
  const res = await fetch(`${HUB}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${name}`);
  const body = await res.json();
  if (body.error) throw new Error(`JSON-RPC error ${body.error.code}: ${body.error.message}`);
  const result = body.result;
  const textBlock = result.content.find((c) => c.type === "text");
  const images = result.content.filter((c) => c.type === "image");
  let data = null;
  if (textBlock) {
    try { data = JSON.parse(textBlock.text); } catch { data = textBlock.text; }
  }
  return { isError: Boolean(result.isError), data, images, content: result.content };
}

async function waitUntil(fn, timeoutMs = 45_000, everyMs = 500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn().catch(() => null);
    if (val) return val;
    await Bun.sleep(everyMs);
  }
  return null;
}

const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  path.join(homedir(), ".cache/ms-playwright/chromium-1243/chrome-linux64/chrome"),
  path.join(homedir(), ".cache/ms-playwright/chromium-1223/chrome-linux64/chrome"),
].filter(Boolean);
const executablePath = CHROMIUM_CANDIDATES.find((p) => existsSync(p));

const profileDir = mkdtempSync(path.join(tmpdir(), "hub-e2e-mcp-real-"));
const context = await chromium.launchPersistentContext(profileDir, {
  headless: true,
  ...(executablePath ? { executablePath } : {}),
  viewport: { width: 1440, height: 900 },
});
const page1 = context.pages()[0] || (await context.newPage());
page1.on("dialog", (d) => d.accept().catch(() => {}));

const createdSlideIds = [];
let slide1 = null;
let slide2 = null;
let boardIds10 = [];
let compId = null;
let checkpointVer = null;

try {
  // 0. Sign in to real Penpot once so the embedded workspace iframe has an authenticated session.
  await page1.goto(`${PENPOT_URL}/?screen=auth-login`, { waitUntil: "domcontentloaded" });
  const emailBox = page1.locator('input[type="email"], input[name="email"]').first();
  await emailBox.waitFor({ state: "visible", timeout: 30_000 });
  await emailBox.fill(PENPOT_EMAIL);
  await page1.locator('input[type="password"]').first().fill(PENPOT_PASSWORD);
  await page1.keyboard.press("Enter");
  // After login Penpot navigates to dashboard, which penpot-gate redirects back to HUB (localhost:4173).
  await waitUntil(async () => !page1.url().includes("screen=auth-login"), 20_000, 300);
  await page1.waitForTimeout(1000);

  // T01: Create 2 real designs in real Penpot via MCP
  await runCase("T01", "list_designs & create_design (real Penpot)", async () => {
    const listed = await mcp("list_designs");
    assert(!listed.isError && listed.data.categories.length > 0, "no categories returned");
    const catId = listed.data.categories[0].id;
    const c1 = await mcp("create_design", { title: `QA MCP Primary ${Date.now()}`, categoryId: catId });
    assert(!c1.isError && c1.data.slideId, `create_design 1 failed: ${JSON.stringify(c1.data)}`);
    slide1 = c1.data.slideId;
    createdSlideIds.push(slide1);

    const c2 = await mcp("create_design", { title: `QA MCP Secondary ${Date.now()}`, categoryId: catId });
    assert(!c2.isError && c2.data.slideId, `create_design 2 failed: ${JSON.stringify(c2.data)}`);
    slide2 = c2.data.slideId;
    createdSlideIds.push(slide2);
    return `slide1=${slide1}, slide2=${slide2}`;
  });

  // T02: Open Hub home -> MCP open_design -> auto-navigation + zero-click plugin handshake
  await runCase("T02", "open_design auto-navigation & zero-click plugin handshake (BUG-01, BUG-02, BUG-09)", async () => {
    await page1.goto(`${HUB}/`, { waitUntil: "domcontentloaded" });
    // Wait until Hub home WS registers
    const hubReady = await waitUntil(async () => {
      const tabs = await mcp("list_active_tabs");
      return tabs.data.hubTabs >= 1;
    }, 15_000, 300);
    assert(hubReady, "Hub home tab did not register on /ws/mcp-bridge");

    const opened = await mcp("open_design", { slideId: slide1, waitForReady: true });
    assert(!opened.isError, `open_design error: ${JSON.stringify(opened.data)}`);

    // First-time profile plugin install may reload Penpot once; wait up to 60s for verified CONNECTED handshake
    const conn = await waitUntil(async () => {
      const s = await mcp("get_connection_status", { slideId: slide1 });
      return s.data?.state === "CONNECTED" && s.data?.pluginConnected ? s.data : null;
    }, 60_000, 1000);
    assert(conn, `Plugin never reached CONNECTED (last: ${JSON.stringify((await mcp("get_connection_status", { slideId: slide1 })).data)})`);
    assert(conn.handshake?.pluginVersion === "2.0.0", `Unexpected pluginVersion: ${JSON.stringify(conn.handshake)}`);
    return `state=${conn.state}, caps=${Object.keys(conn.handshake.capabilities || {}).filter((k) => conn.handshake.capabilities[k]).join(",")}`;
  });

  // T03: End-to-end health_check
  await runCase("T03", "health_check round-trip latency", async () => {
    const h = await mcp("health_check", { slideId: slide1 });
    assert(!h.isError && h.data.healthy && h.data.pluginResponsive, `health_check failed: ${JSON.stringify(h.data)}`);
    return `roundTripMs=${h.data.roundTripMs}, page=${h.data.activePage?.name}`;
  });

  // T04: Multi-tab + read non-focused connected tab
  let page2 = null;
  await runCase("T04", "multi-tab connection & non-focused tab read", async () => {
    page2 = await context.newPage();
    page2.on("dialog", (d) => d.accept().catch(() => {}));
    await page2.goto(`${HUB}/design/${encodeURIComponent(slide2)}`, { waitUntil: "domcontentloaded" });
    const conn2 = await waitUntil(async () => {
      const s = await mcp("get_connection_status", { slideId: slide2 });
      return s.data?.state === "CONNECTED" ? s.data : null;
    }, 45_000, 1000);
    assert(conn2, "Second design tab did not auto-connect");

    await mcp("focus_design", { slideId: slide2 });
    const active = await mcp("get_active_design");
    assert(active.data.active.slideId === slide2, `expected active=${slide2}, got ${active.data.active?.slideId}`);

    // Read context from NON-focused tab slide1
    const ctx1 = await mcp("get_design_context", { slideId: slide1 });
    assert(!ctx1.isError && ctx1.data.slideId === slide1, `non-focused read failed: ${JSON.stringify(ctx1.data)}`);
    return `openTabs=${active.data.openDesignTabs}, nonFocusedRev=${ctx1.data.revision}`;
  });

  // T05: Browser refresh recovery
  await runCase("T05", "recovery after browser refresh (zero manual clicks)", async () => {
    await page1.reload({ waitUntil: "domcontentloaded" });
    const recovered = await waitUntil(async () => {
      const s = await mcp("get_connection_status", { slideId: slide1 });
      return s.data?.state === "CONNECTED" && s.data?.pluginConnected ? s.data : null;
    }, 45_000, 1000);
    assert(recovered, "Plugin did not auto-recover after browser refresh");
    const h = await mcp("health_check", { slideId: slide1 });
    assert(h.data.healthy, "health_check failed after refresh");
    return `recovered in handshake=${recovered.handshake?.instanceId?.slice(0, 10)}`;
  });

  // T06: Empty canvas screenshot guard (BUG-06, BUG-12)
  await runCase("T06", "empty canvas export returns structured INVALID_EXPORT_BOUNDS without disconnecting", async () => {
    const empty = await mcp("export_design_screenshot", { slideId: slide1 });
    assert(empty.isError, "expected error on empty canvas");
    assert(empty.data?.error?.code === "INVALID_EXPORT_BOUNDS", `expected INVALID_EXPORT_BOUNDS, got ${JSON.stringify(empty.data)}`);
    assert(empty.data?.error?.correlationId?.startsWith("cor_"), "missing correlationId");
    const st = await mcp("get_connection_status", { slideId: slide1 });
    assert(st.data.state === "CONNECTED", `plugin disconnected after empty export: ${st.data.state}`);
    return `code=${empty.data.error.code}`;
  });

  // T07: Heavy batch — 10 mobile boards + 300 child shapes = 310 real shapes in Penpot 2.19.5
  const heavyAdd = [];
  for (let b = 0; b < 10; b += 1) {
    heavyAdd.push({ type: "board", id: `mob_${b}`, name: `Mobile Screen ${b + 1}`, x: b * 440, y: 0, width: 390, height: 844, fill: "#ffffff" });
    for (let i = 0; i < 30; i += 1) {
      heavyAdd.push({
        type: i % 5 === 0 ? "text" : "rect",
        id: `sh_${b}_${i}`,
        name: `Layer ${i}`,
        parentId: `mob_${b}`,
        x: b * 440 + 16,
        y: 20 + i * 26,
        width: 358,
        height: 20,
        ...(i % 5 === 0 ? { text: `Screen ${b + 1} Row ${i}`, fontSize: 13, textColor: "#111827" } : { fill: "#eef2ff", radius: 6 }),
      });
    }
  }

  const heavyIdemKey = `qa-10-boards-310-${Date.now()}`;

  await runCase("T07", "create 10 mobile boards + 310 shapes (chunked batch, zero disconnect) (BUG-03, BUG-04, BUG-05)", async () => {
    const res = await mcp("apply_design_changes", {
      slideId: slide1,
      idempotencyKey: heavyIdemKey,
      batchSize: 25,
      executionMode: "auto",
      waitMs: 15_000,
      add: heavyAdd,
    });
    assert(!res.isError, `apply_design_changes failed: ${JSON.stringify(res.data)}`);
    let finalData = res.data;
    if (finalData.status === "QUEUED" || finalData.status === "RUNNING") {
      const opId = finalData.operationId;
      const done = await waitUntil(async () => {
        const s = await mcp("get_operation_status", { operationId: opId });
        return ["SUCCEEDED", "PARTIALLY_SUCCEEDED", "FAILED", "CANCELLED"].includes(s.data?.status) ? s.data : null;
      }, 90_000, 1000);
      assert(done && done.status === "SUCCEEDED", `operation did not succeed: ${JSON.stringify(done)}`);
      finalData = done.result;
    }
    assert(Object.keys(finalData.addedIds || {}).length === 310, `expected 310 addedIds, got ${Object.keys(finalData.addedIds || {}).length}`);
    boardIds10 = Array.from({ length: 10 }, (_, i) => finalData.addedIds[`mob_${i}`]);

    const summary = await mcp("get_design_summary", { slideId: slide1 });
    assert(summary.data.totalShapes === 310, `expected 310 shapes on canvas, got ${summary.data.totalShapes}`);
    assert(summary.data.boards.length === 10, `expected 10 boards, got ${summary.data.boards.length}`);
    const health = await mcp("health_check", { slideId: slide1 });
    assert(health.data.healthy, "plugin unhealthy after 310-shape batch");
    return `shapes=${summary.data.totalShapes}, boards=${summary.data.boards.length}, status=${finalData.status}`;
  });

  // T08: Idempotency replay (0 duplicates) & conflict rejection
  await runCase("T08", "idempotencyKey replay creates 0 duplicates & rejects conflicting payload (BUG-10)", async () => {
    const replay = await mcp("apply_design_changes", {
      slideId: slide1,
      idempotencyKey: heavyIdemKey,
      add: heavyAdd,
    });
    assert(!replay.isError && replay.data.idempotentReplay === true, `expected idempotentReplay: ${JSON.stringify(replay.data)}`);
    const summary = await mcp("get_design_summary", { slideId: slide1 });
    assert(summary.data.totalShapes === 310, `duplicate shapes created! total=${summary.data.totalShapes}`);

    const conflict = await mcp("apply_design_changes", {
      slideId: slide1,
      idempotencyKey: heavyIdemKey,
      add: [{ type: "rect", id: "diff_1", x: 0, y: 0, width: 10, height: 10 }],
    });
    assert(conflict.isError && conflict.data?.error?.code === "INVALID_PAYLOAD", `expected INVALID_PAYLOAD conflict, got ${JSON.stringify(conflict.data)}`);
    return "replay=ok, shapes=310, conflict=blocked";
  });

  // T09: Import PNG + sanitized SVG, SHA-256 dedup, place in Penpot 2.19.5 & verify BUG-08 image metadata
  await runCase("T09", "import PNG & sanitized SVG, dedup, place & verify image metadata (BUG-08)", async () => {
    const pngB64 = makeSamplePng(32, 24).toString("base64");
    const imp1 = await mcp("import_image_from_url", { slideId: slide1, base64: pngB64, name: "VCB Logo" });
    assert(!imp1.isError && imp1.data.imageId, `PNG import failed: ${JSON.stringify(imp1.data)}`);
    const impDup = await mcp("import_image_from_url", { slideId: slide1, base64: pngB64, name: "VCB Logo Duplicate" });
    assert(impDup.data.imageId === imp1.data.imageId && impDup.data.deduplicated === true, "SHA-256 deduplication failed");

    const hostileSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)"><script>evil()</script><circle cx="12" cy="12" r="10" fill="#006633"/></svg>';
    const impSvg = await mcp("import_image_from_url", { slideId: slide1, svg: hostileSvg, name: "Bank Badge" });
    assert(!impSvg.isError && impSvg.data.mime === "image/svg+xml", `SVG import failed: ${JSON.stringify(impSvg.data)}`);
    const gotSvg = await mcp("get_asset", { slideId: slide1, imageId: impSvg.data.imageId, includeBase64: true });
    assert(!gotSvg.data.svg.includes("<script") && !gotSvg.data.svg.includes("onload"), "SVG was not sanitized!");

    const placeRes = await mcp("apply_design_changes", {
      slideId: slide1,
      add: [
        { type: "image", id: "vcb_img", name: "VCB Logo", imageId: imp1.data.imageId, parentId: boardIds10[0], x: 20, y: 780, width: 64, height: 48 },
        { type: "image", id: "svg_vec", name: "Bank Badge", imageId: impSvg.data.imageId, parentId: boardIds10[0], x: 100, y: 780, width: 24, height: 24 },
      ],
    });
    assert(!placeRes.isError, `image/SVG placement failed: ${JSON.stringify(placeRes.data)}`);

    const boardCtx = await mcp("get_board_context", { slideId: slide1, boardId: boardIds10[0] });
    const vcb = boardCtx.data.shapes.find((s) => s.id === placeRes.data.addedIds.vcb_img);
    assert(vcb && vcb.hasImageFill === true, `BUG-08 NOT fixed! shape=${JSON.stringify(vcb)}`);
    assert(vcb.fills?.[0]?.type === "image" && vcb.fills[0].imageId === imp1.data.imageId, `image fill incomplete: ${JSON.stringify(vcb.fills)}`);
    return `pngFill=${vcb.fills[0].penpotMediaId}, svgCreated=${Boolean(placeRes.data.addedIds.svg_vec)}`;
  });

  // T10: Real screenshot export (PNG + JPEG + 10-board batch + 15 repeated exports)
  await runCase("T10", "real PNG/JPEG screenshot export, 10-board batch & 15 consecutive exports (BUG-06, BUG-07)", async () => {
    const pngShot = await mcp("export_board", { slideId: slide1, boardId: boardIds10[0], format: "png", scale: 0.5 });
    assert(!pngShot.isError && pngShot.images.length === 1, `PNG export failed: ${JSON.stringify(pngShot.data)}`);
    const pngBuf = Buffer.from(pngShot.images[0].data, "base64");
    assert(pngBuf.length > 500 && pngBuf[0] === 0x89 && pngBuf[1] === 0x50 && pngBuf[2] === 0x4e && pngBuf[3] === 0x47, `invalid PNG bytes (len=${pngBuf.length})`);

    const jpgShot = await mcp("export_board", { slideId: slide1, boardId: boardIds10[0], format: "jpeg", scale: 0.5 });
    assert(!jpgShot.isError && jpgShot.images.length === 1, `JPEG export failed: ${JSON.stringify(jpgShot.data)}`);
    const jpgBuf = Buffer.from(jpgShot.images[0].data, "base64");
    assert(jpgBuf.length > 500 && jpgBuf[0] === 0xff && jpgBuf[1] === 0xd8, `invalid JPEG bytes (len=${jpgBuf.length})`);

    // Export all 10 boards in one tracked operation
    const batch = await mcp("export_multiple_boards", { slideId: slide1, boardIds: boardIds10, format: "png", scale: 0.5, executionMode: "sync" });
    assert(!batch.isError, `batch export failed: ${JSON.stringify(batch.data)}`);
    let exportedImgs = batch.images;
    if (!exportedImgs.length && batch.data?.operationId) {
      const done = await waitUntil(async () => {
        const s = await mcp("get_operation_status", { operationId: batch.data.operationId, includeImages: true });
        return s.data?.status === "SUCCEEDED" ? s : null;
      }, 90_000, 1000);
      assert(done, "batch export operation timed out");
      exportedImgs = done.images;
    }
    assert(exportedImgs.length === 10, `expected 10 exported images, got ${exportedImgs.length}`);

    // 15 consecutive exports without disconnecting
    for (let i = 0; i < 15; i += 1) {
      const s = await mcp("export_board", { slideId: slide1, boardId: boardIds10[i % 10], scale: 0.5 });
      assert(!s.isError && s.images.length === 1, `consecutive export #${i + 1} failed: ${JSON.stringify(s.data)}`);
    }
    const health = await mcp("health_check", { slideId: slide1 });
    assert(health.data.healthy, "plugin unhealthy after 15 consecutive exports");
    return `png=${pngBuf.length}B, jpeg=${jpgBuf.length}B, batch=10/10, repeated=15/15`;
  });

  // T11: Phase 3 primitives & high-level canvas ops on real Penpot 2.19.5
  await runCase("T11", "Phase 3 primitives (frame/gradient/shadow/path/arrow/polygon) & high-level ops (real Penpot)", async () => {
    const frame = await mcp("create_frame", {
      slideId: slide2,
      name: "Design System Board",
      x: 0, y: 0, width: 600, height: 800,
      fills: [{ type: "gradient", gradientType: "linear", startX: 0, startY: 0, endX: 1, endY: 1, stops: [{ color: "#ffffff", offset: 0 }, { color: "#e0f2fe", offset: 1 }] }],
      shadows: [{ style: "drop-shadow", color: "#000000", opacity: 0.15, offsetY: 6, blur: 16 }],
      cornerRadii: { topLeft: 16, topRight: 16, bottomRight: 8, bottomLeft: 8 },
    });
    assert(!frame.isError && frame.data.shape?.id, `create_frame failed: ${JSON.stringify(frame.data)}`);
    const fid = frame.data.shape.id;

    const shapesRes = await mcp("apply_design_changes", {
      slideId: slide2,
      add: [
        { type: "rect", id: "r_a", name: "Box A", parentId: fid, x: 20, y: 20, width: 100, height: 48, fill: "#2563eb", radius: 8 },
        { type: "rect", id: "r_b", name: "Box B", parentId: fid, x: 160, y: 35, width: 100, height: 48, fill: "#1d4ed8", radius: 8 },
        { type: "rect", id: "r_c", name: "Box C", parentId: fid, x: 320, y: 25, width: 100, height: 48, fill: "#1e40af", radius: 8 },
        { type: "arrow", id: "arr_1", name: "Flow Arrow", parentId: fid, x: 20, y: 120, width: 140, height: 2, x2: 160, y2: 120 },
        { type: "polygon", id: "poly_1", name: "Hexagon", parentId: fid, x: 200, y: 110, width: 40, height: 40, sides: 6, fill: "#10b981" },
      ],
    });
    assert(!shapesRes.isError, `primitives failed: ${JSON.stringify(shapesRes.data)}`);
    const { r_a, r_b, r_c } = shapesRes.data.addedIds;

    const aligned = await mcp("align_shapes", { slideId: slide2, shapeIds: [r_a, r_b, r_c], alignment: "top" });
    assert(!aligned.isError, `align_shapes failed: ${JSON.stringify(aligned.data)}`);
    const dist = await mcp("distribute_shapes", { slideId: slide2, shapeIds: [r_a, r_b, r_c], axis: "horizontal", gap: 16 });
    assert(!dist.isError, `distribute_shapes failed: ${JSON.stringify(dist.data)}`);
    const grp = await mcp("group_shapes", { slideId: slide2, shapeIds: [r_a, r_b], name: "Button Pair" });
    assert(!grp.isError && grp.data.groupId, `group_shapes failed: ${JSON.stringify(grp.data)}`);
    const dup = await mcp("duplicate_shape", { slideId: slide2, shapeId: r_c, offsetX: 0, offsetY: 70, name: "Box C Copy" });
    assert(!dup.isError && dup.data.duplicated?.id, `duplicate_shape failed: ${JSON.stringify(dup.data)}`);
    const ungrp = await mcp("ungroup_shapes", { slideId: slide2, groupId: grp.data.groupId });
    assert(!ungrp.isError, `ungroup_shapes failed: ${JSON.stringify(ungrp.data)}`);
    const inter = await mcp("set_prototype_interaction", { slideId: slide2, shapeId: r_c, trigger: "click", action: "open-url", url: "https://example.com" });
    assert(!inter.isError, `set_prototype_interaction failed: ${JSON.stringify(inter.data)}`);
    return `frame=${fid}, nativeInteraction=${inter.data.nativeApplied}`;
  });

  // T12: Phase 3 Design Tokens & Native Components on real Penpot 2.19.5
  await runCase("T12", "Phase 3 design tokens sync + native component create & 10x instantiate (real Penpot)", async () => {
    const toks = await mcp("create_design_tokens", {
      slideId: slide2,
      theme: "default",
      tokens: [
        { category: "color", name: "Brand/Primary", value: "#006633" },
        { category: "typography", name: "Body/Regular", value: { fontFamily: "Work Sans", fontSize: 16, fontWeight: "400" } },
        { category: "spacing", name: "md", value: 16 },
        { category: "borderRadius", name: "card", value: 12 },
      ],
    });
    assert(!toks.isError && toks.data.created.length === 4, `create_design_tokens failed: ${JSON.stringify(toks.data)}`);

    const btn = await mcp("apply_design_changes", {
      slideId: slide2,
      add: [
        { type: "board", id: "cta_btn", name: "CTA Button", x: 700, y: 0, width: 180, height: 48, fill: "#006633", radius: 10 },
        { type: "text", id: "cta_lbl", name: "Label", parentId: "cta_btn", x: 720, y: 14, width: 140, height: 20, text: "Submit", fontSize: 15, fontWeight: "600", textColor: "#ffffff" },
      ],
    });
    assert(!btn.isError, `button create failed: ${JSON.stringify(btn.data)}`);
    const comp = await mcp("create_component", { slideId: slide2, shapeIds: [btn.data.addedIds.cta_btn], name: "CTA Button", path: "Buttons" });
    assert(!comp.isError && comp.data.component?.id, `create_component failed: ${JSON.stringify(comp.data)}`);
    compId = comp.data.component.id;

    for (let i = 0; i < 10; i += 1) {
      const inst = await mcp("instantiate_component", {
        slideId: slide2,
        componentId: compId,
        x: 700,
        y: 80 + i * 64,
        overrides: { Label: `Button ${i + 1}` },
      });
      assert(!inst.isError, `instantiate #${i + 1} failed: ${JSON.stringify(inst.data)}`);
    }
    const listed = await mcp("list_components", { slideId: slide2 });
    const found = listed.data.components.find((c) => c.id === compId);
    assert(found && found.instanceCountOnPage >= 10, `expected >=10 instances, got ${JSON.stringify(found)}`);

    const pub = await mcp("publish_library", { slideId: slide2, name: "QA Shared Kit" });
    assert(!pub.isError && pub.data.componentCount >= 1 && pub.data.tokenCount >= 4, `publish_library failed: ${JSON.stringify(pub.data)}`);
    return `syncedTokens=${toks.data.syncedToPenpot?.length || 0}, instances=${found.instanceCountOnPage}, libVer=${pub.data.version}`;
  });

  // T13: Deterministic validate_layout on real Penpot canvas
  await runCase("T13", "validate_layout detects text overflow, overlap, and low contrast on real canvas (BUG-11)", async () => {
    const bad = await mcp("apply_design_changes", {
      slideId: slide2,
      add: [
        { type: "board", id: "qc_board", name: "QC Board", x: 1000, y: 0, width: 320, height: 400, fill: "#ffffff" },
        { type: "text", id: "qc_ov", name: "LongTitle", parentId: "qc_board", x: 1016, y: 20, width: 48, height: 18, text: "This text definitely overflows its small box", fontSize: 18, textColor: "#e5e5e5" },
        { type: "rect", id: "qc_r1", name: "R1", parentId: "qc_board", x: 1016, y: 80, width: 120, height: 60, fill: "#cbd5e1" },
        { type: "rect", id: "qc_r2", name: "R2", parentId: "qc_board", x: 1080, y: 100, width: 120, height: 60, fill: "#94a3b8" },
      ],
    });
    assert(!bad.isError, `qc setup failed: ${JSON.stringify(bad.data)}`);
    const val = await mcp("validate_layout", { slideId: slide2, boardId: bad.data.addedIds.qc_board });
    const types = new Set(val.data.issues.map((i) => i.type));
    assert(types.has("TEXT_OVERFLOW"), `missing TEXT_OVERFLOW in ${[...types]}`);
    assert(types.has("UNINTENTIONAL_OVERLAP"), `missing UNINTENTIONAL_OVERLAP in ${[...types]}`);
    assert(types.has("LOW_CONTRAST"), `missing LOW_CONTRAST in ${[...types]}`);
    return `issues=[${[...types].join(",")}]`;
  });

  // T14: Optimistic Concurrency (expectedRevision) with real concurrent human edit inside Penpot iframe!
  await runCase("T14", "concurrent user edit detected via expectedRevision -> REVISION_CONFLICT", async () => {
    const ctx = await mcp("get_design_context", { slideId: slide2 });
    const rev = ctx.data.revision;
    assert(Number.isInteger(rev) && rev >= 1, `missing revision: ${rev}`);

    // Simulate human user adding a shape directly in Penpot's workspace (bypassing MCP)
    const p2Frame = page2.frames().find((f) => f.url().includes("screen=workspace"));
    assert(p2Frame, "could not find Penpot workspace iframe on page2");
    const injected = await p2Frame.evaluate(() => {
      const c = window["ɵcontext"];
      if (!c) return false;
      const r = c.createRectangle();
      r.name = "Human User Edit";
      r.x = 1400; r.y = 50; r.resize(80, 80);
      return Boolean(r.id);
    });
    assert(injected, "could not simulate human edit in Penpot iframe");

    const conflict = await mcp("apply_design_changes", {
      slideId: slide2,
      expectedRevision: rev,
      add: [{ type: "rect", id: "ai_clash", name: "Should Not Write", x: 1400, y: 50, width: 80, height: 80 }],
    });
    assert(conflict.isError && conflict.data?.error?.code === "REVISION_CONFLICT", `expected REVISION_CONFLICT, got ${JSON.stringify(conflict.data)}`);
    return `expected=${rev}, actual=${conflict.data.error.details?.actualRevision}`;
  });

  // T15: Version checkpoint & restore (real Penpot export-binfile + import-binfile!)
  await runCase("T15", "create_checkpoint, list_design_versions & restore_design_version (real Penpot binfile)", async () => {
    // Wait briefly so Penpot backend persists latest edits before export-binfile
    await Bun.sleep(1500);
    const cp = await mcp("create_checkpoint", { slideId: slide2, description: "QA Checkpoint v2" });
    assert(!cp.isError && cp.data.version >= 2, `create_checkpoint failed: ${JSON.stringify(cp.data)}`);
    checkpointVer = cp.data.version;

    const vers = await mcp("list_design_versions", { slideId: slide2 });
    assert(vers.data.versions.some((v) => v.version === checkpointVer && v.isCheckpoint === true), `checkpoint flag missing: ${JSON.stringify(vers.data)}`);

    const denied = await mcp("restore_design_version", { slideId: slide2, version: 1, confirm: false });
    assert(denied.isError && denied.data?.error?.code === "INVALID_PAYLOAD", "restore without confirm:true should be rejected");

    const restored = await mcp("restore_design_version", { slideId: slide2, version: checkpointVer, confirm: true });
    assert(!restored.isError && restored.data.newVersion > checkpointVer, `restore failed: ${JSON.stringify(restored.data)}`);
    return `checkpoint=v${checkpointVer}, restoredAs=v${restored.data.newVersion}`;
  });

  // T16: Observability metrics & security audit logs
  await runCase("T16", "get_mcp_metrics & GET /api/mcp/metrics return real telemetry & audit logs", async () => {
    const m = await mcp("get_mcp_metrics");
    assert(!m.isError && m.data.metrics.requestsTotal >= 30, `unexpected metrics: ${JSON.stringify(m.data.metrics)}`);
    assert(m.data.metrics.screenshots.total >= 15 && m.data.metrics.screenshots.succeeded >= 18, `screenshot metrics: ${JSON.stringify(m.data.metrics.screenshots)}`);
    assert(m.data.auditLogs.some((a) => a.tool === "restore_design_version" && a.outcome === "ok"), "restore audit log missing");

    const httpM = await fetch(`${HUB}/api/mcp/metrics`);
    assert(httpM.ok, `/api/mcp/metrics returned ${httpM.status}`);
    const body = await httpM.json();
    assert(body.metrics.requestsTotal >= 30, "HTTP metrics mismatch");
    return `requests=${m.data.metrics.requestsTotal}, p95=${m.data.metrics.requestLatency.p95Ms}ms, shots=${m.data.metrics.screenshots.succeeded}/${m.data.metrics.screenshots.total}`;
  });
} finally {
  // Clean up test slides & PAT so localdev stays tidy
  for (const id of createdSlideIds) {
    await fetch(`${HUB}/api/slides/${encodeURIComponent(id)}`, { method: "DELETE", headers: { origin: HUB } }).catch(() => {});
  }
  await fetch(`${HUB}/api/mcp/tokens/${encodeURIComponent(patObj.id)}`, { method: "DELETE", headers: { origin: HUB } }).catch(() => {});
  await context.close().catch(() => {});
  rmSync(profileDir, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok).length;
console.log(`\n=== REAL PENPOT 2.19.5 MCP E2E SUMMARY: ${passed}/${results.length} PASS, ${failed} FAIL ===`);
process.exit(failed === 0 ? 0 : 1);
