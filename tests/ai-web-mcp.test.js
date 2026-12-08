import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Spawns the hub-web MCP server and speaks newline-delimited JSON-RPC over stdio. Pages come from a
// local Bun server on 127.0.0.1, admitted only by the test wrapper's constructor option.

const SERVER = path.resolve(import.meta.dir, "../src/ai-web/mcp-server.js");
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 4, 0, 0, 0, 3, 8, 2, 0, 0, 0, 0, 0, 0]);

let site;
let dir;
let hits = 0;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "hub-web-test-"));
  site = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      hits += 1;
      const { pathname } = new URL(request.url);
      if (pathname === "/") return new Response(`<html><head><title>Bank</title><link rel="icon" href="/favicon.ico"></head><body><h1>Bank App</h1><img class="logo" src="/logo.png" alt="Bank"><style>a{color:#ae1c3f}</style></body></html>`, { headers: { "content-type": "text/html" } });
      if (pathname === "/logo.png") return new Response(PNG, { headers: { "content-type": "image/png" } });
      if (pathname === "/logo.svg") return new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", { headers: { "content-type": "image/svg+xml" } });
      if (pathname === "/moved") return Response.redirect("/", 302);
      return new Response("nope", { status: 404 });
    },
  });
  writeFileSync(path.join(dir, "wrapper.js"), `
import { createHubWebServer, serveStdio } from ${JSON.stringify(SERVER)};
serveStdio(createHubWebServer({ tempDir: process.argv[2], fetchOptions: { allow: (host, port) => host === "127.0.0.1" && port === "${site.port}" } }));
`);
});
afterAll(async () => {
  site.stop(true);
  await rm(dir, { recursive: true, force: true });
});

function spawnServer(cmd, env = {}) {
  const child = Bun.spawn({ cmd, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, ...env } });
  const reader = child.stdout.getReader();
  let buffer = "";
  let nextId = 1;
  const readMessage = async () => {
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        return JSON.parse(line);
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("server closed");
      buffer += new TextDecoder().decode(value);
    }
  };
  const send = (message) => { child.stdin.write(`${JSON.stringify(message)}\n`); child.stdin.flush(); };
  const call = async (method, params) => { const id = nextId++; send({ jsonrpc: "2.0", id, method, params }); return readMessage(); };
  const tool = async (name, args) => {
    const response = await call("tools/call", { name, arguments: args });
    return { isError: Boolean(response.result.isError), data: JSON.parse(response.result.content[0].text) };
  };
  return { child, call, send, tool, close: () => child.kill() };
}

describe("hub-web MCP server", () => {
  test("initialize, tools/list, unknown method", async () => {
    const temp = await mkdtemp(path.join(dir, "run-"));
    const server = spawnServer(["bun", path.join(dir, "wrapper.js"), temp]);
    const init = await server.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "hub-web" }, capabilities: { tools: {} } });
    server.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const list = await server.call("tools/list", {});
    expect(list.result.tools.map((t) => t.name)).toEqual(["find_logo", "fetch_page", "import_image"]);
    for (const t of list.result.tools) expect(t.inputSchema.type).toBe("object");
    expect((await server.call("nope/method", {})).error.code).toBe(-32601);
    server.close();
  });

  test("find_logo, fetch_page and import_image against a local site; results are cached", async () => {
    const temp = await mkdtemp(path.join(dir, "run-"));
    const server = spawnServer(["bun", path.join(dir, "wrapper.js"), temp]);
    const base = `http://127.0.0.1:${site.port}`;
    const logo = await server.tool("find_logo", { domain: `${base}/` });
    expect(logo.isError).toBe(false);
    expect(logo.data.candidates[0]).toMatchObject({ url: `${base}/logo.png`, kind: "img" });
    const before = hits;
    await server.tool("find_logo", { domain: `${base}/` });
    expect(hits).toBe(before); // cached
    const page = await server.tool("fetch_page", { url: `${base}/moved` });
    expect(page.data).toMatchObject({ url: `${base}/`, title: "Bank", headings: ["Bank App"], colors: ["#ae1c3f"] });
    const imported = await server.tool("import_image", { url: `${base}/logo.png`, purpose: "logo" });
    expect(imported.data).toMatchObject({ width: 4, height: 3, mime: "image/png" });
    expect(imported.data.tempId).toMatch(/^web_[A-Za-z0-9_-]+$/);
    const files = readdirSync(temp).sort();
    expect(files).toEqual([`${imported.data.tempId}.json`, `${imported.data.tempId}.png`]);
    expect(JSON.parse(readFileSync(path.join(temp, `${imported.data.tempId}.json`), "utf8"))).toMatchObject({ purpose: "logo", source: `${base}/logo.png` });
    const svg = await server.tool("import_image", { url: `${base}/logo.svg`, purpose: "logo" });
    expect(svg).toMatchObject({ isError: true });
    expect(svg.data.error).toMatch(/PNG, JPEG, WebP or GIF/);
    server.close();
  });

  test("the real entry point (env config only) refuses local addresses", async () => {
    const temp = await mkdtemp(path.join(dir, "run-"));
    const server = spawnServer(["bun", SERVER], { HUB_WEB_TEMP_DIR: temp });
    for (const [name, args] of [["fetch_page", { url: `http://127.0.0.1:${site.port}/` }], ["find_logo", { domain: "localhost" }], ["import_image", { url: "http://169.254.169.254/latest", purpose: "x" }]]) {
      const result = await server.tool(name, args);
      expect(result.isError).toBe(true);
      expect(result.data.error).toMatch(/blocked|ports/i);
    }
    expect(readdirSync(temp)).toEqual([]);
    server.close();
    expect(existsSync(temp)).toBe(true);
  });
});

describe("import cap (M1)", () => {
  test("parallel import_image calls never exceed the cap, and a failed import frees its slot", async () => {
    const { createHubWebServer, WEB_IMPORT_MAX } = await import(SERVER);
    expect(WEB_IMPORT_MAX).toBe(6);
    const temp = await mkdtemp(path.join(dir, "run-"));
    const server = createHubWebServer({ tempDir: temp, fetchOptions: { allow: (host, port) => host === "127.0.0.1" && port === String(site.port) } });
    const base = `http://127.0.0.1:${site.port}`;
    const call = (url) => server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "import_image", arguments: { url, purpose: "logo" } } });
    expect((await call(`${base}/logo.svg`)).result.isError).toBe(true); // failed: slot released
    const results = await Promise.all(Array.from({ length: 7 }, () => call(`${base}/logo.png`)));
    expect(results.filter((r) => !r.result.isError)).toHaveLength(6);
    expect(readdirSync(temp).filter((name) => name.endsWith(".png"))).toHaveLength(6);
  });
});
