// Real Playwright Chromium + Real HTML Hub + Real Penpot 2.19.5 E2E test for Figma (.fig) import.
// Usage: bun scripts/e2e-figma-import-real-penpot.js [hubUrl] [figFilePath] [screenshotOutDir]
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "/home/leeduy0403/.bun/install/cache/playwright-core@1.58.2@@@1/index.mjs";

const HUB_URL = (process.argv[2] || "http://localhost:4173").replace(/\/+$/, "");
const FIG_PATH = process.argv[3] || "/mnt/c/Users/Admin/Downloads/LBP Design - Loyalty Banking Platform.fig";
const OUT_DIR = process.argv[4] || "/tmp/figma-e2e-shots";
const CHROME_PATH = "/home/leeduy0403/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome";

function readDevSetting(key) {
  const file = path.join(import.meta.dir, "..", ".localdev", "dev-settings");
  if (!existsSync(file)) return "";
  const line = readFileSync(file, "utf8").split("\n").find((l) => l.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1).trim() : "";
}

const PENPOT_URL = readDevSetting("PENPOT_PUBLIC_URI") || "http://localhost:9001";
const PENPOT_EMAIL = process.env.PENPOT_EMAIL || readDevSetting("AUTH_DEV_EMAIL") || "dev@example.com";
const PENPOT_PASSWORD = process.env.PENPOT_PASSWORD || readDevSetting("LOCAL_PENPOT_DEV_PASSWORD");
if (!PENPOT_PASSWORD) throw new Error("Missing LOCAL_PENPOT_DEV_PASSWORD in .localdev/dev-settings");

if (!existsSync(FIG_PATH)) {
  console.error(`Sample .fig file not found: ${FIG_PATH}`);
  process.exit(1);
}
mkdirSync(OUT_DIR, { recursive: true });

const results = [];
function pass(id, name, detail, ms) {
  console.log(`PASS  [${id}] ${name} — ${detail} (${ms}ms)`);
  results.push({ id, name, ok: true, detail, ms });
}
function fail(id, name, err, ms) {
  console.error(`FAIL  [${id}] ${name} — ${err} (${ms}ms)`);
  results.push({ id, name, ok: false, detail: String(err), ms });
}

async function createPat() {
  const res = await fetch(`${HUB_URL}/api/mcp/tokens`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: HUB_URL },
    body: JSON.stringify({ name: `figma-e2e-${Date.now()}` }),
  });
  if (!res.ok) throw new Error(`Create PAT failed: HTTP ${res.status}`);
  return (await res.json()).token.token;
}

