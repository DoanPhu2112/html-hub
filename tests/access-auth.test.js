import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { APP_HOST, AUD, FILES_HOST, claimsFor, generateSigningKey, signToken, startApp, startCertsServer } from "./helpers.js";

const USERS = [
  { name: "Phu Doan", email: "Phu@Example.com" },
  { name: "Alex", email: "alex@example.com" },
  { name: "No Email" },
];
const APP_ORIGIN = `https://${APP_HOST}`;

let key;
let certs;
let app;

beforeAll(async () => {
  key = await generateSigningKey("key-1");
  certs = startCertsServer([key]);
});

afterAll(() => certs.stop());

afterEach(async () => {
  if (app) await app.stop();
  app = null;
  certs.setKeys([key]);
});

const tokenFor = (email, overrides) => signToken(key, claimsFor(email, certs.teamDomain, overrides));

describe("Cloudflare Access token verification", () => {
  test("health check needs no auth on any host", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    expect((await app.request("/api/health", { host: "127.0.0.1" })).status).toBe(200);
  });

  test("valid token for a listed email signs the user in (email match is case-insensitive)", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const response = await app.request("/api/auth/me", { token: await tokenFor("phu@example.COM") });
    expect(response.status).toBe(200);
    expect((await response.json()).user).toEqual({ id: expect.any(Number), name: "Phu Doan", email: "phu@example.com" });
  });

  test("missing token is 401", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const response = await app.request("/api/slides");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Login required" });
  });

  test("malformed tokens are 401, not 500", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    for (const token of ["garbage", "a.b.c", "....", `${Buffer.from("{}").toString("base64url")}.x.y`]) {
      expect((await app.request("/api/slides", { token })).status).toBe(401);
    }
  });

  test("token signed by an unknown key with a known kid is 401", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const forger = await generateSigningKey("key-1");
    const forged = await signToken(forger, claimsFor("alex@example.com", certs.teamDomain));
    expect((await app.request("/api/slides", { token: forged })).status).toBe(401);
  });

  test("alg=none token is 401", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = `${encode({ alg: "none", kid: "key-1" })}.${encode(claimsFor("alex@example.com", certs.teamDomain))}.`;
    expect((await app.request("/api/slides", { token })).status).toBe(401);
  });

  test("wrong audience, wrong issuer, expired and not-yet-valid tokens are 401", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const now = Math.floor(Date.now() / 1000);
    const bad = [
      { aud: ["some-other-app"] },
      { iss: "https://evil.cloudflareaccess.com" },
      { exp: now - 3600 },
      { nbf: now + 3600 },
      { email: undefined },
    ];
    for (const overrides of bad) {
      const response = await app.request("/api/slides", { token: await tokenFor("alex@example.com", overrides) });
      expect({ overrides, status: response.status }).toEqual({ overrides, status: 401 });
    }
  });

  test("audience given as a plain string is accepted", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const response = await app.request("/api/slides", { token: await tokenFor("alex@example.com", { aud: AUD }) });
    expect(response.status).toBe(200);
  });

  test("rotated signing keys are picked up", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    expect((await app.request("/api/slides", { token: await tokenFor("alex@example.com") })).status).toBe(200);

    const rotated = await generateSigningKey("key-2");
    certs.setKeys([rotated]);
    const newToken = await signToken(rotated, claimsFor("alex@example.com", certs.teamDomain));
    expect((await app.request("/api/slides", { token: newToken })).status).toBe(200);
  });
});

