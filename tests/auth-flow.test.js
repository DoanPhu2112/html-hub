import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import net from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const PASSWORD = "correct horse";

let server;
let port;
let baseUrl;
let tempDir;

function allocatePort() {
  return new Promise((resolve) => {
    const listener = net.createServer();
    listener.listen(0, "127.0.0.1", () => {
      const allocated = listener.address().port;
      listener.close(() => resolve(allocated));
    });
  });
}

async function waitForHealthy(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if ((await fetch(`${baseUrl}/api/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("server did not become healthy");
}

async function startServer({ usersJson = [] } = {}) {
  tempDir = await mkdtemp(path.join(tmpdir(), "html-hub-test-"));
  port = await allocatePort();
  const usersFile = path.join(tempDir, "users.json");
  await writeFile(usersFile, JSON.stringify(usersJson, null, 2));
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: path.join(tempDir, "data"),
    UPLOAD_DIR: path.join(tempDir, "uploads"),
    DB_PATH: path.join(tempDir, "data", "html-hub.sqlite"),
    USERS_FILE: usersFile,
    SESSION_TTL_DAYS: "30",
    AUTH_COOKIE_SECURE: "false",
  };
  server = spawn("bun", [path.join(ROOT, "src", "server.js")], { env, cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  baseUrl = `http://127.0.0.1:${port}`;
  await waitForHealthy();
}

function stopServer() {
  if (server) { server.kill("SIGKILL"); server = null; }
}

function cookieFrom(response) {
  const setCookie = response.headers.get("set-cookie") || "";
  const match = setCookie.match(/html_hub_session=([^;]+)/);
  return match ? `html_hub_session=${match[1]}` : "";
}

async function login(name, password = PASSWORD) {
  return fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, password }),
  });
}

async function restartServerWith(usersJson) {
  stopServer();
  await writeFile(path.join(tempDir, "users.json"), JSON.stringify(usersJson, null, 2));
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: path.join(tempDir, "data"),
    UPLOAD_DIR: path.join(tempDir, "uploads"),
    DB_PATH: path.join(tempDir, "data", "html-hub.sqlite"),
    USERS_FILE: path.join(tempDir, "users.json"),
    SESSION_TTL_DAYS: "30",
    AUTH_COOKIE_SECURE: "false",
  };
  server = spawn("bun", [path.join(ROOT, "src", "server.js")], { env, cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  await waitForHealthy();
}

const phuHash = await Bun.password.hash(PASSWORD, { algorithm: "argon2id" });
const alexHash = await Bun.password.hash("another pass", { algorithm: "argon2id" });

afterEach(async () => {
  stopServer();
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe("auth flow", () => {
  beforeEach(async () => {
    await startServer({ usersJson: [
      { name: "Phu", passwordHash: phuHash },
      { name: "Phu Doan", passwordHash: phuHash },
    ] });
  });

  test("unauthenticated /api/slides returns 401 Login required", async () => {
    const response = await fetch(`${baseUrl}/api/slides`);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Login required" });
  });

  test("login with correct password returns 200 and a session cookie", async () => {
    const response = await login("Phu");
    expect(response.status).toBe(200);
    const setCookie = response.headers.get("set-cookie") || "";
    expect(setCookie).toContain("html_hub_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    const payload = await response.json();
    expect(Object.keys(payload.user).sort()).toEqual(["id", "name"]);
    expect(payload.user.name).toBe("Phu");
  });

  test("me returns the same user with the cookie", async () => {
    const response = await login("Phu");
    const cookie = cookieFrom(response);
    const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } });
    expect(me.status).toBe(200);
    const payload = await me.json();
    expect(payload.user.name).toBe("Phu");
  });

  test("login is case-insensitive on name", async () => {
    const response = await login("phu");
    expect(response.status).toBe(200);
    expect((await response.json()).user.name).toBe("Phu");
  });

  test("multi-word names are accepted and match case-insensitively", async () => {
    const r1 = await login("Phu Doan");
    expect(r1.status).toBe(200);
    expect((await r1.json()).user.name).toBe("Phu Doan");

    const r2 = await login("phu doan");
    expect(r2.status).toBe(200);
    expect((await r2.json()).user.name).toBe("Phu Doan");

    const r3 = await login("  PHU   DOAN  ");
    expect(r3.status).toBe(200);
    expect((await r3.json()).user.name).toBe("Phu Doan");
  });

  test("multi-word name does not collide with single-word name", async () => {
    expect((await login("Phu")).status).toBe(200);
    expect((await login("Phu Doan")).status).toBe(200);
  });

  test("login rejects wrong password with 401", async () => {
    const response = await login("Phu", "wrong-password");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Invalid name or password" });
  });

  test("login fails for unseeded user with same generic error", async () => {
    const response = await login("Stranger", PASSWORD);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Invalid name or password" });
  });

  test("listUsers never leaks password or session material", async () => {
    const response = await login("Phu");
    const cookie = cookieFrom(response);
    const users = await fetch(`${baseUrl}/api/users`, { headers: { cookie } });
    expect(users.status).toBe(200);
    const payload = await users.json();
    expect(payload.users.some((u) => u.name === "Phu")).toBe(true);
    expect(payload.users.some((u) => u.name === "Phu Doan")).toBe(true);
    const text = JSON.stringify(payload);
    for (const forbidden of ["passwordHash", "password_hash", "token", "token_hash", "tokenHash"]) {
      expect(text).not.toContain(forbidden);
    }
    for (const u of payload.users) {
      expect(Object.keys(u).sort()).toEqual(["id", "name"]);
    }
  });

  test("logout clears the cookie and kills the session", async () => {
    const response = await login("Phu");
    const cookie = cookieFrom(response);
    expect((await fetch(`${baseUrl}/api/slides`, { headers: { cookie } })).status).toBe(200);
    const logout = await fetch(`${baseUrl}/api/auth/logout`, { method: "POST", headers: { cookie } });
    expect(logout.status).toBe(200);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await logout.json()).toEqual({ ok: true });
    expect((await fetch(`${baseUrl}/api/slides`, { headers: { cookie } })).status).toBe(401);
  });

  test("register endpoint is removed", async () => {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Stranger", password: PASSWORD }),
    });
    expect([401, 404]).toContain(response.status);
  });
});

