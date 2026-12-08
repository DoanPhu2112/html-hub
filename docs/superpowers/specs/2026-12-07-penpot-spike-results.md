# Penpot spike results (2026-12-08)

Local, throwaway spike against a real self-hosted **Penpot 2.19.5** (official compose, images pinned).
Scope: the RPC contract of `src/penpot-client.js`, routes, framing headers, plugin install. OIDC (plan Task 0 Step 2) and the
iframe/cookie test across sibling subdomains (Step 3, browser part) are not covered here.

## Running instance (left running for reuse)

| What | Value |
|---|---|
| Compose file | `/tmp/claude-1000/s/146803193617/scratchpad/penpot-spike/docker-compose.yaml` (original: `docker-compose.orig.yaml` next to it) |
| Compose project | `docker compose -p penpot-spike ...` (run from the spike dir) |
| Frontend / API | `http://127.0.0.1:9001` (bound to 127.0.0.1 only). `PENPOT_PUBLIC_URI=http://localhost:9001` |
| Mailpit UI | `http://127.0.0.1:8025` (SMTP is *not* enabled in the flags, so nothing is sent there) |
| Service account | `service@hub.test` / `c7663f6c47131bc89493ceb2`, profile `a4c7fdf8-6621-814f-8009-101b3cff0daf`, owner of team **HTML Hub** |
| Normal user | `user@hub.test` / `4dd18022e3dd9e893fd88675`, profile `a4c7fdf8-6621-814f-8009-101b3dfcd48e` (currently an editor of HTML Hub) |
| Extra profile | `ghost@hub.test` (random password, not a member) |
| Team "HTML Hub" | `a4c7fdf8-6621-814f-8009-101b47145cce` (also in `team-id` in the spike dir) |
| Projects | "Hub Designs" `a4c7fdf8-6621-814f-8009-101b504f7b03`, "Archive" `a4c7fdf8-6621-814f-8009-101b505d4b2e` |
| Access token | file `/tmp/claude-1000/s/146803193617/scratchpad/penpot-spike/token` (service account, no expiry) |
| Helpers | `rpc.sh <command> '<json>'` (token + JSON headers), `export.sh <fileId> <out.zip>` |

Local-only passwords; nothing here is used outside this machine.

---

## Step 1 — Run Penpot 2.19.5

- Source: `gh api "repos/penpot/penpot/contents/docker/images/docker-compose.yaml?ref=2.19.5"`. Note: the file at the tag still
  defaults to `${PENPOT_VERSION:-2.18}`; pinned every `penpotapp/*` image to `2.19.5`.
- Services at 2.19.5: frontend, backend, exporter, **admin-console** (new), **mcp** (new), postgres:15, valkey:8.1, mailpit.
  The frontend `depends_on` admin-console and mcp, so they must stay (or the depends_on be edited).
- Changes made: `PENPOT_FLAGS: enable-access-tokens disable-email-verification enable-login-with-password enable-registration
  disable-secure-session-cookies enable-prepl-server enable-mcp` (dropped `enable-smtp`); ports `127.0.0.1:9001:8080` and
  `127.0.0.1:8025:8025`; `PENPOT_SECRET_KEY` changed.
- Version check: `curl http://127.0.0.1:9001/version.txt` → `2.19.5`. `/js/config.js` echoes the flags.
- Cold start after the pull: ~1 min until `POST /api/rpc/command/get-profile` answers. Image pull ≈ 6.5 GB (exporter alone 2.6 GB).
- RAM idle (`docker stats --no-stream`, fresh, no browser): backend 1.65–1.69 GiB, exporter 0.43–0.70 GiB, frontend 238 MiB,
  mcp 105 MiB, admin-console 88–104 MiB, postgres 51 MiB, mailpit 31 MiB, valkey 10 MiB. **Total ≈ 2.7–3.0 GiB idle.**
  RAM while editing not measured (no browser session in this spike).

**Verdict: works.** Pin `2.19.5`.

## Step 2 — Accounts, team, access token

- Profiles: `docker compose -p penpot-spike exec -T penpot-backend python3 manage.py create-profile -n "<Full Name>" -e <email> -p <password> --skip-tutorial --skip-walkthrough`
  → `Created: <email> / <profile-uuid>`. Needs the `enable-prepl-server` flag (on by default in the official compose).
- Session: `POST /api/rpc/command/login-with-password` `{"email","password"}` → profile JSON + cookie `auth-token`.
- Team: `create-team` `{"name":"HTML Hub"}` (cookie) → `{id, name, isDefault:false, features:[...], defaultProjectId, createdAt, modifiedAt}`.
- Token: `create-access-token` `{"name":"html-hub"}` (cookie; optional `expiration`) → `{id, profileId, name, token, createdAt, updatedAt}`.
  The token acts as its owner's profile.

