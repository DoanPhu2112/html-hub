// SSRF-safe HTTP(S) fetch for the AI web research tools (src/ai-web/mcp-server.js).
// Every request and every redirect hop is checked: http/https only, default ports only, no
// credentials in the URL, no "localhost", and every DNS answer must be a public address.
// The connection is pinned to the address that was checked (no second DNS lookup, so a rebinding
// domain cannot swap in 127.0.0.1 or 169.254.169.254); TLS still verifies the certificate against
// the hostname (servername), with Node's default certificate validation.
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";

export class WebFetchError extends Error {}

const DEFAULTS = { maxBytes: 2 * 1024 * 1024, timeoutMs: 10_000, maxRedirects: 3 };
const USER_AGENT = "Mozilla/5.0 (compatible; html-hub-research/1.0)";

function ipv4Parts(ip) {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

function blockedV4([a, b]) {
  return a === 0 || a === 10 || a === 127 || a >= 224 // this-network, private, loopback, multicast/reserved
    || (a === 169 && b === 254) // link-local, cloud metadata
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) // CGNAT
    || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)); // IETF / benchmarking
}

/** True for any address a research fetch must not reach (anything that is not a public unicast address). */
export function isBlockedAddress(ip) {
  const address = String(ip || "").replace(/^\[|\]$/g, "").split("%")[0];
  const kind = isIP(address);
  if (kind === 4) return blockedV4(ipv4Parts(address));
  if (kind !== 6) return true;
  const lower = address.toLowerCase();
  // IPv4-mapped (::ffff:a.b.c.d or ::ffff:hhhh:hhhh): judge the embedded IPv4 address.
  const mapped = lower.match(/^::ffff:(?:0:)?(.+)$/);
  if (mapped) {
    if (ipv4Parts(mapped[1])) return blockedV4(ipv4Parts(mapped[1]));
    const hex = mapped[1].split(":");
    if (hex.length === 2 && hex.every((h) => /^[0-9a-f]{1,4}$/.test(h))) {
      const [hi, lo] = hex.map((h) => parseInt(h, 16));
      return blockedV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
    }
    return true;
  }
  if (lower === "::" || lower === "::1") return true;
  const first = parseInt(lower.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (/^2001:0{0,4}:/.test(lower)) return true; // Teredo 2001::/32
  if (lower.startsWith("64:ff9b:") || lower.startsWith("2002:") || lower.startsWith("2001:db8:")) return true; // NAT64, 6to4, docs
  return /^::/.test(lower); // other IPv4-compatible / reserved forms
}

async function defaultResolve(hostname) {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => answer.address);
}

/** A dns.lookup replacement that only ever returns the vetted address (and never a blocked one). */
export function pinnedLookup(address, family, allowed = false) {
  return (hostname, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    if (!allowed && isBlockedAddress(address)) return done(new WebFetchError("Address blocked (not a public address)"));
    if (options?.all) return done(null, [{ address, family }]);
    return done(null, address, family);
  };
}

/** GET over node:http(s), connected to the pinned address. Resolves a web Response. */
function pinnedRequest(href, { address, family, allowed, signal, headers, ca }) {
  return new Promise((resolve, reject) => {
    const url = new URL(href);
    const secure = url.protocol === "https:";
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const request = (secure ? https : http).request({
      host, // kept for TLS identity checks; the socket itself goes to `lookup`'s address
      port: url.port || (secure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers: { ...headers, host: url.host },
      lookup: pinnedLookup(address, family, allowed),
      ...(secure ? { servername: isIP(host) ? undefined : host, ...(ca ? { ca } : {}) } : {}),
      agent: false,
      signal,
    }, (response) => {
      const out = new Headers();
      for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) out.set(name, Array.isArray(value) ? value.join(", ") : String(value));
      const empty = [204, 205, 304].includes(response.statusCode);
      if (empty) response.resume();
      resolve(new Response(empty ? null : Readable.toWeb(response), { status: response.statusCode, headers: out }));
    });
    request.on("error", reject);
    request.end();
  });
}

/** Throws WebFetchError unless `url` may be requested. Returns { url, address, family, allowed }. */
async function checkUrl(raw, { resolve, allow }) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new WebFetchError("Not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WebFetchError("Only http and https URLs are allowed");
  if (url.username || url.password) throw new WebFetchError("URLs with credentials are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  // Test-only escape hatch: a constructor option, never reachable from the environment.
  const allowed = Boolean(allow?.(host, url.port));
  if (!allowed && url.port && url.port !== "80" && url.port !== "443") throw new WebFetchError("Only the standard web ports are allowed");
  if (!allowed && (host === "localhost" || host.endsWith(".localhost") || !host)) throw new WebFetchError("Address blocked");
  let addresses;
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = await resolve(host);
    } catch {
      throw new WebFetchError(`Cannot resolve ${host}`);
    }
  }
  if (!addresses?.length) throw new WebFetchError(`Cannot resolve ${host}`);
  if (!allowed && addresses.some(isBlockedAddress)) throw new WebFetchError("Address blocked (not a public address)");
  return { url, address: addresses[0], family: isIP(addresses[0]) === 6 ? 6 : 4, allowed };
}

async function readCapped(response, maxBytes, signal) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new WebFetchError("Response too large");
  if (!response.body) return new Uint8Array(0);
  const chunks = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    if (signal.aborted) throw new WebFetchError("Request timed out");
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      reader.cancel().catch(() => {});
      throw new WebFetchError("Response too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/**
 * GET `url` following at most `maxRedirects` redirects, each hop re-checked.
 * → { url (final), status, contentType, headers, bytes }. Throws WebFetchError.
 * Options: resolve(host) → [ip], maxBytes, timeoutMs, maxRedirects, headersOnly (the body is not
 * read, bytes is empty); tests only: fetchImpl, allow(host, port), ca.
 */
export async function safeFetch(url, options = {}) {
  const { resolve = defaultResolve, fetchImpl = null, allow = null, ca = null } = options;
  const maxBytes = options.maxBytes ?? DEFAULTS.maxBytes;
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const maxRedirects = options.maxRedirects ?? DEFAULTS.maxRedirects;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = url;
    for (let hop = 0; ; hop += 1) {
      const { url: checked, address, family, allowed } = await checkUrl(current, { resolve, allow });
      const headers = { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,image/*;q=0.9,*/*;q=0.5" };
      let response;
      try {
        response = fetchImpl
          // Injected transport (unit tests): gets the pinned address it must connect to.
          ? await fetchImpl(checked.href, { redirect: "manual", signal: controller.signal, headers, pinned: { address, family } })
          : await pinnedRequest(checked.href, { address, family, allowed, signal: controller.signal, headers, ca });
      } catch (error) {
        if (controller.signal.aborted) throw new WebFetchError("Request timed out");
        throw new WebFetchError(`Request failed: ${error?.message || error}`);
      }
      if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
        response.body?.cancel?.().catch(() => {});
        if (hop >= maxRedirects) throw new WebFetchError("Too many redirects");
        current = new URL(response.headers.get("location"), checked.href).href;
        continue;
      }
      let bytes = new Uint8Array(0);
      if (options.headersOnly) response.body?.cancel?.().catch(() => {});
      else bytes = await readCapped(response, maxBytes, controller.signal);
      return { url: checked.href, status: response.status, contentType: response.headers.get("content-type") || "", headers: response.headers, bytes };
    }
  } catch (error) {
    if (error instanceof WebFetchError) throw error;
    if (controller.signal.aborted) throw new WebFetchError("Request timed out");
    throw new WebFetchError(String(error?.message || error));
  } finally {
    clearTimeout(timer);
  }
}
