#!/usr/bin/env bun
// "hub-web": a minimal stdio MCP server (newline-delimited JSON-RPC 2.0) that the research phase of
// the design AI may use. Spawned by the Claude CLI, one per research run. Every fetch goes through
// the SSRF guard (src/ai-web/net.js). Config comes from env: HUB_WEB_TEMP_DIR (where imported images
// are written), HUB_WEB_MAX_IMAGE_BYTES, HUB_WEB_MAX_IMPORTS.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { findLogoCandidates, pageSummary } from "./extract.js";
import { imageInfo } from "./image-info.js";
import { safeFetch, WebFetchError } from "./net.js";

const PAGE_MAX_BYTES = 2 * 1024 * 1024;
/** Images one research run may import (and the hub keeps from its brief). Chat attachments stay at 4. */
export const WEB_IMPORT_MAX = 6;
const CACHE_TTL_MS = 60 * 60 * 1000;

const TOOLS = [
  {
    name: "find_logo",
    description: "Find candidate logo image URLs on a company's website (home page <img> with 'logo', apple-touch-icon, og:image, icons), best first. Pass the official domain, e.g. agribank.com.vn.",
    inputSchema: { type: "object", properties: { domain: { type: "string", description: "Official domain or home page URL" } }, required: ["domain"], additionalProperties: false },
  },
  {
    name: "fetch_page",
    description: "Fetch a public web page and return its title, headings, main text and CSS colors (about 6 KB at most).",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
  },
  {
    name: "import_image",
    description: "Download a PNG, JPEG, WebP or GIF image (SVG is refused, max 5 MB) so the designer can place it. Returns { tempId, width, height }.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, purpose: { type: "string", description: "e.g. logo, hero photo" } }, required: ["url", "purpose"], additionalProperties: false },
  },
];

/**
 * The server's request handler. `fetchOptions` go to safeFetch (tests pass `allow` here; it is
 * deliberately not configurable from the environment).
 */
export function createHubWebServer({ tempDir, maxImageBytes = 5 * 1024 * 1024, maxImports = WEB_IMPORT_MAX, fetchOptions = {} } = {}) {
  const cache = new Map(); // key → { at, value }
  let imports = 0;
  const cached = async (key, compute) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
    const value = await compute();
    cache.set(key, { at: Date.now(), value });
    return value;
  };
  const fetchText = async (url) => {
    const response = await safeFetch(url, { ...fetchOptions, maxBytes: PAGE_MAX_BYTES });
    if (response.status >= 400) throw new WebFetchError(`HTTP ${response.status}`);
    return { url: response.url, html: new TextDecoder().decode(response.bytes) };
  };

  const tools = {
    async find_logo({ domain }) {
      const raw = String(domain || "").trim();
      if (!raw) throw new WebFetchError("domain is required");
      const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw.replace(/^\/+/, "")}/`;
      return cached(`logo:${url}`, async () => {
        const page = await fetchText(url);
        return { page: page.url, candidates: findLogoCandidates(page.html, page.url) };
      });
    },
    async fetch_page({ url }) {
      return cached(`page:${url}`, async () => {
        const page = await fetchText(String(url || ""));
        return pageSummary(page.html, page.url);
      });
    },
    async import_image({ url, purpose }) {
      if (!tempDir) throw new WebFetchError("Image import is not available");
      if (imports >= maxImports) throw new WebFetchError(`At most ${maxImports} images per research run`);
      // Reserve the slot before awaiting, so parallel calls cannot pass the cap; a failure frees it.
      imports += 1;
      let response;
      let info;
      try {
        response = await safeFetch(String(url || ""), { ...fetchOptions, maxBytes: maxImageBytes });
        if (response.status >= 400) throw new WebFetchError(`HTTP ${response.status}`);
        info = imageInfo(response.bytes);
        if (!info) throw new WebFetchError("Not a PNG, JPEG, WebP or GIF image (SVG is not supported)");
      } catch (error) {
        imports -= 1;
        throw error;
      }
      const tempId = `web_${randomBytes(9).toString("base64url")}`;
      writeFileSync(path.join(tempDir, `${tempId}.${info.ext}`), response.bytes);
      const meta = { tempId, purpose: String(purpose || "").slice(0, 80), source: response.url, ...info };
      writeFileSync(path.join(tempDir, `${tempId}.json`), JSON.stringify(meta));
      return { tempId, width: info.width, height: info.height, mime: info.mime };
    },
  };

  /** One JSON-RPC message in, the response out (null for notifications). */
  async function handle(message) {
    const { id, method, params } = message || {};
    const reply = (result) => (id === undefined || id === null ? null : { jsonrpc: "2.0", id, result });
    const error = (code, text) => (id === undefined || id === null ? null : { jsonrpc: "2.0", id, error: { code, message: text } });
    if (method === "initialize") {
      return reply({
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "hub-web", version: "1.0.0" },
      });
    }
    if (method === "ping") return reply({});
    if (method === "tools/list") return reply({ tools: TOOLS });
    if (method === "tools/call") {
      const tool = tools[params?.name];
      if (!tool) return error(-32602, `Unknown tool ${params?.name}`);
      try {
        const value = await tool(params.arguments || {});
        return reply({ content: [{ type: "text", text: JSON.stringify(value) }] });
      } catch (failure) {
        const text = failure instanceof WebFetchError ? failure.message : "Tool failed";
        return reply({ content: [{ type: "text", text: JSON.stringify({ error: text }) }], isError: true });
      }
    }
    if (typeof method === "string" && method.startsWith("notifications/")) return null;
    return error(-32601, `Method not found: ${method}`);
  }
  return { handle };
}

/** Reads newline-delimited JSON-RPC from stdin and answers on stdout until stdin closes. */
export async function serveStdio(server) {
  const decoder = new TextDecoder();
  let buffer = "";
  const pending = [];
  const answer = async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
      return;
    }
    const response = await server.handle(message);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  };
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      pending.push(answer(buffer.slice(0, newline)));
      buffer = buffer.slice(newline + 1);
    }
  }
  pending.push(answer(buffer));
  await Promise.all(pending);
}

if (import.meta.main) {
  const positive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
  serveStdio(createHubWebServer({
    tempDir: process.env.HUB_WEB_TEMP_DIR || null,
    maxImageBytes: positive(process.env.HUB_WEB_MAX_IMAGE_BYTES, 5 * 1024 * 1024),
    maxImports: positive(process.env.HUB_WEB_MAX_IMPORTS, WEB_IMPORT_MAX),
  }));
}
