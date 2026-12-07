# Penpot Designs (Phase 0–1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Penpot runs next to HTML Hub with one sign-in, and the hub has a **Design** file type (create, open in
an embedded Penpot workspace, versions, restore, download, autosave). No AI yet.

**Architecture:** Penpot runs as extra compose services behind a small nginx "gate" that only exposes the
workspace. The hub owns the file list and talks to Penpot's RPC API server-side through `src/penpot-client.js`
with a service-account token. Versions are `.penpot` exports stored under `uploads/` like `.excalidraw` versions;
"did it change" is Penpot's file revision number (`revn`), not the export bytes.

**Tech Stack:** Bun 1.4, `bun:sqlite`, `bun test`, React (existing editor build), Penpot (official Docker
images, version pinned in Task 0), nginx, Cloudflare Access (OIDC SaaS app).

**Spec:** `docs/superpowers/specs/2026-12-07-penpot-ai-design.md`

**Scope:** Phases 0 and 1 of the spec. Phases 2–3 (plugin bridge, AI) get their own plan after Task 0's results,
because the Plugin API details they depend on are only confirmed by the spike.

## Global Constraints

- Hub must still start and pass all existing tests when `PENPOT_HOST` is unset; design features are then hidden.
- `PENPOT_ACCESS_TOKEN` never reaches the browser, a response body or a log line.
- Penpot login: OIDC via Cloudflare Access SaaS app; `disable-login-with-password`, registration only via OIDC.
- One sign-in email per person: the first email of the `users.json` entry.
- Hub users get Penpot's editor role, never admin/owner.
- Penpot's dashboard, project and team routes are not reachable; the hub is the only way in.
- Delete in the hub archives the Penpot file (project "Archive"); nothing in Penpot is hard-deleted.
- Autosave after the last person leaves: `PENPOT_LEAVE_GRACE_MS` default 30000. Periodic: `PENPOT_AUTOSAVE_MS`
  default 3600000, only for designs that are open.
- Version description rules and `slide_versions` shape are the same as drawings (required, ≤ 300 chars).
- Builder's addition: every Penpot RPC call has a timeout `PENPOT_TIMEOUT_MS` (default 30000); failure → 502
  `{ code: "penpot_unavailable" }` and no hub row or file is left half-written.

## Review Focus

1. Penpot down or slow during create/save/restore → hub answers 502 `penpot_unavailable` within the timeout and
   leaves no slide row, version row or file behind (tests in Tasks 3 and 4).
2. Export bytes differ between two exports of an unchanged file → Save must still say `no_changes`; compare `revn`
   (test in Task 4).
3. Someone restores while others have the design open → their page learns the Penpot file changed and offers a
   reload (test in Task 6: presence response carries the new `penpotFileId`).
4. Last person leaves and someone rejoins within the grace period → no autosave fires (test in Task 6).
5. A deleted design opened from an old link → 404 page, never the archived Penpot workspace (test in Task 5).

## File Structure

- `deploy/penpot/` — compose fragment env, nginx gate config (`gate.conf`) — Task 8
- `src/penpot-client.js` — RPC wrapper, the only code that knows Penpot command names — Task 1
- `src/designs.js` — design logic (create, save, restore, archive, membership, presence, autosave), dependencies
  injected (`db`, `penpot`, `appendVersion`, clock) — Tasks 3–6
- `src/server.js` — config, migration, routes, `getSlide`, CSP; delegates to `src/designs.js`
- `src/design/main.jsx`, `src/design/styles.css` — `/design/<id>` page — Task 7
- `scripts/build-editor.js` — second entry → `public/editor/design.html` — Task 7
- `public/index.html` / `public/hub-view.js` — New design button, design rows — Task 7
- `tests/helpers.js` — `startFakePenpot()`; `tests/penpot-client.test.js`, `tests/designs.test.js`

---

### Task 0: Spike (throwaway branch `spike/penpot`)

**Files:**
- Create: `docs/superpowers/specs/2026-12-07-penpot-spike-results.md` (the only thing merged)

Each item ends as **works / workaround / blocker**, with exact names, values and commands in the results doc.

- [ ] **Step 1:** Run Penpot (latest stable official images) with Postgres and Valkey in compose; record the version to pin.
- [ ] **Step 2:** Create the Cloudflare Access SaaS OIDC app; configure Penpot OIDC env (`PENPOT_OIDC_*`,
  flags); sign in through it with an allowed email; confirm a non-listed email is refused. Record the exact env.