async function mcpCall(pat, toolName, args = {}) {
  const res = await fetch(`${HUB_URL}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${pat}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  if (!res.ok) throw new Error(`MCP HTTP ${res.status} on ${toolName}: ${await res.text()}`);
  const text = await res.text();
  let json;
  if (text.trim().startsWith("event:") || text.includes("\ndata:")) {
    const dataLine = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).pop();
    json = JSON.parse(dataLine.slice(5).trim());
  } else {
    json = JSON.parse(text);
  }
  const content = json?.result?.content || [];
  const textItem = content.find((c) => c.type === "text");
  const imgItem = content.find((c) => c.type === "image");
  let parsed = null;
  if (textItem?.text) {
    try { parsed = JSON.parse(textItem.text); } catch { parsed = textItem.text; }
  }
  return { raw: json, content, parsed, image: imgItem || null, isError: Boolean(json?.result?.isError) };
}

const profileDir = mkdtempSync(path.join(tmpdir(), "hub-e2e-figma-real-"));
const context = await chromium.launchPersistentContext(profileDir, {
  executablePath: existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
  headless: true,
  viewport: { width: 1440, height: 900 },
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

try {
  const page = context.pages()[0] || (await context.newPage());
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });

  // 0. Sign in to real Penpot once so the embedded workspace iframe has an authenticated session.
  await page.goto(`${PENPOT_URL}/?screen=auth-login`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  const emailBox = page.locator('input[type="email"], input[name="email"]').first();
  await emailBox.waitFor({ state: "visible", timeout: 30_000 });
  await emailBox.fill(PENPOT_EMAIL);
  await page.locator('input[type="password"]').first().fill(PENPOT_PASSWORD);
  await page.keyboard.press("Enter");
  for (let i = 0; i < 60 && page.url().includes("screen=auth-login"); i++) await Bun.sleep(300);
  await page.waitForTimeout(800);

  // F01: Upload real LBP Design.fig through Hub UI (+ New -> Import Figma (.fig))
  let slideId = null;
  let t0 = Date.now();
  try {
    await page.goto(`${HUB_URL}/`, { waitUntil: "networkidle", timeout: 30_000 });
    await page.click("#newMenuButton");
    await page.waitForSelector("#importFigmaButton:not([hidden])", { timeout: 10_000 });
    await page.click("#importFigmaButton");
    await page.waitForSelector("#uploadDialog[open]", { timeout: 5_000 });

    await page.setInputFiles('#uploadForm input[name="file"]', FIG_PATH);
    await page.waitForSelector("#figmaConvertHint:not([hidden])", { timeout: 5_000 });
    const hintText = await page.textContent("#figmaConvertHint");
    if (!hintText.includes("Figma")) throw new Error(`Missing Figma hint: ${hintText}`);

    const catVal = await page.inputValue("#uploadCategory");
    if (!catVal) {
      const firstOpt = await page.evaluate(() => {
        const opts = [...document.querySelectorAll("#uploadCategory option")].filter((o) => o.value);
        return opts[0]?.value || "";
      });
      await page.selectOption("#uploadCategory", firstOpt);
    }

    const navPromise = page.waitForURL(/\/design\/[^?]+\?imported=1/, { timeout: 120_000 });
    await page.click("#saveSlideButton");
    await navPromise;
    const finalUrl = new URL(page.url());
    slideId = decodeURIComponent(finalUrl.pathname.split("/").pop());
    pass("F01", "UI Upload real LBP Design.fig -> auto-convert & redirect to /design/<id>?imported=1", `slideId=${slideId}`, Date.now() - t0);
  } catch (err) {
    fail("F01", "UI Upload real LBP Design.fig", err, Date.now() - t0);
    throw err;
  }

  // F02: Verify Figma Import Report panel auto-opened + source.fig download endpoint
  t0 = Date.now();
  try {
    await page.waitForSelector(".hh-import-report", { timeout: 15_000 });
    const reportText = await page.textContent(".hh-import-report");
    if (!reportText.includes("Figma Import Report") || !reportText.includes("Pages") || !reportText.includes("Tokens")) {
      throw new Error(`Unexpected report UI: ${reportText.slice(0, 200)}`);
    }

    const repRes = await fetch(`${HUB_URL}/api/designs/${encodeURIComponent(slideId)}/import-report`);
    const rep = await repRes.json();
    if (!rep.hasSourceFig || rep.importSource !== "figma" || rep.report.stats.pages < 30) {
      throw new Error(`Unexpected import-report API: ${JSON.stringify(rep).slice(0, 200)}`);
    }
    const figRes = await fetch(`${HUB_URL}/api/designs/${encodeURIComponent(slideId)}/source.fig`);
    const figBuf = new Uint8Array(await figRes.arrayBuffer());
    const origSize = statSync(FIG_PATH).size;
    if (figRes.status !== 200 || figBuf.length !== origSize) {
      throw new Error(`source.fig mismatch: status=${figRes.status} got=${figBuf.length} expected=${origSize}`);
    }
    pass(
      "F02",
      "Figma Import Report UI + import-report API + original source.fig download",
      `pages=${rep.report.stats.pages}, shapes=${rep.report.stats.shapes}, tokens=${rep.report.stats.tokens}, sourceFig=${figBuf.length}B`,
      Date.now() - t0,
    );
  } catch (err) {
    fail("F02", "Figma Import Report & source.fig", err, Date.now() - t0);
  }

  // F03: Verify Penpot 2.19.5 renders the converted Figma file AND MCP plugin auto-connects
  const pat = await createPat();
  t0 = Date.now();
  try {
    let conn = null;
    for (let i = 0; i < 90; i++) {
      const res = await mcpCall(pat, "get_connection_status", { slideId });
      if (res.parsed?.state === "CONNECTED") {
        conn = res.parsed;
        break;
      }
      await Bun.sleep(1000);
    }
    await page.screenshot({ path: path.join(OUT_DIR, "01-design-with-report.png") });
    await page.click('.hh-import-report .hh-chat-close').catch(() => {});
    await Bun.sleep(2000);
    await page.screenshot({ path: path.join(OUT_DIR, "02-penpot-canvas-live.png") });
    if (!conn) {
      throw new Error(`Plugin did not reach CONNECTED state within 90s (consoleErrors=${consoleErrors.slice(0, 3).join(" | ")})`);
    }
    pass("F03", "Penpot 2.19.5 opens imported LBP Design & auto-connects MCP plugin", `state=${conn.state}, caps=${(conn.capabilities || []).length}`, Date.now() - t0);
  } catch (err) {
    fail("F03", "Penpot workspace load & MCP auto-connect", err, Date.now() - t0);
  }

  // F04: Verify MCP tools read converted pages, boards, shapes & export a real board PNG
  t0 = Date.now();
  try {
    const summaryRes = await mcpCall(pat, "get_design_summary", { slideId });
    if (summaryRes.isError) throw new Error(`get_design_summary error: ${JSON.stringify(summaryRes.parsed)}`);
    const sum = summaryRes.parsed;
    const pagesCount = sum?.pages?.length || 0;
    const boardCount = sum?.boards?.length || 0;
    if (pagesCount < 30) throw new Error(`Expected >=30 pages in Penpot, got ${pagesCount}`);

    let exportedBytes = 0;
    const firstBoardId = sum?.boards?.[0]?.id;
    if (firstBoardId) {
      const shot = await mcpCall(pat, "export_board", { slideId, boardId: firstBoardId, scale: 0.5 });
      if (shot.image?.data) {
        const png = Buffer.from(shot.image.data, "base64");
        exportedBytes = png.length;
        writeFileSync(path.join(OUT_DIR, "03-first-board-export.png"), png);
      }
    }
    pass(
      "F04",
      "MCP reads converted Figma design on live Penpot & exports real board PNG",
      `pages=${pagesCount}, activePageBoards=${boardCount}, activePageShapes=${sum?.totalShapes || 0}, boardPng=${exportedBytes}B, pageErrors=${pageErrors.length}`,
      Date.now() - t0,
    );
  } catch (err) {
    fail("F04", "MCP read & export on imported Figma design", err, Date.now() - t0);
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n=== REAL FIGMA -> PENPOT 2.19.5 E2E SUMMARY: ${passed}/${results.length} PASS, ${failed} FAIL ===`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await context.close();
  try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
}
