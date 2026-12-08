#!/usr/bin/env bun
// End-to-end check of the AI plugin auto-connect against the local stack (no AI / Claude calls).
//
//   bun scripts/e2e-autoconnect.js http://localhost:4173 <design-slide-id>
//
// Needs: the hub and the Penpot stack running (bash deploy/local/dev.sh), with penpot-gate injecting
// /hub-ai-autoload.js; Playwright's Chromium (~/.cache/ms-playwright) and playwright-core, found as the package
// "playwright-core" or at PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs. Penpot sign-in: PENPOT_EMAIL
// (default dev@example.com) and PENPOT_PASSWORD (default: LOCAL_PENPOT_DEV_PASSWORD from .localdev/dev-settings).
// It removes the HTML Hub AI plugin from that Penpot profile first; auto-connect installs it again.
// Run it before every Penpot upgrade: the auto-connect relies on Penpot internals.
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";

const [hubArg, slideId] = process.argv.slice(2);
if (!hubArg || !slideId) {
  console.error("usage: bun scripts/e2e-autoconnect.js <hub-url> <design-slide-id>");
  process.exit(2);
}
const HUB = new URL(hubArg).origin;
const MANIFEST_URL = `${HUB}/penpot-plugin/manifest.json`;
const PREVIEW_NAME = "AI preview — not applied";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE || "playwright-core");

function penpotPassword() {
  if (process.env.PENPOT_PASSWORD) return process.env.PENPOT_PASSWORD;
  // Reads only this one line of the local settings file.
  const file = path.join(import.meta.dir, "..", ".localdev", "dev-settings");
  const line = readFileSync(file, "utf8").split("\n").find((l) => l.startsWith("LOCAL_PENPOT_DEV_PASSWORD="));
  if (!line) throw new Error("set PENPOT_PASSWORD (no LOCAL_PENPOT_DEV_PASSWORD in .localdev/dev-settings)");
  return line.slice("LOCAL_PENPOT_DEV_PASSWORD=".length);
}

