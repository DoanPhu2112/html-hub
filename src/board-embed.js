// Decides how the Board page can show a website's content: a frame, a GitLab runners card, or not at
// all. Browsers do not tell a page that a frame was refused, so the hub reads the site's headers first.
import { lookup } from "node:dns/promises";
import { safeFetch } from "./ai-web/net.js";
import { parseRunnersPath } from "./gitlab-runners.js";

/**
 * IPv4 answers when there are any: networks with NAT64 add 64:ff9b:: answers for public sites, which
 * safeFetch refuses. It still checks and pins whatever is returned here.
 */
async function resolvePreferV4(hostname) {
  const answers = await lookup(hostname, { all: true });
  const v4 = answers.filter((answer) => answer.family === 4);
  return (v4.length ? v4 : answers).map((answer) => answer.address);
}

/** Whether one CSP frame-ancestors source allows `hub` (a URL). 'self' and 'none' never do. */
function sourceAllows(source, hub) {
  if (source === "*") return true;
  if (/^[a-z][a-z0-9+.-]*:$/i.test(source)) return source.toLowerCase() === hub.protocol;
  const match = source.toLowerCase().match(/^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*\.)?([a-z0-9.-]+)(?::(\d+|\*))?(?:\/.*)?$/);
  if (!match) return false;
  const [, scheme, wildcard, host, port] = match;
  if (scheme && `${scheme}:` !== hub.protocol && !(scheme === "http" && hub.protocol === "https:")) return false;
  if (wildcard ? !hub.hostname.endsWith(`.${host}`) : hub.hostname !== host) return false;
  const hubPort = hub.port || (hub.protocol === "https:" ? "443" : "80");
  return port === "*" || hubPort === (port || (hub.protocol === "https:" ? "443" : "80"));
}

/** Whether a page with these response headers may be framed by `hubOrigin`. */
export function allowsFraming(headers, hubOrigin) {
  const hub = new URL(hubOrigin);
  // Several policies (comma-separated) all apply; frame-ancestors replaces X-Frame-Options.
  const ancestors = (headers.get("content-security-policy") || "").split(",")
    .flatMap((policy) => policy.split(";"))
    .map((directive) => directive.trim().split(/\s+/))
    .filter(([name]) => name.toLowerCase() === "frame-ancestors");
  if (ancestors.length) return ancestors.every(([, ...sources]) => sources.some((source) => sourceAllows(source, hub)));
  const options = (headers.get("x-frame-options") || "").toLowerCase().split(",").map((value) => value.trim());
  return !options.includes("deny") && !options.includes("sameorigin");
}

/**
 * → { kind: "gitlab-runners" }
 *   { kind: "blocked", reason: "headers" | "gitlab_not_configured" }
 *   { kind: "frame", url, checked }   checked: false when the hub may not or cannot look at the site
 *                                     itself (private addresses, other ports, network errors)
 * Null when `raw` is not an http(s) address.
 */
export async function checkEmbed(raw, { gitlab = null, hubOrigin, fetchPage = safeFetch }) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (gitlab?.match(url.href)) return { kind: "gitlab-runners" };
  if (!gitlab && url.pathname.startsWith("/groups/") && parseRunnersPath(url.pathname)) return { kind: "blocked", reason: "gitlab_not_configured" };
  let page;
  try {
    page = await fetchPage(url.href, { resolve: resolvePreferV4, headersOnly: true, timeoutMs: 8000, maxRedirects: 5 });
  } catch {
    return { kind: "frame", url: url.href, checked: false };
  }
  if (!allowsFraming(page.headers, hubOrigin)) return { kind: "blocked", reason: "headers" };
  // An https hub cannot frame http: use the https address when the site redirects there anyway.
  const upgraded = url.protocol === "http:" && page.url.startsWith("https:");
  return { kind: "frame", url: upgraded ? page.url : url.href, checked: true };
}
