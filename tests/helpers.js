import { spawn } from "node:child_process";
import net from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const ROOT = path.resolve(import.meta.dir, "..");
export const APP_HOST = "hub.test";
export const FILES_HOST = "files.test";
export const AUD = "test-aud-tag";

const subtle = crypto.webcrypto.subtle;

export async function generateSigningKey(kid = crypto.randomUUID()) {
  const pair = await subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = await subtle.exportKey("jwk", pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { ...jwk, kid, alg: "RS256", use: "sig" } };
}

/** Fake Cloudflare Access team domain that serves /cdn-cgi/access/certs. */
export function startCertsServer(initialKeys) {
  const state = { keys: initialKeys, hits: 0 };
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/cdn-cgi/access/certs") return new Response("not found", { status: 404 });
      state.hits += 1;
      return Response.json({ keys: state.keys.map((key) => key.jwk) });
    },
  });
  return {
    teamDomain: `http://127.0.0.1:${server.port}`,
    setKeys(keys) { state.keys = keys; },
    get hits() { return state.hits; },
    stop() { server.stop(true); },
  };
}

export async function signToken(key, claims) {
  const header = { alg: "RS256", kid: key.kid, typ: "JWT" };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode(header)}.${encode(claims)}`;
  const signature = await subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, new TextEncoder().encode(input));
  return `${input}.${Buffer.from(signature).toString("base64url")}`;
}

export function claimsFor(email, teamDomain, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return { aud: [AUD], email, iss: teamDomain, iat: now, nbf: now, exp: now + 3600, sub: crypto.randomUUID(), type: "app", ...overrides };
}

function allocatePort() {
  return new Promise((resolve) => {
    const listener = net.createServer();
    listener.listen(0, "127.0.0.1", () => {
      const allocated = listener.address().port;
      listener.close(() => resolve(allocated));
    });
  });
}

/**
 * Starts src/server.js in a child process with its own temp data dir.
 * Returns helpers bound to that instance.
 */
export async function startApp({ usersJson = [], env = {}, teamDomain, tempDir } = {}) {
  const dir = tempDir || await mkdtemp(path.join(tmpdir(), "html-hub-test-"));
  const port = await allocatePort();
  const usersFile = path.join(dir, "users.json");
  if (usersJson !== null) await writeFile(usersFile, JSON.stringify(usersJson, null, 2));

  const baseEnv = { ...process.env };
  for (const name of ["AUTH_DEV_EMAIL", "CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD", "APP_HOST", "FILES_HOST", "FILES_ORIGIN"]) delete baseEnv[name];
  // A developer's real Claude token must never reach a test server (or its fake CLI).
  for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "AI_ALLOWED_EMAILS", "AI_MODEL", "AI_CLAUDE_BIN", "AI_TIMEOUT_MS"]) delete baseEnv[name];
  const fullEnv = {
    ...baseEnv,
    NODE_ENV: "test",
    PORT: String(port),
    DATA_DIR: path.join(dir, "data"),
    UPLOAD_DIR: path.join(dir, "uploads"),
    DB_PATH: path.join(dir, "data", "html-hub.sqlite"),
    USERS_FILE: usersFile,
    CF_ACCESS_CERTS_MIN_REFRESH_MS: "0",
    ...(teamDomain ? { CF_ACCESS_TEAM_DOMAIN: teamDomain, CF_ACCESS_AUD: AUD, APP_HOST, FILES_HOST } : {}),
    ...env,
  };
  for (const [name, value] of Object.entries(fullEnv)) if (value === undefined) delete fullEnv[name];

  // --no-env-file: a developer's .env (real hostnames/AUD) must not leak into tests.
  const child = spawn("bun", ["--no-env-file", path.join(ROOT, "src", "server.js")], { env: fullEnv, cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));

  const baseUrl = `http://127.0.0.1:${port}`;
  const app = {
    dir,
    baseUrl,
    exited,
    get output() { return output; },
    async stop({ keepDir = false } = {}) {
      child.kill("SIGKILL");
      await exited;
      if (!keepDir) await rm(dir, { recursive: true, force: true });
    },
    /** fetch against this instance with a given Host header and optional token/origin. */
    request(pathname, { host = APP_HOST, token, origin, method = "GET", body, headers = {} } = {}) {
      const finalHeaders = { host, ...headers };
      if (token) finalHeaders["cf-access-jwt-assertion"] = token;
      if (origin) finalHeaders.origin = origin;
      return fetch(`${baseUrl}${pathname}`, { method, body, headers: finalHeaders, redirect: "manual" });
    },
  };

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const code = await Promise.race([exited, Bun.sleep(50).then(() => "running")]);
    if (code !== "running") return { ...app, startFailed: true, exitCode: code };
    try {
      if ((await fetch(`${baseUrl}/api/health`)).ok) return app;
    } catch {}
  }
  await app.stop();
  throw new Error(`server did not become healthy:\n${output}`);
}

export async function uploadFile(app, token, { name, content, title = "Test Deck", categoryId, ownerName } = {}) {
  const form = new FormData();
  form.set("file", new File([content], name));
  form.set("title", title);
  form.set("categoryId", categoryId);
  if (ownerName) form.set("ownerName", ownerName);
  return app.request("/api/slides", { method: "POST", body: form, token, origin: `https://${APP_HOST}` });
}