// A valid 8x6 PNG in the hub's red, for the image step.
function samplePng() {
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (bytes) => { let c = 0xffffffff; for (const b of bytes) c = table[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(8, 0); header.writeUInt32BE(6, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.concat(Array.from({ length: 6 }, () => Buffer.from([0, ...Array(8).fill([0xb0, 0x1c, 0x44]).flat()])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const results = [];
function record(step, ok, detail = "") {
  results.push({ step, result: ok ? "PASS" : "FAIL", detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${step}${detail ? `  (${detail})` : ""}`);
}

const profileDir = mkdtempSync(path.join(tmpdir(), "hub-e2e-autoconnect-"));
const context = await chromium.launchPersistentContext(profileDir, { headless: true, viewport: { width: 1500, height: 900 } });
const page = context.pages()[0] || (await context.newPage());
page.on("dialog", (dialog) => dialog.accept().catch(() => {}));

const penpotFrame = () => page.frames().find((frame) => frame.url().includes("screen=workspace"));
async function waitFor(fn, timeoutMs, everyMs = 500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn().catch(() => null);
    if (value) return value;
    await page.waitForTimeout(everyMs);
  }
  return null;
}
// Our entries in the Penpot profile (matched like the gate script does: by manifest url or plugin code).
async function ourPluginIds(frame) {
  return frame.evaluate(async ({ manifestUrl, codeUrl }) => {
    const profile = await (await fetch("/api/main/methods/get-profile", { headers: { accept: "application/json" } })).json();
    const data = (profile.props && profile.props.plugins && profile.props.plugins.data) || {};
    return Object.values(data).filter((p) => p && (p.url === manifestUrl || p.code === codeUrl)).map((p) => p.pluginId);
  }, { manifestUrl: MANIFEST_URL, codeUrl: `${HUB}/penpot-plugin/plugin.js` });
}
// Waits for the plugin's hello on the hub page's BroadcastChannel → { fileId, instanceId } or null.
async function waitHello(timeoutMs) {
  return page.evaluate((timeoutMs) => new Promise((resolve) => {
    const channel = new BroadcastChannel("html-hub-design");
    const timer = setTimeout(() => { channel.close(); resolve(null); }, timeoutMs);
    channel.onmessage = (event) => {
      if (event.data && event.data.type === "hello" && event.data.instanceId) {
        clearTimeout(timer); channel.close(); resolve({ fileId: event.data.fileId, instanceId: event.data.instanceId });
      }
    };
  }), timeoutMs);
}
async function request(hello, type, extra = {}, timeoutMs = 10_000) {
  return page.evaluate(({ hello, type, extra, timeoutMs }) => new Promise((resolve) => {
    const channel = new BroadcastChannel("html-hub-design");
    const requestId = `e2e-${Math.random().toString(36).slice(2)}`;
    const timer = setTimeout(() => { channel.close(); resolve({ ok: false, error: "timeout" }); }, timeoutMs);
    channel.onmessage = (event) => {
      if (event.data && event.data.type === "result" && event.data.requestId === requestId) {
        clearTimeout(timer); channel.close(); resolve(event.data);
      }
    };
    channel.postMessage({ type, fileId: hello.fileId, to: hello.instanceId, requestId, ...extra });
  }), { hello, type, extra, timeoutMs });
}
const previewGroups = (frame) => frame.evaluate((name) => {
  const ctx = window["ɵcontext"];
  return ctx ? ctx.currentPage.findShapes().filter((s) => s.type === "group" && s.name === name).length : -1;
}, PREVIEW_NAME);
async function openAiPanel() {
  const button = page.getByRole("button", { name: "AI", exact: true }).first();
  await button.waitFor({ state: "visible", timeout: 30_000 });
  // The button toggles the panel: open it only when neither the chat nor the help panel is showing.
  if ((await page.locator(".hh-chat:visible").count()) === 0) await button.click();
}
const manualPanelShown = () => page.locator(".hh-plugin-help").filter({ hasText: "Reconnect" }).count();

let exitCode = 1;
try {
  // 0. Sign in to Penpot (top level: the gate allows auth-login).
  const penpotOrigin = await (async () => {
    await page.goto(`${HUB}/design/${slideId}`);
    const frame = await waitFor(async () => page.frames().find((f) => /screen=(workspace|auth-login)/.test(f.url())), 30_000);
    return frame ? new URL(frame.url()).origin : null;
  })();
  if (!penpotOrigin) throw new Error("the design page did not frame Penpot");
  // The workspace URL loads even without a Penpot session; get-profile answers the anonymous profile then.
  const signedIn = await page.evaluate(async (origin) => {
    try {
      const response = await fetch(`${origin}/api/main/methods/get-profile`, { credentials: "include", headers: { accept: "application/json" } });
      const profile = response.ok ? await response.json() : null;
      return !!profile && !!profile.id && profile.id !== "00000000-0000-0000-0000-000000000000";
    } catch { return false; }
  }, penpotOrigin).catch(() => false);
  if (!signedIn) {
    await page.goto(`${penpotOrigin}/?screen=auth-login`);
    await page.locator("input[type=email], input[name=email]").first().fill(process.env.PENPOT_EMAIL || "dev@example.com");
    await page.locator("input[type=password]").first().fill(penpotPassword());
    await page.keyboard.press("Enter");
    await page.waitForTimeout(4000);
  }

  // 1. Remove our plugin from the profile ("never installed").
  await page.goto(`${HUB}/design/${slideId}`);
  let frame = await waitFor(async () => penpotFrame(), 40_000);
  if (!frame) throw new Error("Penpot workspace did not load in the design page");
  const removed = await frame.evaluate(async ({ manifestUrl, codeUrl }) => {
    const profile = await (await fetch("/api/main/methods/get-profile", { headers: { accept: "application/json" } })).json();
    const data = (profile.props && profile.props.plugins && profile.props.plugins.data) || {};
    const ids = Object.values(data).filter((p) => p && (p.url === manifestUrl || p.code === codeUrl)).map((p) => p.pluginId);
    for (const id of ids) {
      try { window["ɵunloadPlugin"](id); } catch {}
      await fetch("/api/main/methods/remove-profile-plugin", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ pluginId: id }) });
    }
    return ids.length;
  }, { manifestUrl: MANIFEST_URL, codeUrl: `${HUB}/penpot-plugin/plugin.js` });
  record("plugin removed from the Penpot profile", (await ourPluginIds(frame)).length === 0, `${removed} entr${removed === 1 ? "y" : "ies"} removed`);

  // 2. Fresh load: installs, reloads once, opens, hidden; the chat connects with no click.
  const started = Date.now();
  await page.goto(`${HUB}/design/${slideId}`);
  let hello = await waitHello(40_000);
  record("connects by itself from 'never installed' (≤ 40 s)", !!hello, `${Math.round((Date.now() - started) / 1000)} s`);
  if (!hello) throw new Error("no hello");
  await openAiPanel();
  await page.waitForTimeout(500);
  record("AI panel shows the chat, not the help panel", (await page.locator(".hh-plugin-help").count()) === 0);
  frame = penpotFrame();
  const hiddenPanel = await frame.evaluate((prefix) => [...document.querySelectorAll("plugin-modal")]
    .filter((m) => (m.getAttribute("iframe-src") || "").startsWith(prefix))
    .every((m) => getComputedStyle(m).display === "none"), `${HUB}/penpot-plugin/`);
  record("plugin panel is hidden", hiddenPanel);

  // 3. Bridge round trip without AI: summary, preview, discard.
  const summary = await request(hello, "summary-request");
  record("summary-request answered", summary.ok === true, summary.error || "");
  const preview = await request(hello, "preview", { messageId: `e2e-${Date.now()}`, changes: { add: [{ type: "rect", id: "e2e_r1", x: 40, y: 40, width: 120, height: 60, fill: "#2f6fed" }], update: [], delete: [] } });
  record("preview builds the locked group", preview.ok === true && (await previewGroups(frame)) === 1, preview.error || "");
  const discard = await request(hello, "discard", { groupId: preview.data });
  record("discard removes the group", discard.ok === true && (await previewGroups(frame)) === 0, discard.error || "");

  // 3b. Real Apply (the dropped-write probe must pass on real Penpot and leave names untouched).
  const shapeOf = (id) => frame.evaluate((id) => {
    const s = window["ɵcontext"].currentPage.getShapeById(id);
    return s ? { name: s.name, x: Math.round(s.x), width: Math.round(s.width) } : null;
  }, id);
  const addChanges = { add: [{ type: "rect", id: "e2e_r2", name: "e2e box", x: 40, y: 220, width: 120, height: 60, fill: "#2f6fed" }], update: [], delete: [] };
  await request(hello, "summary-request");
  const addPreview = await request(hello, "preview", { messageId: `e2e-add-${Date.now()}`, changes: addChanges });
  const added = addPreview.ok ? await request(hello, "apply", { changes: addChanges, groupId: addPreview.data }) : addPreview;
  const createdId = added.ok ? added.data.created.e2e_r2 : null;
  const createdShape = createdId ? await shapeOf(createdId) : null;
  record("Apply creates the shape with its name and position", !!createdShape && createdShape.name === "e2e box" && createdShape.x === 40 && (await previewGroups(frame)) === 0, added.error || JSON.stringify(createdShape));
  if (createdId) {
    const updateChanges = { add: [], update: [{ id: createdId, width: 200 }], delete: [] };
    await request(hello, "summary-request");
    const updatePreview = await request(hello, "preview", { messageId: `e2e-upd-${Date.now()}`, changes: updateChanges });
    const updated = updatePreview.ok ? await request(hello, "apply", { changes: updateChanges, groupId: updatePreview.data }) : updatePreview;
    const after = await shapeOf(createdId);
    record("Apply updates an existing shape and keeps its name", updated.ok === true && (updated.data.skipped || []).length === 0 && !!after && after.width === 200 && after.name === "e2e box", updated.error || JSON.stringify(after));
    await frame.evaluate((id) => { const s = window["ɵcontext"].currentPage.getShapeById(id); if (s) s.remove(); }, createdId);
  }

  // 3c. Stacking: in a board without layout, later shapes of an answer must be in front (background first, text last).
  const stackChanges = { add: [
    { type: "board", id: "e2e_b", name: "e2e card", x: 600, y: 40, width: 300, height: 200 },
    { type: "rect", id: "e2e_bg", name: "e2e bg", x: 600, y: 40, width: 300, height: 120, parentId: "e2e_b", fill: "#b01c44" },
    { type: "ellipse", id: "e2e_logo", name: "e2e logo", x: 730, y: 60, width: 40, height: 40, parentId: "e2e_b", fill: "#ffffff" },
    { type: "text", id: "e2e_title", name: "e2e title", x: 620, y: 110, width: 260, height: 24, parentId: "e2e_b", text: "Title", fontSize: 18 },
  ], update: [], delete: [] };
  await request(hello, "summary-request");
  const stackPreview = await request(hello, "preview", { messageId: `e2e-z-${Date.now()}`, changes: stackChanges });
  const stacked = stackPreview.ok ? await request(hello, "apply", { changes: stackChanges, groupId: stackPreview.data }) : stackPreview;
  const order = stacked.ok ? await frame.evaluate((created) => {
    const page = window["ɵcontext"].currentPage;
    return ["e2e_bg", "e2e_logo", "e2e_title"].map((key) => page.getShapeById(created[key]).parentIndex);
  }, stacked.data.created) : null;
  record("Apply stacks later shapes in front (bg < logo < title)", !!order && order[0] < order[1] && order[1] < order[2], stacked.error || JSON.stringify(order));
  if (stacked.ok) await frame.evaluate((id) => { const s = window["ɵcontext"].currentPage.getShapeById(id); if (s) s.remove(); }, stacked.data.created.e2e_b);

  // 3d. Attached image: upload through the hub, preview + apply an image shape, read its image fill back.
  const png = samplePng();
  const uploaded = await page.evaluate(async ({ slideId, bytes }) => {
    const response = await fetch(`/api/slides/${slideId}/ai/images`, { method: "POST", headers: { "content-type": "image/png", "x-file-name": "e2e-logo.png" }, body: new Uint8Array(bytes) });
    return { status: response.status, body: await response.json() };
  }, { slideId, bytes: [...png] });
  record("image upload is stored and measured", uploaded.status === 201 && uploaded.body.width === 8 && uploaded.body.height === 6, `${uploaded.status}`);
  if (uploaded.status === 201) {
    const imageChanges = { add: [{ type: "image", id: "e2e_img", imageId: uploaded.body.id, name: "e2e image", x: 40, y: 320, width: 80, height: 60 }], update: [], delete: [] };
    const media = { [uploaded.body.id]: { name: "e2e-logo.png", mime: "image/png", data: png.toString("base64") } };
    await request(hello, "summary-request");
    const imagePreview = await request(hello, "preview", { messageId: `e2e-img-${Date.now()}`, changes: imageChanges, media }, 60_000);
    const imageApplied = imagePreview.ok ? await request(hello, "apply", { changes: imageChanges, groupId: imagePreview.data, media }, 60_000) : imagePreview;
    const fill = imageApplied.ok ? await frame.evaluate((id) => {
      const shape = window["ɵcontext"].currentPage.getShapeById(id);
      const image = shape && shape.fills && shape.fills[0] && shape.fills[0].fillImage;
      return image ? { width: image.width, height: image.height, mtype: image.mtype } : null;
    }, imageApplied.data.created.e2e_img) : null;
    record("Apply places the attached image (image fill on the shape)", !!fill && fill.width === 8 && fill.height === 6, imageApplied.error || JSON.stringify(fill));
    if (imageApplied.ok) await frame.evaluate((id) => { const s = window["ɵcontext"].currentPage.getShapeById(id); if (s) s.remove(); }, imageApplied.data.created.e2e_img);
  }

  // 4. Reload: no second install, reconnects quickly.
  const reloadStart = Date.now();
  await page.reload();
  hello = await waitHello(20_000);
  frame = await waitFor(async () => penpotFrame(), 10_000);
  const entries = frame ? (await ourPluginIds(frame)).length : -1;
  record("reload reconnects (≤ 20 s) with one profile entry", !!hello && entries === 1, `${Math.round((Date.now() - reloadStart) / 1000)} s, ${entries} entr${entries === 1 ? "y" : "ies"}`);

  // 5. The plugin goes away: the hub offers Reconnect, which brings it back.
  const [pluginId] = await ourPluginIds(frame);
  await frame.evaluate((id) => { try { window["ɵunloadPlugin"](id); } catch {} }, pluginId);
  await openAiPanel();
  const manual = await waitFor(async () => (await manualPanelShown()) > 0, 45_000, 1000);
  record("closed plugin → manual panel with Reconnect", !!manual);
  const helloAgain = page.evaluate(() => new Promise((resolve) => {
    const channel = new BroadcastChannel("html-hub-design");
    const timer = setTimeout(() => { channel.close(); resolve(false); }, 20_000);
    channel.onmessage = (event) => { if (event.data && event.data.type === "hello") { clearTimeout(timer); channel.close(); resolve(true); } };
  }));
  if (manual) await page.locator(".hh-plugin-help").getByRole("button", { name: "Reconnect" }).click();
  record("Reconnect brings the plugin back", await helloAgain);

  // 6. The plugin files cannot be fetched: the panel falls back to the manual steps.
  await context.route(`${HUB}/penpot-plugin/**`, (route) => route.abort());
  await page.reload();
  await openAiPanel();
  const fallback = await waitFor(async () => (await manualPanelShown()) > 0, 45_000, 1000);
  record("unreachable plugin files → manual panel", !!fallback);
  await context.unroute(`${HUB}/penpot-plugin/**`);
  await page.reload();
  record("connects again once the files are reachable", !!(await waitHello(30_000)));

  exitCode = results.every((r) => r.result === "PASS") ? 0 : 1;
} catch (error) {
  record("run", false, error.message);
} finally {
  console.table(results);
  await context.close().catch(() => {});
  rmSync(profileDir, { recursive: true, force: true });
}
process.exit(exitCode);
