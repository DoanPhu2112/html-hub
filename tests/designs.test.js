import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { APP_HOST, claimsFor, generateSigningKey, signToken, startApp, startCertsServer, startFakePenpot } from "./helpers.js";

const USERS = [
  { name: "Phu Doan", emails: ["phu@example.com", "phu@work.example.com"] },
  { name: "Alex", emails: ["alex@example.com"] },
  { name: "Former Member" },
];
const ORIGIN = `https://${APP_HOST}`;
const PENPOT_HOST = "design.test";

let key;
let certs;
let penpot;
let app;
let phu;
let alex;

beforeAll(async () => {
  key = await generateSigningKey("key-1");
  certs = startCertsServer([key]);
});
afterAll(() => certs.stop());
beforeEach(() => {
  penpot = startFakePenpot();
});
afterEach(async () => {
  if (app) await app.stop();
  app = null;
  penpot.stop();
});

function penpotEnv(overrides = {}) {
  return {
    PENPOT_HOST,
    PENPOT_PUBLIC_URI: `https://${PENPOT_HOST}`,
    PENPOT_INTERNAL_URI: penpot.baseUrl,
    PENPOT_ACCESS_TOKEN: penpot.state.token,
    PENPOT_TEAM_ID: penpot.state.teamId,
    PENPOT_TIMEOUT_MS: "1000",
    ...overrides,
  };
}

async function start(env = penpotEnv()) {
  app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain, env });
  phu = await signToken(key, claimsFor("phu@example.com", certs.teamDomain));
  alex = await signToken(key, claimsFor("alex@example.com", certs.teamDomain));
}

function api(method, pathname, body, { token = phu, origin = ORIGIN, host } = {}) {
  return app.request(pathname, {
    method, token, origin, host,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function me() {
  const response = await api("GET", "/api/auth/me");
  expect(response.status).toBe(200);
  return await response.json();
}

describe("design configuration", () => {
  test("starts without PENPOT_* and /api/auth/me has designsEnabled false", async () => {
    await start({});
    expect((await me()).designsEnabled).toBe(false);
  });

  test("with PENPOT_* pointing at the fake Penpot, designsEnabled is true", async () => {
    await start();
    expect((await me()).designsEnabled).toBe(true);
  });

  test("PENPOT_HOST set but token missing: designsEnabled false, server starts, log names the missing variable", async () => {
    await start(penpotEnv({ PENPOT_ACCESS_TOKEN: undefined }));
    expect((await me()).designsEnabled).toBe(false);
    expect(app.output).toContain("PENPOT_ACCESS_TOKEN");
  });

  test("the token never appears in /api/auth/me or the startup log", async () => {
    await start();
    const text = JSON.stringify(await me());
    expect(text).not.toContain(penpot.state.token);
    expect(app.output).not.toContain(penpot.state.token);
  });
});
