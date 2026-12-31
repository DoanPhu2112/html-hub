import { spawn } from "node:child_process";
import net from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { isZipBytes, readZipEntries } from "../src/figma/zip.js";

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

/**
 * In-memory stand-in for Penpot's RPC API (the commands src/penpot-client.js uses), with the
 * request/response shapes of Penpot 2.19.5 checked against a real instance (spike results doc):
 * POST /api/rpc/command/<name>, JSON bodies, and Server-Sent Events for export-binfile /
 * import-binfile whose data is Transit-encoded JSON ("~#uri", "~:file-ids", "~u<uuid>").
 */
export function startFakePenpot({ token = "fake-penpot-token", teamId = crypto.randomUUID() } = {}) {
  const state = {
    token,
    teamId,
    projects: new Map(),
    files: new Map(),
    members: [{ id: crypto.randomUUID(), email: "service@hub.test", role: "owner" }],
    profiles: new Map(), // email -> profile id: people who have signed in to Penpot at least once
    assets: new Map(),
    calls: [],
    exports: 0,
  };
  let failures = [];
  const sse = (events) => new Response(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream;charset=UTF-8" },
  });
  const rejected = (code) => Response.json({ type: "validation", code }, { status: 400 });

  const commands = {
    "create-project": ({ teamId: team, name }) => {
      if (team !== state.teamId) return rejected("object-not-found");
      const project = { id: crypto.randomUUID(), teamId: team, name };
      state.projects.set(project.id, project);
      return Response.json(project);
    },
    "create-file": ({ projectId, name }) => {
      if (!state.projects.has(projectId)) return rejected("object-not-found");
      const file = { id: crypto.randomUUID(), projectId, name, revn: 0, payload: `empty:${name}` };
      state.files.set(file.id, file);
      return Response.json({ id: file.id, projectId, name, revn: 0 });
    },
    "get-file-stats": ({ id }) => {
      const file = state.files.get(id);
      return file ? Response.json({ revn: file.revn, vern: 0, objects: 1 }) : rejected("object-not-found");
    },
    "rename-file": ({ id, name }) => {
      const file = state.files.get(id);
      if (!file) return rejected("object-not-found");
      file.name = name; // like Penpot, renaming does not change revn
      return Response.json({ id, name });
    },
    "export-binfile": ({ fileId }) => {
      const file = state.files.get(fileId);
      if (!file) return rejected("object-not-found");
      // Like a real export, two exports of an unchanged file are not byte-identical.
      state.exports += 1;
      const assetId = crypto.randomUUID();
      state.assets.set(assetId, new TextEncoder().encode(JSON.stringify({ name: file.name, payload: file.payload, revn: file.revn, exportNo: state.exports })));
      return sse([["progress", { "~:section": "~:export" }], ["end", { "~#uri": `${server.url.origin}/assets/by-id/${assetId}` }]]);
    },
    "import-binfile": async (_params, request) => {
      const form = await request.formData();
      const projectId = form.get("project-id");
      const upload = form.get("file");
      if (!state.projects.has(projectId) || !upload) return rejected("object-not-found");
      const rawBytes = new Uint8Array(await upload.arrayBuffer());
      let parsed;
      if (isZipBytes(rawBytes)) {
        try {
          const entries = readZipEntries(rawBytes);
          const manifest = JSON.parse(new TextDecoder().decode(entries.get("manifest.json")));
          parsed = { name: manifest.files?.[0]?.name || "Imported", payload: "zip-binfile" };
        } catch {
          return Response.json({ type: "internal", code: "unexpected" }, { status: 500 });
        }
      } else {
        try {
          parsed = JSON.parse(new TextDecoder().decode(rawBytes));
        } catch {
          // Penpot answers an unreadable manifest with HTTP 500 before the stream starts.
          return Response.json({ type: "internal", code: "unexpected" }, { status: 500 });
        }
      }
      if (parsed.payload === "__stream_error__") return sse([["error", { "~:type": "~:validation", "~:code": "~:invalid-binfile" }]]);
      // Penpot ignores the `name` field for these files: the import keeps the exported name.
      const file = { id: crypto.randomUUID(), projectId, name: parsed.name, revn: 0, payload: parsed.payload };
      state.files.set(file.id, file);
      return sse([["progress", { "~:section": "~:import" }], ["end", { "~:file-ids": [`~u${file.id}`], "~:resolution": {} }]]);
    },
    "move-files": ({ ids, projectId }) => {
      if (!state.projects.has(projectId) || !ids.every((id) => state.files.has(id))) return rejected("object-not-found");
      for (const id of ids) state.files.get(id).projectId = projectId;
      return new Response(null, { status: 204 });
    },
    "get-team-members": ({ teamId: team }) => {
      if (team !== state.teamId) return rejected("object-not-found");
      return Response.json(state.members.map((member) => ({ id: member.id, email: member.email, isOwner: member.role === "owner", isAdmin: member.role === "admin", canEdit: member.role !== "viewer" })));
    },
    "create-team-invitations": ({ teamId: team, emails, role }) => {
      if (team !== state.teamId) return rejected("object-not-found");
      // Email verification is disabled: existing profiles are added at once, others only get an invitation.
      let pending = 0;
      for (const email of emails) {
        const profileId = state.profiles.get(email);
        if (!profileId) pending += 1;
        else if (!state.members.some((member) => member.id === profileId)) state.members.push({ id: profileId, email, role });
      }
      return Response.json({ total: pending, invitations: [] });
    },
    "delete-team-member": ({ teamId: team, memberId }) => {
      if (team !== state.teamId) return rejected("object-not-found");
      state.members = state.members.filter((member) => member.id !== memberId);
      return new Response(null, { status: 204 });
    },
  };

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const asset = url.pathname.match(/^\/assets\/by-id\/([^/]+)$/);
      if (asset && request.method === "GET") {
        const bytes = state.assets.get(asset[1]);
        return bytes ? new Response(bytes, { headers: { "content-type": "application/zip" } }) : new Response("not found", { status: 404 });
      }
      const match = url.pathname.match(/^\/api\/rpc\/command\/([a-z-]+)$/);
      if (!match || request.method !== "POST" || !commands[match[1]]) return new Response("not found", { status: 404 });
      const auth = request.headers.get("authorization");
      const isMultipart = (request.headers.get("content-type") || "").startsWith("multipart/form-data");
      const params = isMultipart ? {} : await request.json().catch(() => ({}));
      state.calls.push({ name: match[1], params, auth, url: request.url });
      const failure = failures.shift();
      if (failure === "timeout") {
        await Bun.sleep(5000);
        return new Response("late", { status: 504 });
      }
      if (typeof failure === "number") return Response.json({ type: "internal", code: "fake-failure" }, { status: failure });
      if (auth !== `Token ${state.token}`) return Response.json({ type: "authentication", code: "authentication-required" }, { status: 401 });
      return await commands[match[1]](params, request);
    },
  });

  return {
    baseUrl: server.url.origin,
    state,
    /** The next RPC call fails: an HTTP status, or "timeout" (answers after 5 s). Calls queue up. */
    failNext(failure) { failures.push(failure); },
    /** Someone edited the file in Penpot. */
    bumpRevision(fileId, payload) {
      const file = state.files.get(fileId);
      file.revn += 1;
      file.payload = payload ?? `${file.payload}+edit${file.revn}`;
    },
    /** A person signed in to Penpot (OIDC) for the first time: their profile now exists. */
    addProfile(email) {
      const id = crypto.randomUUID();
      state.profiles.set(email, id);
      return id;
    },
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
  // Same for a developer's real Penpot settings.
  for (const name of Object.keys(baseEnv)) if (name.startsWith("PENPOT_")) delete baseEnv[name];
  // The same for a real GitLab token.
  for (const name of ["GITLAB_URL", "GITLAB_TOKEN"]) delete baseEnv[name];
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