**Verdict: works.**

## Step 3 — RPC calls with only `Authorization: Token <t>`

All calls: `POST http://127.0.0.1:9001/api/rpc/command/<name>`, headers `Authorization: Token <t>`, `Content-Type: application/json`,
`Accept: application/json`. JSON params are camelCase and **are** accepted as-is.

**Accept header:** without `Accept: application/json` the answer is **Transit** (`["~#list",[["^ ","~:features",...`).
With it, plain JSON with camelCase keys. **SSE answers are always Transit (`json-verbose`), whatever `Accept` says**
(backend `app.http.sse` calls `t/encode-str data {:type :json-verbose}`).

| Command | Payload | Answer |
|---|---|---|
| `create-project` | `{"teamId","name"}` | 200 `{id, teamId, name, isDefault:false, isPinned:false, createdAt, modifiedAt}` |
| `create-file` | `{"projectId","name"}` | 200 full file `{id, projectId, teamId, name, revn:0, vern:0, data, features, migrations, ...}` |
| `get-file-summary` | `{"id"}` | 200 `{name, components:{count,sample}, variants:{count}, colors, typographies, tokensCount, tokenSetsCount, tokenThemesCount}` — **no `revn`, no `id`** |
| `get-file-stats` | `{"id"}` (not `fileId`: 400 params-validation) | 200 `{fileId, revn, updatedAt, pageCount, shapeCounts:{total,byType}, componentCount, ...}` — **has `revn`** |
| `get-file` | `{"id"}` | 200 full file incl. `revn`, `vern` (heavy) |
| `get-project-files` | `{"projectId"}` | 200 `[{id, name, revn, vern, projectId, teamId, isShared, createdAt, modifiedAt}]` (cheap, revn per file) |
| `export-binfile` | `{"fileId"}` (optional `type`: `detach-libraries` default) | 200 `text/event-stream`, see below |
| `import-binfile` | multipart `name`, **`project-id`**, `file` | 200 `text/event-stream`, see below |
| `move-files` | `{"ids":[...],"projectId"}` | **204**, empty body |
| `get-team-members` | `{"teamId"}` | 200 `[{id, profileId, email, name, fullname, teamId, isOwner, isAdmin, canEdit, isActive, createdAt, modifiedAt}]` (`id` = `profileId`) |
| `create-team-invitations` | `{"teamId","emails":[...],"role":"editor"}` | 200 `{total, invitations:[<invitation token>...]}` |
| `delete-team-member` | `{"teamId","memberId"}` | **204**; unknown member → 404 `{"type":"not-found","code":"member-does-not-exist"}` |
| `rename-file` | `{"id","name"}` | 200 `{id, name, createdAt, modifiedAt}`; **does not bump revn** |
| `update-file` | `{"id","sessionId","revn","vern","changes":[{"type":"add-page","id","name"}]}` | 200 `{revn, lagged:[...]}`; **revn 0 → 1** |

**export-binfile stream** (exact):

```
event: progress
data: {"~:section":"~:file","~:id":"~u<file-id>","~:name":"Spike file"}

event: progress
data: {"~:section":"~:page","~:id":"~u<page-id>","~:name":"Page 1","~:file-id":"~u<file-id>"}

event: end
data: {"~#uri":"http://localhost:9001/assets/by-id/<asset-uuid>"}
```

The `end` data is a Transit-tagged URI **object** `{"~#uri": "<url>"}`, not a JSON string. The URL uses `PENPOT_PUBLIC_URI`.
`GET http://127.0.0.1:9001/assets/by-id/<uuid>` with `Authorization: Token <t>` → 200 `application/zip` (2.6 KB for an empty file);
without auth → 401. The asset is a temp object kept ~60 min.

**import-binfile stream:** `end` data = `{"~:file-ids":["~u<new-file-id>"],"~:resolution":{}}` (Transit map, ids prefixed `~u`).
- Multipart field must be **`project-id`**; `projectId` → 400 `params-validation` (`:projectId` extra-key, `:project-id` missing).
  The schema is closed: only `name`, `project-id`, `version`, `file`, `upload-id`.
- The `name` field was **ignored** for this v3 binfile: the imported file kept the exported file's name ("Spike file").
  Workaround: `rename-file` right after import (does not change revn).
- New file starts at `revn: 0`.
- Failures: a non-zip upload → HTTP 200 stream with `event: error` / `data: {"~:type":"~:server-error","~:code":"~:io-exception"}`.
  A zip with a bad manifest → **HTTP 500** JSON `{"type":"server-error","code":"assertion",...}` before the stream starts.

