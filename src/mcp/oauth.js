// OAuth 2.1 (PKCE S256 + RFC 7591 Dynamic Client Registration + RFC 9728/8414 discovery)
// and Personal Access Tokens (PAT) for the HTML Hub Remote MCP server.
// Only SHA-256 hashes of codes and tokens are persisted in SQLite; raw secrets are never stored or logged.
import crypto from "node:crypto";

const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;       // 24 hours
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;                // 5 minutes
const CSRF_TTL_MS = 10 * 60 * 1000;                    // 10 minutes
const MAX_REDIRECT_URIS = 10;
const MAX_NAME_LEN = 80;
const MAX_PATS_PER_USER = 20;

export function initMcpSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
      client_id TEXT PRIMARY KEY,
      client_name TEXT NOT NULL,
      redirect_uris_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      resource TEXT,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS mcp_tokens (
      id TEXT PRIMARY KEY,
      token_hash TEXT UNIQUE NOT NULL,
      refresh_hash TEXT UNIQUE,
      kind TEXT NOT NULL CHECK(kind IN ('oauth','pat')),
      client_id TEXT,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL,
      expires_at INTEGER,
      refresh_expires_at INTEGER,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_tokens_user ON mcp_tokens(user_id);
  `);
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function pkceS256(verifier) {
  return crypto.createHash("sha256").update(String(verifier)).digest("base64url");
}

function randomSecret(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ""));
  const bufB = Buffer.from(String(b || ""));
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function isValidRedirectUri(value) {
  if (typeof value !== "string" || !value || value.length > 2048) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.hash) return false;
  if (parsed.protocol === "https:") return Boolean(parsed.hostname);
  if (parsed.protocol === "http:") {
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  }
  return false;
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function htmlResponse(html, status = 200, extraHeaders = {}, { formAction = "'self'" } = {}) {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'self' 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
      ...extraHeaders,
    },
  });
}

function errorPage(title, detail, status = 400) {
  return htmlResponse(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} · HTML Hub</title>
  <link rel="stylesheet" href="/theme.css">
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px; box-sizing: border-box; }
    .card { max-width: 440px; width: 100%; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 24px; box-shadow: var(--shadow); }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </main>
</body>
</html>`, status);
}

/**
 * @param {{
 *   db: import("bun:sqlite").Database,
 *   publicOrigin: string | (() => string),
 *   getUserById: (id: string) => { id: string, name: string, emails?: string[] } | null,
 *   now?: () => number,
 * }} deps
 */