describe("users.json seeding", () => {
  test("multiple users from file are all loginable", async () => {
    await startServer({
      usersJson: [
        { name: "Phu", passwordHash: phuHash },
        { name: "Alex", passwordHash: alexHash },
      ],
    });
    expect((await login("Phu")).status).toBe(200);
    expect((await login("Alex", "another pass")).status).toBe(200);
  });

  test("multi-word user in users.json can log in", async () => {
    await startServer({
      usersJson: [
        { name: "Phu Doan", passwordHash: phuHash },
      ],
    });
    const response = await login("Phu Doan");
    expect(response.status).toBe(200);
    expect((await response.json()).user.name).toBe("Phu Doan");
  });

  test("users.json entries with extra whitespace are normalized", async () => {
    await startServer({
      usersJson: [
        { name: "  Phu  Doan  ", passwordHash: phuHash },
      ],
    });
    const response = await login("Phu Doan");
    expect(response.status).toBe(200);
    expect((await response.json()).user.name).toBe("Phu Doan");
  });

  test("editing users.json and restarting updates passwords", async () => {
    await startServer({
      usersJson: [
        { name: "Phu", passwordHash: phuHash },
        { name: "Alex", passwordHash: alexHash },
      ],
    });
    expect((await login("Alex", "another pass")).status).toBe(200);
    const newAlexHash = await Bun.password.hash("rotated pass", { algorithm: "argon2id" });
    await restartServerWith([
      { name: "Phu", passwordHash: phuHash },
      { name: "Alex", passwordHash: newAlexHash },
    ]);
    expect((await login("Alex", "another pass")).status).toBe(401);
    expect((await login("Alex", "rotated pass")).status).toBe(200);
  });

  test("missing users.json is non-fatal; server still starts", async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "html-hub-test-"));
    port = await allocatePort();
    server = spawn("bun", [path.join(ROOT, "src", "server.js")], {
      env: {
        ...process.env,
        PORT: String(port),
        DATA_DIR: path.join(tempDir, "data"),
        UPLOAD_DIR: path.join(tempDir, "uploads"),
        DB_PATH: path.join(tempDir, "data", "html-hub.sqlite"),
        USERS_FILE: path.join(tempDir, "nonexistent.json"),
        SESSION_TTL_DAYS: "30",
        AUTH_COOKIE_SECURE: "false",
      },
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealthy();
    expect((await login("Anyone", "anything")).status).toBe(401);
  });
});
