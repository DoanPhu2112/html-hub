import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import { createMcpOAuth, initMcpSchema, isValidRedirectUri } from "../src/mcp/oauth.js";

function setup() {
  const db = new Database(":memory:");
  initMcpSchema(db);
  let clock = 1_700_000_000_000;
  const users = new Map([
    ["u1", { id: "u1", name: "Alice", emails: ["alice@example.com"] }],
    ["u2", { id: "u2", name: "Bob", emails: ["bob@example.com"] }],
  ]);
  const oauth = createMcpOAuth({
    db,
    publicOrigin: "https://hub.example.com",
    getUserById: (id) => users.get(id) || null,
    now: () => clock,
  });
  return { db, oauth, users, advance: (ms) => { clock += ms; } };
}

function makePkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

describe("MCP OAuth 2.1 + PAT", () => {
  test("discovery metadata documents expose expected RFC 9728 and RFC 8414 fields", async () => {
    const { oauth } = setup();
    const prm = await oauth.handleProtectedResourceMetadata().json();
    expect(prm).toEqual({
      resource: "https://hub.example.com/mcp",
      authorization_servers: ["https://hub.example.com"],
      bearer_methods_supported: ["header"],
    });
    const asm = await oauth.handleAuthorizationServerMetadata().json();
    expect(asm.issuer).toBe("https://hub.example.com");
    expect(asm.authorization_endpoint).toBe("https://hub.example.com/oauth/authorize");
    expect(asm.token_endpoint).toBe("https://hub.example.com/oauth/token");
    expect(asm.registration_endpoint).toBe("https://hub.example.com/oauth/register");
    expect(asm.code_challenge_methods_supported).toEqual(["S256"]);
  });

  test("validates redirect URIs strictly", () => {
    expect(isValidRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(true);
    expect(isValidRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isValidRedirectUri("http://localhost:8765/callback")).toBe(true);
    expect(isValidRedirectUri("http://127.0.0.1:4000/cb")).toBe(true);
    expect(isValidRedirectUri("http://evil.example.com/cb")).toBe(false);
    expect(isValidRedirectUri("javascript:alert(1)")).toBe(false);
    expect(isValidRedirectUri("https://claude.ai/cb#frag")).toBe(false);
  });

  test("full DCR → authorize (CSRF) → PKCE S256 token → bearer auth → refresh rotation", async () => {
    const { oauth, users, advance } = setup();
    const alice = users.get("u1");

    // 1. Register client
    const regRes = await oauth.handleRegister(new Request("https://hub.example.com/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/cb"] }),
    }));
    expect(regRes.status).toBe(201);
    const client = await regRes.json();
    expect(client.client_id).toMatch(/^mcp_/);

    // 2. GET /oauth/authorize renders consent HTML + CSRF cookie
    const { verifier, challenge } = makePkce();
    const authUrl = new URL("https://hub.example.com/oauth/authorize");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", "https://chatgpt.com/cb");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("state", "st-123");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const getRes = oauth.handleAuthorizeGet(new Request(authUrl), authUrl, alice);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-security-policy")).toContain("form-action 'self' https://chatgpt.com");
    const html = await getRes.text();
    expect(html).toContain("ChatGPT");
    expect(html).toContain("alice@example.com");
    const csrfInput = html.match(/name="csrf" value="([^"]+)"/)[1];
    expect(csrfInput).toBeTruthy();

    // 3. POST with forged/wrong CSRF or wrong user is rejected
    const badPost = await oauth.handleAuthorizePost(new Request("https://hub.example.com/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: "https://chatgpt.com/cb",
        response_type: "code",
        state: "st-123",
        code_challenge: challenge,
        code_challenge_method: "S256",
        csrf: "forged-token",
        decision: "approve",
      }),
    }), alice);
    expect(badPost.status).toBe(403);

    const wrongUserPost = await oauth.handleAuthorizePost(new Request("https://hub.example.com/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: "https://chatgpt.com/cb",
        response_type: "code",
        state: "st-123",
        code_challenge: challenge,
        code_challenge_method: "S256",
        csrf: csrfInput,
        decision: "approve",
      }),
    }), users.get("u2"));
    expect(wrongUserPost.status).toBe(403);

    // 4. POST approve redirects with code, state, and iss
    const approveRes = await oauth.handleAuthorizePost(new Request("https://hub.example.com/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: "https://chatgpt.com/cb",
        response_type: "code",
        state: "st-123",
        code_challenge: challenge,
        code_challenge_method: "S256",
        csrf: csrfInput,
        decision: "approve",
      }),
    }), alice);
    expect(approveRes.status).toBe(302);
    const redirect = new URL(approveRes.headers.get("location"));
    expect(redirect.origin + redirect.pathname).toBe("https://chatgpt.com/cb");
    expect(redirect.searchParams.get("state")).toBe("st-123");
    expect(redirect.searchParams.get("iss")).toBe("https://hub.example.com");
    const code = redirect.searchParams.get("code");
    expect(code).toBeTruthy();

    // 5. Wrong PKCE verifier fails (and does NOT consume the code)
    const badVerifier = await oauth.handleToken(new Request("https://hub.example.com/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: client.client_id,
        redirect_uri: "https://chatgpt.com/cb",
        code_verifier: "wrong-verifier-value",
      }),
    }));
    expect(badVerifier.status).toBe(400);

    // 6. Correct PKCE verifier succeeds
    const tokRes = await oauth.handleToken(new Request("https://hub.example.com/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: client.client_id,
        redirect_uri: "https://chatgpt.com/cb",
        code_verifier: verifier,
      }),
    }));
    expect(tokRes.status).toBe(200);
    const tokens = await tokRes.json();
    expect(tokens.access_token).toMatch(/^hh_mcpa_/);
    expect(tokens.refresh_token).toMatch(/^hh_mcpr_/);

    // 7. Reusing the same authorization code fails
    const replay = await oauth.handleToken(new Request("https://hub.example.com/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: client.client_id,
        redirect_uri: "https://chatgpt.com/cb",
        code_verifier: verifier,
      }),
    }));
    expect(replay.status).toBe(400);

    // 8. Bearer token authenticates Alice
    const authed = oauth.authenticateBearer(new Request("https://hub.example.com/mcp", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }));
    expect(authed.ok).toBe(true);
    expect(authed.user.id).toBe("u1");

    // 9. Expired access token fails with 401 + WWW-Authenticate
    advance(25 * 60 * 60 * 1000);
    const expired = oauth.authenticateBearer(new Request("https://hub.example.com/mcp", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }));
    expect(expired.ok).toBe(false);
    expect(expired.response.status).toBe(401);
    expect(expired.response.headers.get("www-authenticate")).toContain("resource_metadata=");

    // 10. Refresh token rotates access + refresh tokens
    const refRes = await oauth.handleToken(new Request("https://hub.example.com/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: client.client_id,
      }),
    }));
    expect(refRes.status).toBe(200);
    const rotated = await refRes.json();
    expect(rotated.access_token).not.toBe(tokens.access_token);
    expect(oauth.authenticateBearer(new Request("https://hub.example.com/mcp", {
      headers: { authorization: `Bearer ${rotated.access_token}` },
    })).ok).toBe(true);
  });

  test("personal access tokens: create, authenticate, list, and per-user revocation isolation", () => {
    const { oauth, db } = setup();
    const created = oauth.createPersonalToken("u1", "My Laptop");
    expect(created.token).toMatch(/^hh_mcp_/);

    // Raw token is never stored in DB
    const stored = db.query("SELECT token_hash FROM mcp_tokens WHERE id = $id").get({ $id: created.id });
    expect(stored.token_hash).not.toBe(created.token);

    // Works for Bearer auth
    const auth = oauth.authenticateBearer(new Request("https://hub.example.com/mcp", {
      headers: { authorization: `Bearer ${created.token}` },
    }));
    expect(auth.ok).toBe(true);
    expect(auth.user.id).toBe("u1");

    // Bob cannot revoke Alice's token
    expect(oauth.revokePersonalToken("u2", created.id)).toBe(false);
    expect(oauth.listPersonalTokens("u1")).toHaveLength(1);

    // Alice can revoke her own token
    expect(oauth.revokePersonalToken("u1", created.id)).toBe(true);
    expect(oauth.listPersonalTokens("u1")).toHaveLength(0);
    const after = oauth.authenticateBearer(new Request("https://hub.example.com/mcp", {
      headers: { authorization: `Bearer ${created.token}` },
    }));
    expect(after.ok).toBe(false);
    expect(after.response.status).toBe(401);
  });
});