export function createMcpOAuth({ db, publicOrigin, getUserById, now = Date.now }) {
  const origin = () => String(typeof publicOrigin === "function" ? publicOrigin() : publicOrigin).replace(/\/+$/, "");
  // Server-side single-use CSRF tokens bound to (userId, clientId, redirectUri, codeChallenge).
  // Unlike a single cookie, multiple tabs/prefetches never clobber each other and strict cookie policies never break consent.
  /** @type {Map<string, { userId: string, clientId: string, redirectUri: string, codeChallenge: string, expiresAt: number }>} */
  const csrfTokens = new Map();

  function pruneCsrf() {
    const currentMs = now();
    for (const [key, entry] of csrfTokens.entries()) {
      if (entry.expiresAt <= currentMs) csrfTokens.delete(key);
    }
  }

  function loadClient(clientId) {
    if (typeof clientId !== "string" || !clientId) return null;
    const row = db.query("SELECT client_id AS clientId, client_name AS clientName, redirect_uris_json AS redirectUrisJson FROM mcp_oauth_clients WHERE client_id = $id")
      .get({ $id: clientId });
    if (!row) return null;
    let redirectUris = [];
    try { redirectUris = JSON.parse(row.redirectUrisJson); } catch {}
    return { clientId: row.clientId, clientName: row.clientName, redirectUris };
  }

  function validateAuthorizeParams({ clientId, redirectUri, responseType, codeChallenge, codeChallengeMethod }) {
    const client = loadClient(clientId);
    if (!client) return { error: "Unknown client_id. Register the client before authorizing." };
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      return { error: "redirect_uri does not match this registered client." };
    }
    if (responseType !== "code") return { error: "Only response_type=code is supported." };
    if (typeof codeChallenge !== "string" || codeChallenge.length < 43 || codeChallenge.length > 128) {
      return { error: "Missing or invalid PKCE code_challenge." };
    }
    if (codeChallengeMethod !== "S256") return { error: "Only PKCE code_challenge_method=S256 is supported." };
    return { client };
  }

  function buildRedirect(redirectUri, params) {
    const target = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") target.searchParams.set(key, String(value));
    }
    return target.toString();
  }

  function unauthorizedResponse(errorDesc) {
    const meta = `${origin()}/.well-known/oauth-protected-resource`;
    const parts = [`Bearer resource_metadata="${meta}"`];
    if (errorDesc) parts.push(`error="invalid_token"`, `error_description="${String(errorDesc).replace(/"/g, "'")}"`);
    return jsonResponse({ error: "unauthorized", error_description: errorDesc || "Authentication required" }, 401, {
      "www-authenticate": parts.join(", "),
    });
  }

  return {
    getOrigin: origin,

    handleProtectedResourceMetadata() {
      const base = origin();
      return jsonResponse({
        resource: `${base}/mcp`,
        authorization_servers: [base],
        bearer_methods_supported: ["header"],
      });
    },

    handleAuthorizationServerMetadata() {
      const base = origin();
      return jsonResponse({
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      });
    },

    async handleRegister(request) {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "invalid_client_metadata", error_description: "Invalid JSON body" }, 400);
      }
      if (!body || typeof body !== "object") {
        return jsonResponse({ error: "invalid_client_metadata", error_description: "Expected JSON object" }, 400);
      }
      const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      if (!uris.length || uris.length > MAX_REDIRECT_URIS || !uris.every(isValidRedirectUri)) {
        return jsonResponse({ error: "invalid_redirect_uri", error_description: "redirect_uris must contain 1–10 valid HTTPS or localhost URLs" }, 400);
      }
      const clientName = String(body.client_name || "MCP Client").trim().slice(0, MAX_NAME_LEN) || "MCP Client";
      const clientId = `mcp_${randomSecret(18)}`;
      const createdAt = new Date(now()).toISOString();
      db.query(`
        INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris_json, created_at)
        VALUES ($id, $name, $uris, $createdAt)
      `).run({ $id: clientId, $name: clientName, $uris: JSON.stringify(uris), $createdAt: createdAt });

      return jsonResponse({
        client_id: clientId,
        client_name: clientName,
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }, 201);
    },

    handleAuthorizeGet(request, url, user) {
      const clientId = url.searchParams.get("client_id") || "";
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const responseType = url.searchParams.get("response_type") || "";
      const state = url.searchParams.get("state") || "";
      const codeChallenge = url.searchParams.get("code_challenge") || "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "";
      const resource = url.searchParams.get("resource") || "";

      const check = validateAuthorizeParams({ clientId, redirectUri, responseType, codeChallenge, codeChallengeMethod });
      if (check.error) return errorPage("Authorization error", check.error, 400);

      pruneCsrf();
      const csrf = randomSecret(24);
      csrfTokens.set(csrf, {
        userId: String(user.id),
        clientId,
        redirectUri,
        codeChallenge,
        expiresAt: now() + CSRF_TTL_MS,
      });
      const email = (user.emails && user.emails[0]) || user.email || user.name || user.id;

      const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize ${escapeHtml(check.client.clientName)} · HTML Hub</title>
  <link rel="stylesheet" href="/theme.css">
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px; box-sizing: border-box; }
    .card { max-width: 460px; width: 100%; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 24px; box-shadow: var(--shadow); }
    h1 { margin: 0 0 8px; font-size: 20px; }
    .sub { margin: 0 0 16px; color: var(--muted); font-size: 14px; line-height: 1.5; }
    .who { background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; font-size: 13px; margin-bottom: 16px; }
    .perms { margin: 0 0 20px; padding-left: 18px; font-size: 14px; line-height: 1.6; color: var(--text); }
    .actions { display: flex; gap: 10px; justify-content: flex-end; }
    button { border-radius: 8px; padding: 8px 16px; font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; border: 1px solid var(--border-strong); background: var(--surface); color: var(--text); }
    button:hover { background: var(--surface-2); }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
  </style>
