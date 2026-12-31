// Google Sheets on the hub: the hub keeps only the link. People edit the Sheet inside a hub page (an iframe with
// their own Google sign-in), and the hub can fetch it as .xlsx when it is shared with "Anyone with the link".
import { escapeHtml } from "./document-preview.js";

export const SHEET_FILE_TYPE = "GSHEET";
const GOOGLE_ORIGIN = "https://docs.google.com";
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const TIMEOUT_MS = 30_000;
const CACHE_MS = 15_000;
const MAX_REDIRECTS = 5;

export const SHEET_PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  // File > Download inside the Sheet moves its frame to Google's file server (googleusercontent.com).
  `frame-src ${GOOGLE_ORIGIN} https://accounts.google.com https://*.googleusercontent.com`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** How an agent changes a Sheet: with its own Google connector, since the hub's tools cannot. */
export const sheetEditHelp = (sheetUrl) => `This file is a Google Sheet: ${sheetUrl}. The hub's tools cannot change it, but your Google connector can. When the user asks for a change, use your Google Sheets or Google Drive tools on that Sheet directly; do not ask the user to switch tools or do it by hand. Then tell the user what changed, that it was changed in Google Sheets and is live for everyone at once, and give them the file's hub link. Only if you have no Google tools, or they refuse the change, tell the user: Claude needs the Google Sheets connector (Settings, Connectors), signed in with a Google account that may edit this Sheet, or they can edit it at the link above.`;

/** The Sheet could not be fetched; the message is safe to show. */
export class SheetError extends Error {}

/** The clean link of a Google Sheet, keeping the tab it points at, or null when it is not one. */
export function parseSheetUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    return null;
  }
  const match = /^\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,120})(?:\/|$)/.exec(url.pathname);
  if (url.origin !== GOOGLE_ORIGIN || !match) return null;
  const gid = /(?:^#|&)gid=(\d{1,20})(?:&|$)/.exec(url.hash)?.[1] ?? /^\d{1,20}$/.exec(url.searchParams.get("gid") ?? "")?.[0];
  return `${GOOGLE_ORIGIN}/spreadsheets/d/${match[1]}/edit${gid ? `#gid=${gid}` : ""}`;
}

const sheetId = (sheetUrl) => new URL(sheetUrl).pathname.split("/")[3];
/** Google's own download link: a person's browser uses it with their own Google account. */
export const sheetDownloadUrl = (sheetUrl) => `${GOOGLE_ORIGIN}/spreadsheets/d/${sheetId(sheetUrl)}/export?format=xlsx`;

export function renderSheetPage({ title, sheetUrl }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --fg: #1f2328; --muted: #59636e; --bg: #fff; --bar: #f6f8fa; --line: #d1d9e0; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --muted: #9198a1; --bg: #0d1117; --bar: #151b23; --line: #3d444d; } }
  html, body { height: 100%; }
  body { margin: 0; display: flex; flex-direction: column; background: var(--bg); color: var(--fg); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; }
  header { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding: 8px 16px; background: var(--bar); border-bottom: 1px solid var(--line); }
  .name { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hint { color: var(--muted); font-size: 13px; }
  a { color: var(--fg); text-decoration: none; border: 1px solid var(--line); border-radius: 6px; padding: 4px 12px; background: var(--bg); }
  a:hover { border-color: var(--muted); }
  iframe { flex: 1; width: 100%; border: 0; background: #fff; }
</style>
</head>
<body>
<header><div class="name">${escapeHtml(title)}</div><a href="${escapeHtml(sheetDownloadUrl(sheetUrl))}" target="_blank" rel="noopener">Download .xlsx</a><span class="hint">Cannot see or edit it here?</span><a href="${escapeHtml(sheetUrl)}" target="_blank" rel="noopener">Open in Google Sheets</a></header>
<iframe src="${escapeHtml(sheetUrl)}" title="${escapeHtml(title)}" allow="clipboard-read; clipboard-write; fullscreen"></iframe>
</body>
</html>`;
}

/**
 * Fetches Sheets as .xlsx, without any Google account: only a Sheet shared with "Anyone with the link" works.
 * `origin` is Google's address; tests use another one.
 */
export function createSheetFetcher({ origin = GOOGLE_ORIGIN, maxBytes, cacheMs = CACHE_MS, timeoutMs = TIMEOUT_MS }) {
  const cache = new Map(); // id -> { at, promise }
  const notShared = () => new SheetError('Google does not let the hub read this Sheet. In Google Sheets choose Share, then "Anyone with the link" as Viewer.');

  async function download(id) {
    const signal = AbortSignal.timeout(timeoutMs);
    let url = new URL(`/spreadsheets/d/${id}/export?format=xlsx`, origin);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await fetch(url, { redirect: "manual", signal });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        url = new URL(location, url);
        // Google answers with a file server; its sign-in page means that the Sheet is private.
        if (url.origin !== origin && !(url.protocol === "https:" && url.hostname.endsWith(".googleusercontent.com"))) throw notShared();
        continue;
      }
      if (!response.ok || !(response.headers.get("content-type") || "").startsWith(XLSX_TYPE)) {
        await response.body?.cancel();
        if (response.status === 429 || response.status >= 500) throw new SheetError(`Google Sheets answered HTTP ${response.status}. Try again in a moment.`);
        throw notShared();
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new SheetError(`This Sheet is too large for the hub to read (limit ${Math.floor(maxBytes / 1024 / 1024)} MB)`);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }
    throw new SheetError("Google Sheets could not be reached. Try again in a moment.");
  }

  /** The Sheet as it is now, at most `cacheMs` old, so an agent reading it in parts does not fetch it every time. */
  return function fetchSheet(sheetUrl) {
    const id = sheetId(sheetUrl);
    for (const [key, entry] of cache) if (Date.now() - entry.at >= cacheMs) cache.delete(key);
    const hit = cache.get(id);
    if (hit) return hit.promise;
    const promise = download(id).catch((error) => {
      cache.delete(id);
      if (error instanceof SheetError) throw error;
      console.warn(`[sheets] fetch failed: ${error.message}`);
      throw new SheetError("Google Sheets could not be reached. Try again in a moment.");
    });
    cache.set(id, { at: Date.now(), promise });
    return promise;
  };
}