- [ ] **Step 3:** Load the workspace URL of a file in an iframe on a page served from the hub host; record which
  headers (X-Frame-Options / CSP `frame-ancestors`) must be changed at the gate and that cookies work
  (hub and Penpot on sibling subdomains).
- [ ] **Step 4:** List the URL paths the workspace needs (API, assets, fonts, websockets, OIDC callback, exporter)
  and the dashboard/team/settings paths to redirect; confirm the workspace still works with only the allowlist.
  Note: Penpot is a single-page app, so also check client-side navigation to the dashboard (e.g. the logo link)
  and how the gate/page handles it.
- [ ] **Step 5:** With a service-account access token, call the RPC API: create project, create file, get file
  (record where `revn` lives), export binfile, import binfile, move file between projects, add a member with the
  editor role without the invitee accepting an email (record the command or the fallback), remove a member.
  Record each command name, payload and response shape, and whether two exports of an unchanged file are byte-identical.
- [ ] **Step 6:** Minimal plugin served from the hub host: reads the current page's shapes, draws a rectangle, and its
  UI page exchanges messages with the hub page via `BroadcastChannel`. Record install steps (per user? preinstall?)
  and whether a plugin can be opened automatically.
- [ ] **Step 7:** Measure RAM of the Penpot services idle and while editing. Write the results doc; update Tasks
  1–8 below where results differ (command names in Task 1, gate routes in Task 8). Commit the doc on `AI-Integration`.

```bash
git add docs/superpowers/specs/2026-12-07-penpot-spike-results.md docs/superpowers/plans/2026-12-07-penpot-designs-phase-0-1.md
git commit -m "docs: Penpot spike results"
```

**Gate:** a **blocker** on Steps 2, 3 or 5 stops the plan; bring it back to the user before Task 1.

---

### Task 1: Penpot RPC client and a fake Penpot for tests

**Files:**
- Create: `src/penpot-client.js`, `tests/penpot-client.test.js`
- Modify: `tests/helpers.js` (add `startFakePenpot`)

**Interfaces:**
- Produces:
  - `createPenpotClient({ baseUrl: string, token: string, timeoutMs: number, fetch?: typeof fetch }) → PenpotClient`
  - `PenpotClient`:
    `createProject(teamId, name) → Promise<{ id }>`,
    `createFile(projectId, name) → Promise<{ id }>`,
    `getRevision(fileId) → Promise<number>`,
    `exportFile(fileId) → Promise<Uint8Array>`,
    `importFile(projectId, name, bytes) → Promise<{ id }>`,
    `moveFile(fileId, projectId) → Promise<void>`,
    `listMembers(teamId) → Promise<Array<{ profileId, email, role }>>`,
    `addMember(teamId, email, role = "editor") → Promise<void>`,
    `removeMember(teamId, profileId) → Promise<void>`
  - `class PenpotError extends Error { status: number, code: "penpot_unavailable" | "penpot_rejected" }`
  - `startFakePenpot() → { baseUrl, state: { projects, files, members, calls }, failNext(status|"timeout"), bumpRevision(fileId), stop() }`,
    in-memory, same RPC paths and shapes recorded in Task 0.

- [ ] **Step 1: Write failing tests** in `tests/penpot-client.test.js`:
  - `createFile then getRevision returns 0`; `exportFile returns the bytes importFile accepts`
  - `sends the token as "Authorization: Token <token>"` (or the header Task 0 recorded) and never puts it in the URL
  - `failNext(500) → rejects PenpotError code "penpot_unavailable"`; `failNext(400) → code "penpot_rejected"`
  - `failNext("timeout") with timeoutMs 200 → rejects within 1000 ms, code "penpot_unavailable"`
  - `error messages never contain the token`
- [ ] **Step 2:** `bun test tests/penpot-client.test.js` → FAIL (module missing).
- [ ] **Step 3:** Implement `src/penpot-client.js` (fetch + `AbortSignal.timeout`, command names from Task 0) and
  `startFakePenpot` in `tests/helpers.js` (`Bun.serve`, like `startCertsServer`).
- [ ] **Step 4:** `bun test tests/penpot-client.test.js` → PASS.
- [ ] **Step 5:** Commit `feat: Penpot RPC client`.