describe("access list (users.json)", () => {
  test("valid token for an email not on the list is 403 and reports the email", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const token = await tokenFor("stranger@example.com");
    const me = await app.request("/api/auth/me", { token });
    expect(me.status).toBe(403);
    expect(await me.json()).toEqual({ user: null, error: "Your account is not on the access list", email: "stranger@example.com" });
    expect((await app.request("/api/slides", { token })).status).toBe(403);
  });

  test("users without an email can own slides but cannot sign in", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const users = await (await app.request("/api/users", { token: await tokenFor("alex@example.com") })).json();
    expect(users.users.map((user) => user.name).sort()).toEqual(["Alex", "No Email", "Phu Doan"]);
    for (const user of users.users) expect(Object.keys(user).sort()).toEqual(["id", "name"]);
  });

  test("several users without an email can coexist", async () => {
    const usersJson = [...USERS, { name: "Tung" }, { name: "Thuong" }];
    app = await startApp({ usersJson, teamDomain: certs.teamDomain });
    expect(app.startFailed).toBeUndefined();
    const users = await (await app.request("/api/users", { token: await tokenFor("alex@example.com") })).json();
    expect(users.users.map((user) => user.name)).toEqual(expect.arrayContaining(["No Email", "Tung", "Thuong"]));
  });

  test("removing a user from users.json revokes access on restart", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    expect((await app.request("/api/slides", { token: await tokenFor("alex@example.com") })).status).toBe(200);
    const dir = app.dir;
    await app.stop({ keepDir: true });

    app = await startApp({ usersJson: [USERS[0]], teamDomain: certs.teamDomain, tempDir: dir });
    expect((await app.request("/api/slides", { token: await tokenFor("alex@example.com") })).status).toBe(403);
    const users = await (await app.request("/api/users", { token: await tokenFor("phu@example.com") })).json();
    expect(users.users.map((user) => user.name)).toEqual(["Phu Doan"]);
  });

  test("an email can move from one user to another across restarts", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const dir = app.dir;
    await app.stop({ keepDir: true });

    app = await startApp({
      usersJson: [{ name: "Phu Doan", email: "alex@example.com" }, { name: "Alex", email: "phu@example.com" }],
      teamDomain: certs.teamDomain,
      tempDir: dir,
    });
    const me = await (await app.request("/api/auth/me", { token: await tokenFor("alex@example.com") })).json();
    expect(me.user.name).toBe("Phu Doan");
  });

  test("a user can sign in with any of their emails and is the same user", async () => {
    app = await startApp({
      usersJson: [{ name: "Phu Doan", emails: ["phu@gmail.example", "Phu@Work.Example"] }, { name: "Alex", email: "alex@example.com" }],
      teamDomain: certs.teamDomain,
    });
    const personal = await (await app.request("/api/auth/me", { token: await tokenFor("phu@gmail.example") })).json();
    const work = await (await app.request("/api/auth/me", { token: await tokenFor("phu@work.example") })).json();
    expect(personal.user).toEqual({ id: expect.any(Number), name: "Phu Doan", email: "phu@gmail.example" });
    expect(work.user).toEqual({ id: personal.user.id, name: "Phu Doan", email: "phu@work.example" });
    // The old single "email" field still works.
    expect((await app.request("/api/slides", { token: await tokenFor("alex@example.com") })).status).toBe(200);
    // Emails never show up in the users list.
    const users = await (await app.request("/api/users", { token: await tokenFor("phu@work.example") })).json();
    expect(JSON.stringify(users)).not.toContain("@");
  });

  test("email may be given as a string, an array, or both fields", async () => {
    app = await startApp({
      usersJson: [
        { name: "A", email: ["a1@example.com", "a2@example.com"] },
        { name: "B", email: "b1@example.com", emails: ["b2@example.com", "B1@example.com"] },
      ],
      teamDomain: certs.teamDomain,
    });
    for (const [email, name] of [["a1@example.com", "A"], ["a2@example.com", "A"], ["b1@example.com", "B"], ["b2@example.com", "B"]]) {
      const me = await (await app.request("/api/auth/me", { token: await tokenFor(email) })).json();
      expect({ email, name: me.user?.name }).toEqual({ email, name });
    }
  });

  test("removing one of a user's emails revokes only that email", async () => {
    app = await startApp({ usersJson: [{ name: "Phu Doan", emails: ["phu@gmail.example", "phu@work.example"] }], teamDomain: certs.teamDomain });
    const dir = app.dir;
    await app.stop({ keepDir: true });
    app = await startApp({ usersJson: [{ name: "Phu Doan", emails: ["phu@gmail.example"] }], teamDomain: certs.teamDomain, tempDir: dir });
    expect((await app.request("/api/slides", { token: await tokenFor("phu@gmail.example") })).status).toBe(200);
    expect((await app.request("/api/slides", { token: await tokenFor("phu@work.example") })).status).toBe(403);
  });

  test("the same email under two users stops the server, naming both", async () => {
    const started = await startApp({
      usersJson: [{ name: "A", emails: ["x@example.com", "shared@example.com"] }, { name: "B", emails: ["SHARED@example.com"] }],
      teamDomain: certs.teamDomain,
    });
    expect(started.startFailed).toBe(true);
    expect(started.output).toContain('duplicate email "shared@example.com" (used by "A" and "B")');
    await started.stop();
  });

  test("an invalid email in a list stops the server", async () => {
    const started = await startApp({ usersJson: [{ name: "A", emails: ["ok@example.com", "not-an-email"] }], teamDomain: certs.teamDomain });
    expect(started.startFailed).toBe(true);
    expect(started.output).toContain('invalid email "not-an-email" for "A"');
    await started.stop();
  });

  test("databases from before multi-email support keep working without users.json", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const dir = app.dir;
    await app.stop({ keepDir: true });
    // Simulate the old schema: single users.email column, no user_emails table.
    const { Database } = await import("bun:sqlite");
    const old = new Database(`${dir}/data/html-hub.sqlite`);
    old.exec("DROP TABLE user_emails");
    old.close();

    app = await startApp({ usersJson: null, teamDomain: certs.teamDomain, tempDir: dir, env: { USERS_FILE: `${dir}/missing.json` } });
    const me = await (await app.request("/api/auth/me", { token: await tokenFor("phu@example.com") })).json();
    expect(me.user?.name).toBe("Phu Doan");
  });

  test("duplicate emails in users.json stop the server", async () => {
    const started = await startApp({
      usersJson: [{ name: "A", email: "same@example.com" }, { name: "B", email: "SAME@example.com" }],
      teamDomain: certs.teamDomain,
    });
    expect(started.startFailed).toBe(true);
    expect(started.output).toContain("duplicate email");
    await started.stop();
  });
});