</head>
<body>
  <main class="card">
    <h1>Connect ${escapeHtml(check.client.clientName)}</h1>
    <p class="sub"><strong>${escapeHtml(check.client.clientName)}</strong> wants to work on HTML Hub as you, via MCP.</p>
    <div class="who">Signed in as <strong>${escapeHtml(user.name || email)}</strong> (${escapeHtml(email)})</div>
    <ul class="perms">
      <li>List all files, and read, create and change HTML, Markdown and Excalidraw files (earlier versions are kept)</li>
      <li>List and create Penpot designs, if the hub has them</li>
      <li>Read page structure, selection, and screenshots from your open design tabs</li>
      <li>Apply live edits, import images, and save design versions</li>
    </ul>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
      <input type="hidden" name="response_type" value="${escapeHtml(responseType)}">
      <input type="hidden" name="state" value="${escapeHtml(state)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}">
      <input type="hidden" name="resource" value="${escapeHtml(resource)}">
      <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
      <div class="actions">
        <button type="submit" name="decision" value="deny">Deny</button>
        <button type="submit" name="decision" value="approve" class="primary">Approve</button>
      </div>
    </form>
  </main>
</body>
</html>`;
      // Chromium enforces form-action on 302 redirects resulting from a form POST, so include the
      // validated redirect_uri origin alongside 'self' or the browser blocks the OAuth callback.
      const redirectOrigin = new URL(redirectUri).origin;
      return htmlResponse(html, 200, {}, { formAction: `'self' ${redirectOrigin}` });
    },

    async handleAuthorizePost(request, user) {
      const text = await request.text();
      const form = new URLSearchParams(text);
      const clientId = form.get("client_id") || "";
      const redirectUri = form.get("redirect_uri") || "";
      const responseType = form.get("response_type") || "";
      const state = form.get("state") || "";
      const codeChallenge = form.get("code_challenge") || "";
      const codeChallengeMethod = form.get("code_challenge_method") || "";
      const resource = form.get("resource") || "";
      const csrf = form.get("csrf") || "";
      const decision = form.get("decision") || "";

      pruneCsrf();
      const csrfEntry = csrf ? csrfTokens.get(csrf) : null;
      if (
        !csrfEntry
        || csrfEntry.expiresAt <= now()
        || csrfEntry.userId !== String(user.id)
        || csrfEntry.clientId !== clientId
        || csrfEntry.redirectUri !== redirectUri
        || csrfEntry.codeChallenge !== codeChallenge
      ) {
        return errorPage("Invalid session", "Authorization form expired or CSRF check failed. Please retry from your MCP client.", 403);
      }
      csrfTokens.delete(csrf);

      const check = validateAuthorizeParams({ clientId, redirectUri, responseType, codeChallenge, codeChallengeMethod });
      if (check.error) return errorPage("Authorization error", check.error, 400);

      const base = origin();

      if (decision !== "approve") {
        const location = buildRedirect(redirectUri, { error: "access_denied", state, iss: base });
        return new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
      }

      const code = randomSecret(32);
      db.query(`
        INSERT INTO mcp_oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, resource, expires_at, used_at)
        VALUES ($hash, $clientId, $userId, $redirectUri, $challenge, $resource, $expiresAt, NULL)
      `).run({
        $hash: sha256Hex(code),
        $clientId: clientId,
        $userId: String(user.id),
        $redirectUri: redirectUri,
        $challenge: codeChallenge,
        $resource: resource || null,
        $expiresAt: now() + AUTH_CODE_TTL_MS,
      });

      const location = buildRedirect(redirectUri, { code, state, iss: base });
      return new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
    },

    async handleToken(request) {
      const contentType = (request.headers.get("content-type") || "").toLowerCase();
      let params;
      try {
        if (contentType.includes("application/json")) {
          const obj = await request.json();
          params = new URLSearchParams(Object.entries(obj || {}).map(([k, v]) => [k, String(v ?? "")]));
        } else {
          params = new URLSearchParams(await request.text());
        }
      } catch {
        return jsonResponse({ error: "invalid_request", error_description: "Malformed token request" }, 400);
      }

      const grantType = params.get("grant_type") || "";
      const currentMs = now();
      // Some OAuth 2.1 clients pass client_id in HTTP Basic Auth instead of form body.
      let basicClientId = "";
      const authHeader = request.headers.get("authorization") || "";
      if (/^Basic\s+/i.test(authHeader)) {
        try {
          const decoded = Buffer.from(authHeader.replace(/^Basic\s+/i, "").trim(), "base64").toString("utf8");
          const sep = decoded.indexOf(":");
          basicClientId = decodeURIComponent(sep === -1 ? decoded : decoded.slice(0, sep));
        } catch {}
      }

      if (grantType === "authorization_code") {
        const code = params.get("code") || "";
        const clientId = params.get("client_id") || basicClientId;
        const redirectUri = params.get("redirect_uri") || "";
        const codeVerifier = params.get("code_verifier") || "";

        if (!code || !clientId || !redirectUri || !codeVerifier) {
          console.warn("[mcp-oauth] token error: missing required authorization_code field", { hasCode: !!code, hasClientId: !!clientId, hasRedirect: !!redirectUri, hasVerifier: !!codeVerifier });
          return jsonResponse({ error: "invalid_request", error_description: "Missing code, client_id, redirect_uri, or code_verifier" }, 400);
        }

        const hash = sha256Hex(code);
        const row = db.query(`
          SELECT code_hash AS codeHash, client_id AS clientId, user_id AS userId, redirect_uri AS redirectUri,
                 code_challenge AS codeChallenge, expires_at AS expiresAt, used_at AS usedAt
          FROM mcp_oauth_codes WHERE code_hash = $hash
        `).get({ $hash: hash });

        if (!row || row.usedAt !== null || row.expiresAt <= currentMs) {
          return jsonResponse({ error: "invalid_grant", error_description: "Authorization code is invalid, used, or expired" }, 400);
        }
        if (row.clientId !== clientId || row.redirectUri !== redirectUri) {
          return jsonResponse({ error: "invalid_grant", error_description: "client_id or redirect_uri mismatch" }, 400);
        }
        if (!safeEqual(pkceS256(codeVerifier), row.codeChallenge)) {
          return jsonResponse({ error: "invalid_grant", error_description: "PKCE verification failed" }, 400);
        }

        // Single-use claim: only proceed if our update flips used_at from NULL.
        const claimed = db.query("UPDATE mcp_oauth_codes SET used_at = $now WHERE code_hash = $hash AND used_at IS NULL")
          .run({ $now: currentMs, $hash: hash });
        if (claimed.changes !== 1) {
          return jsonResponse({ error: "invalid_grant", error_description: "Authorization code already used" }, 400);
        }

        const user = getUserById(row.userId);
        if (!user) return jsonResponse({ error: "invalid_grant", error_description: "User is no longer active" }, 400);

        const client = loadClient(clientId);
        const accessToken = `hh_mcpa_${randomSecret(32)}`;
        const refreshToken = `hh_mcpr_${randomSecret(32)}`;
        const id = `tok_${randomSecret(12)}`;
        const createdAt = new Date(currentMs).toISOString();

        db.query(`
          INSERT INTO mcp_tokens (id, token_hash, refresh_hash, kind, client_id, user_id, name, prefix, expires_at, refresh_expires_at, created_at)
          VALUES ($id, $tokenHash, $refreshHash, 'oauth', $clientId, $userId, $name, $prefix, $expiresAt, $refreshExpiresAt, $createdAt)
        `).run({
          $id: id,
          $tokenHash: sha256Hex(accessToken),
          $refreshHash: sha256Hex(refreshToken),
          $clientId: clientId,
          $userId: String(user.id),
          $name: client ? client.clientName : "OAuth Client",
          $prefix: accessToken.slice(0, 14),
          $expiresAt: currentMs + ACCESS_TOKEN_TTL_MS,
          $refreshExpiresAt: currentMs + REFRESH_TOKEN_TTL_MS,
          $createdAt: createdAt,
        });

        return jsonResponse({
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
          refresh_token: refreshToken,
        });
      }

      if (grantType === "refresh_token") {
        const refreshToken = params.get("refresh_token") || "";
        const clientId = params.get("client_id") || basicClientId;
        if (!refreshToken) return jsonResponse({ error: "invalid_request", error_description: "Missing refresh_token" }, 400);

        const row = db.query(`
          SELECT id, client_id AS clientId, user_id AS userId, refresh_expires_at AS refreshExpiresAt, revoked_at AS revokedAt
          FROM mcp_tokens WHERE refresh_hash = $hash AND kind = 'oauth'
        `).get({ $hash: sha256Hex(refreshToken) });

        if (!row || row.revokedAt !== null || (row.refreshExpiresAt && row.refreshExpiresAt <= currentMs)) {
          return jsonResponse({ error: "invalid_grant", error_description: "Refresh token is invalid or expired" }, 400);
        }
        if (clientId && row.clientId !== clientId) {
          return jsonResponse({ error: "invalid_grant", error_description: "client_id mismatch" }, 400);
        }
        const user = getUserById(row.userId);
        if (!user) return jsonResponse({ error: "invalid_grant", error_description: "User is no longer active" }, 400);

        const newAccess = `hh_mcpa_${randomSecret(32)}`;
        const newRefresh = `hh_mcpr_${randomSecret(32)}`;
        db.query(`
          UPDATE mcp_tokens
          SET token_hash = $tokenHash, refresh_hash = $refreshHash, prefix = $prefix,
              expires_at = $expiresAt, refresh_expires_at = $refreshExpiresAt, last_used_at = $lastUsed
          WHERE id = $id
        `).run({
          $id: row.id,
          $tokenHash: sha256Hex(newAccess),
          $refreshHash: sha256Hex(newRefresh),
          $prefix: newAccess.slice(0, 14),
          $expiresAt: currentMs + ACCESS_TOKEN_TTL_MS,
          $refreshExpiresAt: currentMs + REFRESH_TOKEN_TTL_MS,
          $lastUsed: new Date(currentMs).toISOString(),
        });

        return jsonResponse({
          access_token: newAccess,
          token_type: "Bearer",
          expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
          refresh_token: newRefresh,
        });
      }

      return jsonResponse({ error: "unsupported_grant_type", error_description: `Unsupported grant_type: ${grantType}` }, 400);
    },

    authenticateBearer(request) {
      const header = request.headers.get("authorization") || "";
      const match = header.match(/^Bearer\s+(\S+)$/i);
      if (!match) return { ok: false, response: unauthorizedResponse() };

      const currentMs = now();
      const row = db.query(`
        SELECT id, kind, user_id AS userId, expires_at AS expiresAt, revoked_at AS revokedAt
        FROM mcp_tokens WHERE token_hash = $hash
      `).get({ $hash: sha256Hex(match[1]) });

      if (!row || row.revokedAt !== null) return { ok: false, response: unauthorizedResponse("Token is invalid or revoked") };
      if (row.expiresAt !== null && row.expiresAt <= currentMs) return { ok: false, response: unauthorizedResponse("Token expired") };

      const user = getUserById(row.userId);
      if (!user) return { ok: false, response: unauthorizedResponse("User is no longer active") };

      db.query("UPDATE mcp_tokens SET last_used_at = $now WHERE id = $id")
        .run({ $now: new Date(currentMs).toISOString(), $id: row.id });

      return { ok: true, user, tokenId: row.id, kind: row.kind };
    },

    listPersonalTokens(userId) {
      return db.query(`
        SELECT id, name, prefix, kind, created_at AS createdAt, last_used_at AS lastUsedAt
        FROM mcp_tokens
        WHERE user_id = $userId AND revoked_at IS NULL
        ORDER BY created_at DESC
      `).all({ $userId: String(userId) });
    },

    createPersonalToken(userId, rawName) {
      const uid = String(userId);
      const name = String(rawName || "Personal token").trim().slice(0, MAX_NAME_LEN) || "Personal token";
      const activeCount = db.query("SELECT COUNT(*) AS count FROM mcp_tokens WHERE user_id = $userId AND kind = 'pat' AND revoked_at IS NULL")
        .get({ $userId: uid }).count;
      if (activeCount >= MAX_PATS_PER_USER) {
        return { error: `Maximum ${MAX_PATS_PER_USER} active personal tokens reached. Revoke an unused token first.`, status: 400 };
      }
      const token = `hh_mcp_${randomSecret(32)}`;
      const id = `tok_${randomSecret(12)}`;
      const prefix = token.slice(0, 14);
      const createdAt = new Date(now()).toISOString();
      db.query(`
        INSERT INTO mcp_tokens (id, token_hash, refresh_hash, kind, client_id, user_id, name, prefix, expires_at, refresh_expires_at, created_at)
        VALUES ($id, $hash, NULL, 'pat', NULL, $userId, $name, $prefix, NULL, NULL, $createdAt)
      `).run({
        $id: id,
        $hash: sha256Hex(token),
        $userId: uid,
        $name: name,
        $prefix: prefix,
        $createdAt: createdAt,
      });
      return { id, name, prefix, kind: "pat", token, createdAt };
    },

    revokePersonalToken(userId, tokenId) {
      const result = db.query(`
        UPDATE mcp_tokens SET revoked_at = $now
        WHERE id = $id AND user_id = $userId AND revoked_at IS NULL
      `).run({ $now: new Date(now()).toISOString(), $id: tokenId, $userId: String(userId) });
      return result.changes > 0;
    },
  };
}
