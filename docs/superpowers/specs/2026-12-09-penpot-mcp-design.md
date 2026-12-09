# Penpot Remote MCP for Claude Desktop & ChatGPT — design

Date: 2026-12-09 · Status: approved in chat · Branch: `AI-Integration`

## Intent

Let team members connect **Claude Desktop / Claude.ai** and **ChatGPT** directly to their Penpot designs hosted in HTML Hub, working like Figma MCP: external AI clients bring their own web search, local files, connectors, and full multi-turn context, while Penpot inside HTML Hub stays the team's collaborative canvas, viewer, and version store.

## Decisions (user)

- **Interaction direction:** Two-way — external AI clients both read design context (structure, selection, screenshots) and draw/edit live on the open Penpot canvas; HTML Hub continues to own file storage, version history, and viewing.
- **Deployment & scope:** Multi-user on production (behind Cloudflare Access over HTTPS) and usable on local dev (`http://localhost:4173`). Strict per-user isolation.
- **Coexistence:** Keep the built-in Design AI Chat alongside the new MCP option; add a **Connect MCP** control on the design page.
- **Clients:** Must work with both **Claude Desktop / Claude.ai** and **ChatGPT** (Custom Connectors via Streamable HTTP + OAuth 2.1, plus `claude_desktop_config.json` / `mcp-remote` with Personal Access Tokens).
- **Architecture chosen:** **Approach A** — HTML Hub itself serves the Remote MCP Server (Streamable HTTP + OAuth 2.1) and bridges canvas commands over a per-user WebSocket to the existing auto-loaded `HTML Hub AI` Penpot plugin.

## Goals

- Single MCP endpoint (`https://<APP_HOST>/mcp`, or `http://localhost:4173/mcp` locally) compatible with ChatGPT Custom Connectors, Claude Desktop / Claude.ai Custom Connectors, and `mcp-remote`.
- Zero manual Penpot setup: opening any design on HTML Hub automatically connects the existing `HTML Hub AI` plugin (`content:read`, `content:write`) for all signed-in users, not only `AI_ALLOWED_EMAILS`.
- Keep Penpot's dashboard locked behind `penpot-gate` and `hub-lock.js`; users never need to open Penpot settings or manage Penpot tokens.
- Keep HTML Hub's version history and autosave working naturally with live MCP edits, with one-step `Ctrl/Cmd+Z` undo per MCP edit call.

## Non-goals (v1)

- Deploying or exposing Penpot's own `penpotapp/mcp` container or unlocking Penpot's account/integrations screens.
- Arbitrary JS execution (`eval` / `execute_code`) inside Penpot's plugin sandbox — v1 uses structured changes (`apply_design_changes`) reusing `src/penpot-plugin/shapes.js`.
- Excalidraw drawings over MCP (Penpot designs only in v1).
- Headless editing of Penpot files when no browser tab is open (Hub-level tools `list_designs`, `create_design`, `list_active_tabs`, `save_design_version` work without a tab; live canvas read/write requires an open `/design/<slideId>` tab).

## Anti-goals

- One user's MCP token accessing or mutating another user's open browser tabs or creating tokens on another user's behalf.
- Exposing `/mcp` without per-user authentication or opening a Cloudflare Access bypass on any non-MCP/OAuth-machine route.
- Corrupting or capturing an unapplied built-in AI Chat preview when an MCP client writes to the same design.
- Storing raw OAuth tokens or Personal Access Tokens in SQLite or logging them.

## Approaches considered

| Approach | Summary | Trade-off |
|---|---|---|
| **A. Hub-native Remote MCP + existing Hub plugin (chosen)** | HTML Hub serves Streamable HTTP `/mcp` + OAuth 2.1 + PAT, relays canvas commands over WS to `/design/<slideId>` → `BroadcastChannel` → existing `HTML Hub AI` plugin | Cleanest UX (1 URL for both Claude & ChatGPT, zero Penpot setup, preserves dashboard lock & Hub tools); requires implementing focused MCP/OAuth/bridge modules in `src/mcp/` |
| B. Expose `penpotapp/mcp:2.19.5` via `penpot-gate` | Enable `enable-mcp`, unlock Penpot Account → Integrations for `userToken` | No OAuth 2.1 for ChatGPT (would still need an OAuth proxy), breaks dashboard lock, forces 2 plugins side-by-side, no Hub tools (`list_designs`, `save_version`) |
| C. Hybrid gateway proxying to `penpotapp/mcp` | Hub handles OAuth 2.1 and proxies canvas calls to `penpot-mcp:4401` | Highest complexity: 2 token systems, 2 Penpot plugins, 3-hop debugging |