**Members:**
- Existing profile invited with `role:"editor"` → **added at once** (`isOwner:false, isAdmin:false, canEdit:true`), answer
  `{"total":0,"invitations":[]}`. Email is matched case-insensitively (`USER@hub.test` added `user@hub.test`).
- Non-existent email → `{"total":1,"invitations":["<JWE token>"]}`, a pending invitation (`get-team-invitations` →
  `[{"email","role":"editor","expired":false}]`). **No failure without SMTP** (flag `enable-smtp` off).
- Creating that profile later does **not** add it to the team. Calling `create-team-invitations` again after the profile exists
  adds it at once (`total:0`). The old pending invitation stays listed (clean with `delete-team-invitation {teamId,email}` if wanted).

**revn / exports:**
- Nothing edited → revn stays the same (0 after create, export, rename; 1 after one `update-file`).
- Two exports of an unchanged file: identical when made within the same 2 s zip-timestamp window, **different bytes** otherwise
  (byte 11 = zip entry mtime); unzipped contents identical. Compare `revn`, never export bytes.

**Verdict: works, with client changes** (see the Differences list).

## Step 4 — Workspace URL

Penpot 2.19 moved from hash routing to **query-string routing** (`frontend/src/app/main/router.cljs`: "the `screen` query param
carries the route name"; `browser_history.cljs` uses `pushState`). Exact format:

```
${publicUri}/?screen=workspace&team-id=<team>&file-id=<file>      (optional &page-id=<page>)
```

The old `${publicUri}/#/workspace?team-id=..&file-id=..` is still translated client-side (`routes.cljs` `legacy-routes`, marked
`TODO(next-version): delete`). The page must be loaded at exactly `publicUri` path (`valid-location?` compares origin+pathname to
`cf/public-uri`), otherwise "not found".

**Verdict: workaround** — `src/designs.js` should switch to `?screen=workspace&...`; the hash form works today but is deprecated.

## Step 5 — Framing headers

`curl -sI http://127.0.0.1:9001/`:

```
X-Frame-Options: SAMEORIGIN
Content-Security-Policy-Report-Only: default-src 'self'; ...; frame-ancestors 'self'; ...; frame-src 'self'; ...
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=()
```

- **`X-Frame-Options: SAMEORIGIN` blocks** an iframe on another subdomain (hub host ≠ penpot host). Set in
  `nginx-security-headers.conf.template` with `always`; no env var removes it. Strip it at the gate
  (`proxy_hide_header X-Frame-Options;`) and send `Content-Security-Policy: frame-ancestors https://<hub-host>` instead.
- CSP is **report-only by default** (`PENPOT_CSP_MODE=report-only`), so its `frame-ancestors 'self'` does not block; it only reports.
  If `PENPOT_CSP_MODE=enforce` is ever set, `frame-ancestors` is deliberately not extensible — a full `PENPOT_CSP_POLICY` is needed,
  and `frame-src` must include the hub origin (`PENPOT_CSP_FRAME_SRC_EXTRA`) for the plugin UI. Keep report-only.
- Cookies across sibling subdomains not tested here (needs HTTPS + browser; `disable-secure-session-cookies` is local-only).

**Verdict: workaround** (gate strips X-Frame-Options and adds its own `frame-ancestors`).

## Step 6 — Route list and how to lock the dashboard

Enabled screens (`frontend/src/app/main/ui/routes.cljs`):
- Auth: `auth-login`, `auth-register`, `auth-register-validate`, `auth-register-success`, `auth-recovery-request`, `auth-recovery`, `auth-verify-token`
- Settings: `settings-profile`, `settings-password`, `settings-feedback`, `settings-options`, `settings-subscription`,
  `settings-integrations`, `settings-notifications`, `settings-shortcuts`
- Dashboard/team: `dashboard-recent`, `dashboard-files`, `dashboard-libraries`, `dashboard-fonts`, `dashboard-font-providers`,
  `dashboard-search`, `dashboard-deleted`, `dashboard-members`, `dashboard-invitations`, `dashboard-webhooks`, `dashboard-settings`
- Workspace and helpers: `workspace`, `viewer`, `frame-preview`, `render-sprite`; `nitrate-entry` (admin-console flag); debug routes.
- A URL without `screen` lands on the dashboard (or login).

Routes are now in the **query string** (not a hash), so nginx *does* see them on a full page load — but in-app navigation
(logo, "back to dashboard", team switcher) uses `history.pushState` and never reaches nginx.

Proposed lock (not built):
1. Gate: on `location = /`, allow only `$arg_screen` in {`workspace`, `viewer`, `auth-*` needed by OIDC, `frame-preview`,
   `render-sprite`}; anything else (incl. empty `screen`) → `302` to the hub. Also redirect legacy `#/` is impossible server-side
   (fragment), but the frontend translates it to `?screen=` with `replaceState`, which step 2 catches.
2. Gate injects `<script src="/hub-lock.js"></script>` into `index.html` (`sub_filter '</head>'`), served by the gate from the same
   origin (passes `script-src 'self'` even if CSP is enforced). The script wraps `history.pushState`/`replaceState` and listens to
   `popstate`; when the new URL's `screen` is not allowed, it does `window.top.location = <hub>` (or `postMessage` to the hub page).
3. RPC-level blocking is not practical: the workspace itself calls `get-teams`, `get-projects`, `get-team-members`, etc.

**Verdict: workaround** (gate redirect + injected same-origin script).

## Step 7 — Plugins (research only)

- Install is **per profile**: Plugin Manager (in the workspace) fetches a `manifest.json` URL, then calls RPC
  `add-profile-plugin {plugin}` (new in 2.18); the list lives in the profile's `props.plugins`
  (`frontend/src/app/plugins/register.cljs`). It needs that user's own session; the service token cannot install for others.
- Install links: `?plugin=<manifest-url>` is stored in session and handled on the **dashboard** (`use-plugin-register` in
  `ui/dashboard.cljs`): permission dialog, then "try out" creates a new file and opens the workspace with the plugin open
  (`delay-open-plugin` → `check-open-plugin`). That flow goes through the dashboard, which we lock.
- Preinstall / auto-open: **no supported way** for a workspace URL. Options: (a) one-time install per user through Plugin Manager;
  (b) the gate briefly allows `?screen=dashboard-recent&plugin=<url>` for the install link (but it creates a "try out" file);
  (c) write `profile.props.plugins` in Postgres (unsupported, Transit-encoded props). Auto-open on every load: none found
  (`open-plugins` is in-memory `workspace-local` state).
- Plugin UI iframe (`plugins-runtime` `plugin-modal.ts`): `src` = the plugin's own URL, `sandbox` includes **`allow-same-origin`**
  and `allow-scripts`, so it runs with the plugin host's real origin. A plugin UI served from the hub host can use
  **`BroadcastChannel`** with the hub page if both are the exact same origin and in the same storage partition: the top-level page
  is the hub page, so the partition key is the hub's site; with Penpot on a sibling subdomain of the same registrable domain this
  holds. `window.parent.postMessage` is the fallback. Needs a browser test (Task 0 Step 6).
- Plugin code runs in an SES sandbox that needs `'unsafe-eval'` — another reason to keep CSP in report-only mode.

**Verdict: workaround** (per-user install; no preinstall/auto-open; BroadcastChannel expected to work, untested in a browser).

---

## Differences from `src/penpot-client.js` and `startFakePenpot`

1. **`getRevision`**: `get-file-summary` has no `revn`. Use `get-file-stats {"id": fileId}` → `revn` (or `get-project-files
   {projectId}` and pick the file). Fake: drop/keep `get-file-summary`, add `get-file-stats` returning `{fileId, revn, ...}`.
2. **SSE data is Transit, not JSON** (`Accept` does not change it). The client needs a small Transit decode for SSE payloads:
   - `export-binfile` `end`: `{"~#uri":"http://.../assets/by-id/<uuid>"}` → take `data["~#uri"]` (accept a plain string too).
     Fake currently sends a plain JSON string → send `{"~#uri": url}`.
   - `import-binfile` `end`: `{"~:file-ids":["~u<id>"],"~:resolution":{}}` → `data["~:file-ids"][0]` with the `~u` prefix stripped.
     Fake currently sends `[id]` → send this map.
   - `error` event: `{"~:type":"~:server-error","~:code":"~:io-exception"}` → read `data["~:code"]` and strip `~:`.
     Fake sends `{type, code}` → send the Transit keys.
   - `progress` events also use `~:` keys (ignored today; fine).
3. **import-binfile multipart field is `project-id`**, not `projectId` (400 otherwise). Change `form.set("projectId", …)` and the
   fake's `form.get("projectId")`.
4. **import-binfile ignores `name`** for v3 files: call `rename-file {"id","name"}` after import (does not bump revn). Fake: keep
   the source file's name on import, add `rename-file`.
5. **import error before the stream**: an invalid manifest returns HTTP 500 (→ `penpot_unavailable` today). Consider mapping
   500 with `{"type":"server-error","code":"assertion"}` on import to `penpot_rejected`, or accept it as is.
6. **Export download** through the internal base with `Authorization: Token` works (401 without); path rewrite is correct. None.
7. **Export bytes**: not byte-identical across time (zip mtime). Fake already differs per export; revn comparison is right. None.
8. **`move-files`, `delete-team-member`**: 204 empty body, as the client and fake assume. None. Unknown member → 404
   `member-does-not-exist` (client: `penpot_rejected`).
9. **`get-team-members`**: fields `id`/`profileId`/`email`/`isOwner`/`isAdmin`/`canEdit` exist as assumed. None.
10. **`create-team-invitations`**: answer is `{total, invitations:[tokens]}`, `total` counts only *pending* invitations (0 when the
    profile was added at once); fake returns `total: emails.length` → return `{total: <not-added count>, invitations: [...]}`.
    Behaviour (existing profile added at once; unknown email → pending invite, no SMTP failure; re-invite after first sign-in adds)
    matches the client's `addMember` + `listMembers` check. The hub must re-call `addMember` after a person's first Penpot sign-in.
11. **Accept header**: required for JSON on normal commands; client already sends it. None.
12. **Workspace URL** (`src/designs.js`): use `${publicUri}/?screen=workspace&team-id=<team>&file-id=<file>`; the `#/workspace?...`
    form still works in 2.19.5 but is deprecated.

## Step 8 — Plugin bridge in a browser (2026-12-08, local stack, Playwright Chromium 1243)

Setup: `deploy/local/dev.sh` stack; hub page `http://localhost:4173/design/<id>` framing the Penpot workspace through the
gate; plugin served by the hub (`/penpot-plugin/*`); loaded with the runtime's `ɵloadPlugin(manifest)` in the Penpot frame.

| Item | Result |
|---|---|
| BroadcastChannel `html-hub-design`: plugin UI (hub origin, inside the Penpot frame) ⇄ hub page | **works** both ways (`hello` received by the page; page request answered) |
| Plugin UI framing | **was blocked**: `frame-ancestors` checks every ancestor (Penpot frame *and* hub page). Fixed: UI CSP `frame-ancestors <penpot> 'self'` |
| Penpot's own inner frames | **were blocked** by the gate's `frame-ancestors <hub>`. Fixed: gate sends `frame-ancestors 'self' <hub>` |
| Manifest for the raw runtime loader | needs `pluginId` and `host` (`ɵloadPluginByUrl` rejects ours: "Invalid plugin manifest"); Plugin Manager adds both when it installs from a URL. `ui.open` and `code` resolve against `host` |
| Permissions | read from the installed-plugins registry, not the manifest: a plugin loaded without installing gets "doesn't have 'content:write' permission". The spike used the built-in all-access id `00000000-0000-0000-0000-000000000000`. **Real install through Plugin Manager is still to be checked by hand.** |
| Read shapes | `penpot.currentPage.findShapes()` → every shape; `type` ∈ `board, rectangle, ellipse, text, group, …`; `x/y` absolute, `parentX/parentY` relative; `parent.id` (`00000000-0000-0000-0000-000000000000` = page root); `getShapeById(id)` |
| Create | `createBoard/createRectangle/createEllipse/createText(text)`; `resize(w,h)`; `board.appendChild(shape)` then set absolute `x/y`; `fills=[{fillColor, fillOpacity}]`, `strokes=[{strokeColor, strokeWidth, strokeOpacity, strokeStyle, strokeAlignment}]`, `borderRadius`, `opacity`, `name` |
| Text | `characters`, `fontSize` and `fontWeight` are **strings**, alignment is **`align`** (`textAlign` throws), `growType` (`fixed`, `auto-width`, `auto-height`), color via `fills` |
| Flex | `board.addFlexLayout()` → `dir, rowGap, columnGap, topPadding, rightPadding, bottomPadding, leftPadding, alignItems, justifyContent, wrap`; read back with `board.flex` |
| Group / lock / tag | `penpot.group([shapes])`, `blocked = true`, `setPluginData(k, v)` / `getPluginData(k)` (readable later through `findShapes`) |
| Remove | `shape.remove()` works, blocked groups included; removing a group in the same call that created it failed once ("invalid string '' for uuid") — remove in a later message |
| Undo block | `id = penpot.history.undoBlockBegin()` (a Symbol) … `undoBlockFinish(id)`: **one Ctrl+Z reverts every create and update inside** |

**Verdict: works.** Remaining manual check: install from `http://localhost:4173/penpot-plugin/manifest.json` in Plugin Manager and grant permissions.