---

### Task 2: Config, schema, and the Design file type

**Files:**
- Modify: `src/server.js` (config block near line 16–50, `migrateDatabase` ~2958, `getSlide` ~917, `/api/auth/me`),
  `.env.example`, `tests/helpers.js` (strip `PENPOT_*` from the parent env like the AI vars)
- Create: `tests/designs.test.js`

**Interfaces:**
- Produces: `DESIGN_FILE_TYPE = "PENPOT"`; config `PENPOT_HOST, PENPOT_PUBLIC_URI, PENPOT_INTERNAL_URI,
  PENPOT_ACCESS_TOKEN, PENPOT_TEAM_ID, PENPOT_TIMEOUT_MS, PENPOT_AUTOSAVE_MS, PENPOT_LEAVE_GRACE_MS`;
  `designsEnabled` (all of host/internal URI/token/team set); slide columns `penpot_file_id TEXT`,
  `penpot_revn INTEGER` (revn of the latest saved version); table
  `penpot_projects(category_id TEXT PRIMARY KEY, project_id TEXT NOT NULL)`; `slide_versions.penpot_revn INTEGER`;
  `getSlide` → `isDesign`, `url: "/design/<id>"` for designs; `/api/auth/me` → `designsEnabled: boolean`.

- [ ] **Step 1: Failing tests** in `tests/designs.test.js`:
  - `starts without PENPOT_* and /api/auth/me has designsEnabled false`
  - `with PENPOT_* pointing at startFakePenpot, designsEnabled is true`
  - `PENPOT_HOST set but token missing → designsEnabled false, server still starts, log names the missing var`
  - `the token never appears in /api/auth/me or the startup log`
- [ ] **Step 2:** `bun test tests/designs.test.js` → FAIL.
- [ ] **Step 3:** Implement config, migration (follow the `PRAGMA table_info` pattern), `getSlide` fields, `/api/auth/me`.
  Document every new variable in `.env.example`.
- [ ] **Step 4:** `bun test` → all PASS (existing suites unchanged).
- [ ] **Step 5:** Commit `feat: Design file type config and schema`.

---

### Task 3: Create a design

**Files:**
- Create: `src/designs.js`
- Modify: `src/server.js` (`appendVersion` ~1328 takes the extension; route `POST /api/designs`), `tests/designs.test.js`

**Interfaces:**
- Consumes: `PenpotClient` (Task 1), schema (Task 2).
- Produces:
  - `appendVersion(slideId, { content, author, description, eventType, extension = ".excalidraw", penpotRevn = null })`
    (existing callers unchanged)
  - `createDesignService({ db, penpot, teamId, uploadDir, appendVersion, now }) → DesignService` with
    `createDesign({ title, categoryId, owner, author }) → Promise<slide>` (later tasks add methods)
  - `POST /api/designs { title, categoryId, ownerName? }` → 201 `{ slide }`; 503 `{ code: "designs_disabled" }` when off.

- [ ] **Step 1: Failing tests:**
  - `POST /api/designs creates a Penpot file in the category's project and a slide with currentVersion 1`
  - `v1 is stored as uploads/<category>/<slideId>/v1.penpot with the exported bytes; slide_versions row has penpot_revn 0`
  - `a second design in the same category reuses the project (fake records one createProject)`
  - `Penpot fails on createFile → 502 penpot_unavailable, no slide row, no directory under uploads`
  - `Penpot fails on export after createFile → 502, no slide row; the orphan Penpot file is moved to Archive (fake shows moveFile)`
  - `designs disabled → 503 designs_disabled`
  - `GET /api/slides/:id → isDesign true, url /design/<id>`
- [ ] **Step 2:** `bun test tests/designs.test.js` → FAIL.
- [ ] **Step 3:** Implement. Penpot calls first, then one SQLite transaction for slide + version + file write
  (same order as `createDrawing`). Archive project is found or created like a category project under key `"__archive"`.
- [ ] **Step 4:** `bun test` → PASS (drawing suites prove `appendVersion` unchanged for them).
- [ ] **Step 5:** Commit `feat: create Penpot-backed designs`.

---

### Task 4: Save version, restore, download