---

## Architecture

```text
┌──────────────────────────────┐  Streamable HTTP (POST /mcp)   ┌───────────────────────────────┐
│ Claude Desktop / Claude.ai   │ ─────────────────────────────► │ HTML Hub Server (Bun)         │
│ ChatGPT Custom Connector     │ ◄───────────────────────────── │ • src/mcp/oauth.js            │
│ (or npx mcp-remote + PAT)    │   JSON-RPC 2.0 + Bearer        │ • src/mcp/protocol.js         │
└──────────────────────────────┘                                │ • src/mcp/tools.js            │
                                                                │ • src/mcp/bridge.js           │
                                                                │ • SQLite + Penpot RPC         │
                                                                └───────────────┬───────────────┘
                                                                                │ WebSocket (/ws/mcp-bridge)
                                                                                ▼
                                                                ┌───────────────────────────────┐
                                                                │ Tab /design/<slideId>         │
                                                                │  ↕ BroadcastChannel           │
                                                                │ Plugin "HTML Hub AI"          │
                                                                │  ↕ Penpot Plugin API          │
                                                                │ Penpot Canvas (live)          │
                                                                └───────────────────────────────┘
```

### 1. Authentication & Cloudflare Access

Two complementary auth flows, both resolving to an HTML Hub `user` (`users.id`):

#### A. OAuth 2.1 + PKCE + Dynamic Client Registration (default for ChatGPT & Claude Custom Connectors)
- `GET /.well-known/oauth-protected-resource` (RFC 9728): declares `resource` (`<origin>/mcp`), `authorization_servers: [<origin>]`, `bearer_methods_supported: ["header"]`.
- `GET /.well-known/oauth-authorization-server` (RFC 8414): declares `issuer`, `authorization_endpoint` (`<origin>/oauth/authorize`), `token_endpoint` (`<origin>/oauth/token`), `registration_endpoint` (`<origin>/oauth/register`), `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code", "refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none", "client_secret_post"]`.
- `POST /oauth/register` (RFC 7591): validates `redirect_uris` (HTTPS or `http://localhost` / `http://127.0.0.1`), persists client in `mcp_oauth_clients`, returns `client_id` (public PKCE client).
- `GET /oauth/authorize` & `POST /oauth/authorize` (**protected by Cloudflare Access**):
  - Uses the standard HTML Hub identity middleware (`requireUser`) so Cloudflare Access authenticates the user's email without any extra password.
  - Validates `client_id`, exact `redirect_uri` match, `response_type=code`, `code_challenge`, `code_challenge_method=S256`.
  - Renders a minimal consent page styled with `public/theme.css` showing client name, signed-in user email, requested access ("Read and edit your Penpot designs in HTML Hub"), an HttpOnly `SameSite=Lax` CSRF cookie + matching hidden form field (verified on `POST /oauth/authorize`), and Approve / Deny actions.
  - On Approve: stores a single-use authorization code (SHA-256 hashed, 5-minute TTL) in `mcp_oauth_codes` and redirects to `redirect_uri?code=...&state=...&iss=<origin>` (RFC 9207 `iss` parameter).
- `POST /oauth/token`:
  - `grant_type=authorization_code`: verifies code (single-use, unexpired), `client_id`, `redirect_uri`, and PKCE S256 `code_verifier`; issues opaque `access_token` (TTL 24 h) and `refresh_token` (TTL 30 d), stored as SHA-256 hashes in `mcp_tokens`.
  - `grant_type=refresh_token`: rotates refresh token and issues a fresh access token.