describe("request origin and routing", () => {
  test("mutating API calls need a same-origin Origin header", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const token = await tokenFor("alex@example.com");
    const noOrigin = await app.request("/api/slides/anything", { method: "DELETE", token });
    expect(noOrigin.status).toBe(403);
    const foreign = await app.request("/api/slides/anything", { method: "DELETE", token, origin: `https://${FILES_HOST}` });
    expect(foreign.status).toBe(403);
    const evil = await app.request("/api/slides/anything", { method: "DELETE", token, origin: "https://evil.example" });
    expect(evil.status).toBe(403);
    const same = await app.request("/api/slides/anything", { method: "DELETE", token, origin: APP_ORIGIN });
    expect(same.status).toBe(404);
  });

  test("password login endpoints are gone", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const token = await tokenFor("alex@example.com");
    for (const pathname of ["/api/auth/login", "/api/auth/logout", "/api/auth/register"]) {
      const response = await app.request(pathname, { method: "POST", token, origin: APP_ORIGIN });
      expect({ pathname, status: response.status }).toEqual({ pathname, status: 404 });
    }
  });

  test("unknown Host header is 404", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const token = await tokenFor("alex@example.com");
    expect((await app.request("/", { host: "127.0.0.1", token })).status).toBe(404);
    expect((await app.request("/api/slides", { host: "evil.example", token })).status).toBe(404);
  });

  test("app host responses carry anti-framing headers", async () => {
    app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
    const response = await app.request("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("startup configuration", () => {
  test("refuses to start without Cloudflare Access settings", async () => {
    const started = await startApp({ usersJson: USERS });
    expect(started.startFailed).toBe(true);
    expect(started.exitCode).toBe(1);
    expect(started.output).toContain("CF_ACCESS_TEAM_DOMAIN is required");
    await started.stop();
  });

  test("refuses the dev bypass unless NODE_ENV is exactly development or test", async () => {
    for (const nodeEnv of ["production", "", "prod", "production DATA_DIR=/x", "Development"]) {
      const started = await startApp({ usersJson: USERS, env: { NODE_ENV: nodeEnv, AUTH_DEV_EMAIL: "alex@example.com" } });
      expect({ nodeEnv, startFailed: started.startFailed }).toEqual({ nodeEnv, startFailed: true });
      expect(started.output).toContain("AUTH_DEV_EMAIL is only allowed");
      await started.stop();
    }
  });

  test("dev bypass works outside production", async () => {
    app = await startApp({ usersJson: USERS, env: { AUTH_DEV_EMAIL: "alex@example.com" } });
    const response = await app.request("/api/auth/me", { host: "localhost" });
    expect((await response.json()).user.name).toBe("Alex");
  });
});