**Files:**
- Modify: `src/designs.js`, `src/server.js` (`handleVersionCreate`, `handleVersionRestore`, `handleVersionContent`,
  `handleFileRequest` branch on `DESIGN_FILE_TYPE`), `tests/designs.test.js`

**Interfaces:**
- Produces on `DesignService`:
  - `saveVersion(slideId, { author, description, eventType = "saved" }) → Promise<{ version } | { code: "no_changes" }>`
  - `restoreVersion(slideId, version, { author, description? }) → Promise<{ version, penpotFileId }>`
- `POST /api/slides/:id/versions { description }` → 201 `{ version, currentVersion }` / 409 `no_changes`
- `POST /api/slides/:id/versions/:n/restore` → 201 `{ version, currentVersion, penpotFileId }`
- `GET /api/slides/:id/versions/:n?download=1` and the files host → `application/octet-stream`,
  `attachment; filename="<title>-v<n>.penpot"` / `"<title>.penpot"`

- [ ] **Step 1: Failing tests:**
  - `save after bumpRevision → 201 version 2, file v2.penpot, penpot_revn = new revn`
  - `save with unchanged revn → 409 no_changes even if the fake's export bytes differ each call`
  - `save with empty description → 400 "Describe what you changed"`
  - `restore v1 → new Penpot file imported from v1.penpot, slide.penpot_file_id points at it, old file moved to Archive, version "Restored v1"`
  - `restore when import fails → 502, slide still points at the old file, no new version`
  - `files host download of a design → latest .penpot with attachment disposition`
  - `save when Penpot is down → 502 penpot_unavailable, current_version unchanged, no v<N>.penpot left`
- [ ] **Step 2:** `bun test tests/designs.test.js` → FAIL.
- [ ] **Step 3:** Implement. Unsaved Penpot edits before a restore are first saved as "Unsaved edits (kept before
  restore)" when revn changed, mirroring drawings.
- [ ] **Step 4:** `bun test` → PASS.
- [ ] **Step 5:** Commit `feat: versions, restore and download for designs`.

---

### Task 5: Delete (archive) and team membership

**Files:**
- Modify: `src/designs.js`, `src/server.js` (`handleSlideDelete`, `seedUsers` hook, startup), `tests/designs.test.js`

**Interfaces:**
- Produces on `DesignService`:
  - `archive(slideId) → Promise<void>` (called by `handleSlideDelete` for designs; soft-delete runs only if it succeeds)
  - `ensureMember(user) → Promise<void>` — adds `user`'s first email with role editor if missing
  - `syncMembers(users) → Promise<{ removed: string[] }>` — removes team members whose email is no longer a first
    email in `users.json`; never removes the service account
  - `openSession(slideId, user) → Promise<{ workspaceUrl, penpotFileId }>`; route
    `POST /api/slides/:id/design-session` → 200 `{ workspaceUrl, penpotFileId }`

- [ ] **Step 1: Failing tests:**
  - `delete a design → Penpot file moved to Archive, slide soft-deleted`
  - `delete when moveFile fails → 502, slide not deleted`
  - `design-session for a deleted design → 404` (Review Focus 5)
  - `design-session adds the user's first email as editor once; second call adds nothing`
  - `a user whose second email signed in still gets their first email added`
  - `syncMembers removes "former@…" (no emails in users.json) and keeps the service account`
  - `startup runs syncMembers; Penpot down at startup → logged, server still starts`
- [ ] **Step 2:** FAIL. **Step 3:** Implement; run `syncMembers` at startup and every `PENPOT_AUTOSAVE_MS`.
- [ ] **Step 4:** `bun test` → PASS. **Step 5:** Commit `feat: archive designs and sync Penpot team members`.

---

### Task 6: Presence and autosave

**Files:**
- Modify: `src/designs.js`, `src/server.js` (route, timers, SIGTERM handling), `tests/designs.test.js`

**Interfaces:**
- Produces on `DesignService`: `heartbeat(slideId, user, tabId, { leaving = false }) → { penpotFileId, others: string[] }`,
  `tick(now)` (runs due autosaves; called by a timer every 5 s, by tests directly via short env values).
- Route `POST /api/slides/:id/presence { tabId, leaving? }` → 200 `{ penpotFileId, others }`
  (page sends every 10 s and `navigator.sendBeacon` with `leaving: true` on `pagehide`).
- A tab with no heartbeat for 30 s counts as gone.

