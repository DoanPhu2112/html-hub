// Google Sheets as spreadsheets: the hub can fetch a Sheet as .xlsx when it is shared with "Anyone with the link".
// The MCP LOYALTY Excel file uses this. Showing Sheets, Docs and Slides on the hub is in google-files.js.
import { GOOGLE_ORIGIN, googleDownloadUrl, googleEditHelp, googleId, googleKind, notALink, parseGoogleUrl } from "./google-files.js";

export const SHEET = googleKind("GSHEET");
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const TIMEOUT_MS = 30_000;
const CACHE_MS = 15_000;
const MAX_REDIRECTS = 5;

export const NOT_A_SHEET = notALink([SHEET]);
export const sheetEditHelp = (sheetUrl) => googleEditHelp(SHEET, sheetUrl);
export const sheetDownloadUrl = (sheetUrl) => googleDownloadUrl(SHEET, sheetUrl);
/** The clean link of a Google Sheet, keeping the tab it points at, or null when it is not one. */
export const parseSheetUrl = (value) => parseGoogleUrl(value, [SHEET])?.url ?? null;

/** The Sheet could not be fetched; the message is safe to show. */
export class SheetError extends Error {}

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
    const id = googleId(sheetUrl);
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