- Unauthenticated requests to `/mcp` return `401 Unauthorized` with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`.

#### B. Personal Access Tokens (PAT — fallback for `claude_desktop_config.json` / `mcp-remote` / local dev)
- Authenticated Hub endpoints (behind Cloudflare Access):
  - `GET /api/mcp/tokens` — lists the current user's active PATs (`id`, `name`, `prefix`, `createdAt`, `lastUsedAt`).
  - `POST /api/mcp/tokens { name }` — generates `hh_mcp_<32 random base64url bytes>`, stores only SHA-256 hash + 8-char prefix in `mcp_tokens` (`kind = 'pat'`), returns the raw token **once**.
  - `DELETE /api/mcp/tokens/:id` — revokes a token belonging to the current user (cannot revoke another user's token).
- PATs work with `Authorization: Bearer hh_mcp_...` on `/mcp` (e.g., via `npx -y mcp-remote`).

#### C. Cloudflare Access production configuration
In Cloudflare Zero Trust → Access → Applications (on `APP_HOST`), add one **Bypass** policy for machine-to-machine MCP/OAuth paths only:
- `/mcp`
- `/.well-known/oauth-protected-resource`
- `/.well-known/oauth-authorization-server`
- `/oauth/register`
- `/oauth/token`

`/oauth/authorize`, `/api/*`, `/ws/*`, and `/design/*` remain fully protected by Cloudflare Access. Documented in `HOST_SETUP_CHECKLIST.md`.

#### D. SQLite tables (migrated idempotently at startup)
- `mcp_oauth_clients (client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL, redirect_uris_json TEXT NOT NULL, created_at TEXT NOT NULL)`
- `mcp_oauth_codes (code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, resource TEXT, expires_at INTEGER NOT NULL, used_at INTEGER)`
- `mcp_tokens (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, refresh_hash TEXT UNIQUE, kind TEXT NOT NULL CHECK(kind IN ('oauth','pat')), client_id TEXT, user_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL, expires_at INTEGER, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)`

---

### 2. Multi-user Tab Bridge (`/ws/mcp-bridge`)

- Endpoint: `GET /ws/mcp-bridge?slideId=<id>&tabId=<tabId>` (WebSocket upgrade, authenticated by the same Hub session/CF Access check as `/api/*`; checks that `slideId` is an existing non-deleted Penpot design).
- In-memory registry (`src/mcp/bridge.js`):
  - `tabsByUser: Map<userId, Map<tabId, TabSession>>` where `TabSession = { ws, userId, slideId, penpotFileId, title, pluginConnected, lastActiveAt, connectedAt }`.
  - `pending: Map<requestId, { resolve, reject, timer, tabId }>` for in-flight RPC calls from server → browser tab.
  - `queues: Map<slideId, Promise>` to serialize write operations on the same design so concurrent tool calls never race on canvas state.
- Client-to-server WS messages:
  - `{ type: "status", pluginConnected: boolean }` — sent on open and whenever `BroadcastChannel` plugin connectivity changes.
  - `{ type: "active" }` — sent on window focus / visibility change to update `lastActiveAt`.
  - `{ type: "response", requestId, ok, data?, error? }` — reply from the Penpot plugin.
- Server-to-client WS messages:
  - `{ type: "request", requestId, action, payload }` — forwarded by `/design/<slideId>` through `bridgeRef.current.request(action, payload, timeoutMs)`.
- Default tab resolution when a tool omits `slideId`:
  - Picks the user's tab with `pluginConnected === true` and highest `lastActiveAt`.
  - If `slideId` is provided, requires a connected tab belonging to `userId` for that exact `slideId`.
  - Always returns `{ slideId, title }` alongside tool results so the AI knows which file was inspected or edited.
- Auto-load change: `/design/<slideId>` sends `hub-ai:want` to `hub-ai-autoload.js` for **every** signed-in user (whenever `designsEnabled && MCP_ENABLED || aiEnabled`), not only `AI_ALLOWED_EMAILS`.
- Timeouts: 25 s for standard canvas calls, 30 s for `export_design_screenshot`. Disconnect rejects all pending requests for that tab immediately.

---

### 3. MCP Streamable HTTP Transport (`src/mcp/protocol.js`)

- Endpoint: `POST /mcp` (and `DELETE /mcp` to close a session; `GET /mcp` returns `405 Method Not Allowed` since v1 uses stateless/request-response JSON-RPC over Streamable HTTP without unsolicited server-push streams).
- Protocol version: MCP `2025-03-26` / `2025-06-18` (echoes supported protocol version on `initialize`).
- Handles JSON-RPC 2.0 methods:
  - `initialize` → returns `protocolVersion`, `capabilities: { tools: {} }`, `serverInfo: { name: "html-hub-penpot", version: "1.0.0" }`, sets `Mcp-Session-Id` header.
  - `notifications/initialized` → `202 Accepted`.
  - `ping` → `{}`.
  - `tools/list` → returns the 10 tool definitions with JSON Schemas and annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`).
  - `tools/call` → dispatches to `src/mcp/tools.js` with `{ user, slideId, ... }`; returns standard MCP `content` array (`text` JSON and/or `image` base64 for screenshots), with `isError: true` for recoverable tool errors.
- No third-party MCP SDK dependency required (matches `src/ai-web/mcp-server.js` zero-dependency Bun style).

---

### 4. MCP Tools (`src/mcp/tools.js`)

All 11 tools run under the authenticated `user`.

#### Hub & session tools (server-side, no open design tab required)
1. **`list_designs`** `{ categoryId?: string, query?: string, limit?: number }` (default limit 30, max 100)
   - Lists non-deleted `PENPOT` slides visible in HTML Hub plus available categories (so the client knows valid `categoryId` values before calling `create_design`): `{ categories: [{ id, name }], designs: [{ slideId, title, categoryId, categoryName, currentVersion, updatedAt, url }] }`.
2. **`create_design`** `{ title: string, categoryId: string }`
   - Creates a new Penpot design via `designs.create(...)` (same path as `POST /api/designs`), returns `{ slideId, title, categoryId, url }`.
3. **`open_design`** `{ slideId: string, waitForReady?: boolean }` (default `waitForReady: true`)
   - Automatically navigates the user's open HTML Hub home tab (`/ws/mcp-bridge?role=hub`) — or an idle design tab without an open AI Chat preview — to `/design/<slideId>` via `{ type: "navigate", url }` (validated strictly against `/^\/design\/[a-z0-9-]+$/i`) and waits up to 25 s until the Penpot plugin connects.
4. **`list_active_tabs`** `{}`
   - Lists the calling user's currently connected `/design/<slideId>` tabs plus available Hub home tabs: `{ tabs: [{ slideId, title, tabId, pluginConnected, isDefault, lastActiveAt, url }], hubTabs }`.
5. **`save_design_version`** `{ slideId?: string, description: string }`
   - Saves a new `.penpot` snapshot version via `designs.save(...)` attributed to `user`. Resolves `slideId` from active tab if omitted. Returns `{ slideId, version }` or clear error if no changes / preview open.

#### Canvas read tools (via WS bridge → active tab → Penpot plugin)
6. **`get_design_context`** `{ slideId?: string, maxShapes?: number }` (default `maxShapes: 500`, max 2000)
   - Returns `{ slideId, title, activePage: { id, name }, pages: [{ id, name }], selectionIds: string[], totalShapes, truncated, shapes: [...] }` using the same normalized shape schema as `summarizePage` (board/flex layout, rect, ellipse, text, group, geometry, fill/stroke/radius/opacity, typography).
7. **`get_selection`** `{ slideId?: string }`
   - Returns `{ slideId, title, activePage, selection: [...] }` with normalized summaries for the currently selected shapes and their direct children.
8. **`export_design_screenshot`** `{ slideId?: string, shapeId?: string, scale?: number }` (scale clamped `0.5..2`, default `1`)
   - Exports the specified shape/board (or the first selected shape, or the first top-level board on the active page if omitted; returns a clear error if the page has no shapes/boards) via Penpot Plugin API `export({ type: "png", scale })`, capped at 4 MB.
   - Returns MCP `image` content (`mimeType: "image/png"`, base64 `data`) + a short JSON `text` block `{ slideId, title, shapeId, width, height }`.

#### Canvas write & asset tools (via WS bridge → active tab → Penpot plugin)
9. **`apply_design_changes`** `{ slideId?: string, add?: [...], update?: [...], delete?: [...] }`
   - Checks that no built-in AI Chat preview is open on `slideId` (otherwise returns an error asking the user to Apply or Discard the open preview first).
   - Reads the current page summary via `mcp-context` (or `summary-request`), validates the payload with `validateDesignChanges` (`src/ai-design.js`), runs geometric checks (`reviewDesignProposal(preSummary, validatedChanges, droppedWarnings)`), resolves any referenced `imageId` from `ai_images` for `slideId` (sending base64 media to the plugin just like built-in AI chat), and executes live via plugin `mcp-apply` wrapped in `penpot.history.undoBlockBegin()` / `undoBlockFinish()` so `Ctrl/Cmd+Z` undoes the entire tool call in one step.
   - Returns `{ slideId, title, addedIds, updatedIds, deletedIds, warnings }`.
10. **`import_image_from_url`** `{ slideId?: string, url: string, name?: string }`
   - Fetches a public image through `safeFetch` (`src/ai-web/net.js`: DNS-pinned SSRF guard blocking private/loopback/link-local/metadata IPs, ≤ 3 redirects, ports 80/443 only, 10 s timeout, ≤ 5 MB cap).
   - Verifies magic bytes with `imageInfo` (`src/ai-web/image-info.js`, PNG/JPEG/WebP/GIF only; SVG rejected).
   - Stores deduplicated by SHA-256 into `ai_images` for `slideId` and returns `{ slideId, imageId, width, height, mime, name }` ready for `apply_design_changes` (`type: "image"`).
11. **`switch_page`** `{ slideId?: string, pageId: string }`
    - Switches Penpot's active page (`penpot.openPage(page)`) in the user's open tab and returns `{ slideId, title, activePage: { id, name } }`.

---

### 5. Penpot Plugin Extensions

Keep `src/penpot-plugin/manifest.json` permissions unchanged (`["content:read", "content:write"]`) so existing installs continue seamlessly.

Add 5 request handlers in `src/penpot-plugin/shapes.js` (and allowlist them in `src/penpot-plugin/ui.js`'s `PAGE_REQUESTS`):
- `mcp-context`: returns `{ activePage, pages, selectionIds, totalShapes, truncated, shapes }`.
- `mcp-selection`: returns normalized summaries of `penpot.selection` (and descendants within cap).
- `mcp-export-png`: finds target shape (`shapeId` → first selected shape → first top-level board on page), calls `await target.export({ type: "png", scale })`, checks byte cap (≤ 4 MB), encodes bytes to base64 (pure JS helper symmetric with `decodeBase64`), returns `{ shapeId, name, width, height, base64 }`.
- `mcp-apply`: applies `{ add, update, delete }` directly onto `penpot.currentPage` inside `penpot.history.undoBlockBegin()` / `undoBlockFinish()` (using the shared shape creation/update helpers from `shapes.js`, with `prepareMedia` for images), returns `{ addedIds, updatedIds, deletedIds, summary }`.
- `mcp-switch-page`: finds page by `pageId` in `penpot.currentFile.pages`, calls `penpot.openPage(page)`, returns `{ activePage }`.

---

### 6. UI / UX on HTML Hub

- **Design page topbar (`src/design/design-page.jsx`):**
  - Add an `MCP` button next to the AI button, visible to all signed-in users when `mcpEnabled` is true (returned by `/api/auth/me`).
  - Status dot on the `MCP` button: green when both `/ws/mcp-bridge` and the Penpot plugin are connected; subtle activity pulse/toast when an MCP client executes a tool on this tab (e.g. `"MCP: apply_design_changes"`).
- **"Connect MCP" modal (on `/design/<slideId>`):**
  1. **Tab connection status:** Connected / Connecting / Disconnected (with Reconnect button triggering `hub-ai:open`).
  2. **Quick connect (ChatGPT & Claude Custom Connectors — OAuth 2.1):**
     - Copyable **MCP Server URL** (`https://<APP_HOST>/mcp` or `http://localhost:4173/mcp`).
     - Concise 2-step instructions for ChatGPT (*Settings → Connectors → Add custom MCP → OAuth*) and Claude Desktop / Claude.ai (*Settings → Connectors → Add custom connector*).
  3. **Personal Token & `claude_desktop_config.json` (for `mcp-remote` / local dev):**
     - Create token form (name input → shows generated `hh_mcp_...` once with Copy button) + list of active tokens with Revoke buttons.
     - Copyable `claude_desktop_config.json` snippet pre-filled with the Hub's `/mcp` URL (`--allow-http` included automatically when origin is `http://localhost`).
- **OAuth Consent page (`GET /oauth/authorize`):**
  - Server-rendered HTML styled with `public/theme.css`, displaying client name, signed-in user's name + email, scope description, and Approve / Deny buttons.

---

### 7. Module Boundaries & Configuration

New focused modules under `src/mcp/`:
- `src/mcp/oauth.js` — OAuth 2.1 metadata, DCR, authorize/consent HTML, token exchange/refresh, PAT CRUD, Bearer token verification, SQLite schema helper.
- `src/mcp/bridge.js` — Per-user WS tab registry, default tab selection, request/response correlation, per-slide write queue, timeouts.
- `src/mcp/protocol.js` — Streamable HTTP JSON-RPC 2.0 handler (`POST /mcp`, `DELETE /mcp`, `401 + WWW-Authenticate`).
- `src/mcp/tools.js` — Tool definitions, input validation, execution wiring (`designs`, `db`, `bridge`, `reviewDesignProposal`, `safeFetch`, `imageInfo`).

Minimal wiring in existing files:
- `src/server.js`: mounts routes (`/.well-known/oauth-*`, `/oauth/*`, `/mcp`, `/api/mcp/tokens*`, `/ws/mcp-bridge`), passes `mcpEnabled` in `/api/auth/me`, runs `initMcpSchema(db)` at startup.
- `src/penpot-plugin/shapes.js`, `src/penpot-plugin/ui.js`: adds the 5 `mcp-*` handlers and `encodeBase64`.
- `src/design/design-page.jsx`, `src/editor/styles.css`: opens `/ws/mcp-bridge`, auto-loads plugin for all design users, adds topbar `MCP` button & Connect modal.
- `HOST_SETUP_CHECKLIST.md`: documents the Cloudflare Access Bypass policy for the 5 machine-to-machine MCP/OAuth paths.

Environment variables:
- `MCP_ENABLED` — defaults to enabled when Penpot designs are enabled (`"false"` / `"0"` disables it).
- `MCP_PUBLIC_ORIGIN` — defaults to `https://${APP_HOST}` when `APP_HOST` is set, else `http://localhost:${PORT}`.

---

### 8. Testing Strategy

- `tests/mcp-oauth.test.js`:
  - `.well-known` metadata documents, DCR validation (reject non-HTTPS non-localhost redirect URIs), full PKCE S256 authorize → token → refresh flow, invalid verifier rejection, single-use code enforcement, PAT creation/listing/revocation, cross-user revocation blocked.
- `tests/mcp-bridge.test.js`:
  - Per-user tab isolation (user A's request never dispatches to user B's tab), default tab picks most recently active connected tab, per-slide sequential queue prevents overlapping writes, disconnect rejects pending promises, timeout errors cleanly.
- `tests/mcp-protocol.test.js`:
  - Unauthenticated `/mcp` returns `401` + `WWW-Authenticate` with `resource_metadata`, valid OAuth & PAT Bearer tokens succeed, `initialize` / `tools/list` / `tools/call` for all 10 tools, write blocked while AI Chat preview is open, `import_image_from_url` blocks private/loopback SSRF URLs and SVG files.
- Plugin unit tests (`tests/penpot-plugin-shapes.test.js`):
  - `mcp-context`, `mcp-selection`, `mcp-export-png` (including empty-page and >4 MB cap errors), `mcp-apply` (`undoBlockBegin`/`undoBlockFinish` pairing + media upload), `mcp-switch-page`.
- Local E2E smoke test:
  - Start local Hub + Penpot, open `/design/<slideId>`, verify WS + plugin green status, invoke `list_active_tabs`, `get_design_context`, `apply_design_changes`, `export_design_screenshot`, and `save_design_version` against `http://localhost:4173/mcp`.