- [ ] **Step 1: Failing tests** (env `PENPOT_LEAVE_GRACE_MS=200`, `PENPOT_AUTOSAVE_MS=1000`):
  - `last tab leaves, revn changed → after grace an "Autosave" version credited to that user`
  - `last tab leaves, revn unchanged → no version`
  - `someone rejoins within the grace → no autosave` (Review Focus 4)
  - `tab stops heartbeating (no leaving flag) → treated as gone after the timeout, then autosave`
  - `open design with changed revn → periodic autosave after PENPOT_AUTOSAVE_MS; a design nobody has open is not exported`
  - `after another user's restore, heartbeat returns the new penpotFileId` (Review Focus 3)
  - `Penpot down during autosave → logged, retried on the next tick, no partial version`
- [ ] **Step 2:** FAIL. **Step 3:** Implement (in-memory presence, single process as for live drawings).
- [ ] **Step 4:** `bun test` → PASS. **Step 5:** Commit `feat: autosave designs when the last person leaves`.

---

### Task 7: Design page and hub list

**Files:**
- Create: `src/design/main.jsx`, `src/design/styles.css`
- Modify: `scripts/build-editor.js` (second entry, writes `public/editor/design.html`), `src/server.js`
  (`/design/<id>` route, `DESIGN_CSP`), `public/index.html` / `public/hub-view.js` (New design button when
  `designsEnabled`), `tests/designs.test.js`, `tests/hub-view.test.js`

**Interfaces:**
- Consumes: routes from Tasks 3–6.
- `DESIGN_CSP` = `EDITOR_CSP` with `frame-src https://<PENPOT_HOST>` (only that origin).
- Page: top bar (title, Save version with description dialog + Ctrl/Cmd+S, History list with Restore and Download,
  "Back to hub"), full-size iframe of `workspaceUrl`, heartbeat every 10 s, reload banner when `penpotFileId` changes.
  Look follows the drawing editor's top bar and history panel (`src/editor/panels.jsx`).

- [ ] **Step 1: Failing tests:**
  - `GET /design/<id> → 200, CSP frame-src is exactly https://<PENPOT_HOST>, frame-ancestors 'none'`
  - `GET /design/<id> when designs disabled → 404`
  - `hub-view renders a design row linking to /design/<id>` (in `tests/hub-view.test.js`)
- [ ] **Step 2:** FAIL. **Step 3:** Implement.
- [ ] **Step 4:** `bun test` → PASS; `bun run build:editor` succeeds and prints both entries.
- [ ] **Step 5:** Manual check against the spike's Penpot: create design from the hub, draw, Save version, close the
  tab, see "Autosave" appear after ~30 s, Restore v1, Download.
- [ ] **Step 6:** Commit `feat: design page with embedded Penpot workspace`.

---

### Task 8: Deployment and docs

**Files:**
- Modify: `docker-compose.yml` (Penpot services under profile `penpot`, pinned version from Task 0; `penpot-gate`
  nginx bound to `127.0.0.1:${PENPOT_HOST_PORT:-9001}`), `.env.example`, `HOST_SETUP_CHECKLIST.md`
  (Access SaaS app, tunnel ingress for `PENPOT_HOST`, service account + token, team id), `IMPLEMENTATION_PLAN.md`
  (new "Penpot designs" section), `Dockerfile` (copy `src/design`)
- Create: `deploy/penpot/gate.conf`

- [ ] **Step 1:** Write `gate.conf`: proxy the allowlisted paths from Task 0 to `penpot-frontend`, redirect
  dashboard/team/settings paths to `https://<APP_HOST>/`, set the framing headers Task 0 recorded so only
  `https://<APP_HOST>` may frame Penpot.
- [ ] **Step 2:** `docker compose --profile penpot config` → valid; `docker compose --profile penpot up -d` → all healthy.
- [ ] **Step 3:** Smoke: a dashboard URL recorded in Task 0 ends on the hub (Penpot routes with `#/...` fragments never
  reach nginx, so use whatever mechanism Task 0 found for them, and check it in a browser, not with curl); the
  workspace of a hub design loads inside `/design/<id>`; Penpot login with a non-listed email is refused.
- [ ] **Step 4:** `bun test` → PASS.
- [ ] **Step 5:** Commit `build: run Penpot next to the hub behind a gate`.
