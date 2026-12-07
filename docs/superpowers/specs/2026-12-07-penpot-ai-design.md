# Penpot designs with AI in HTML Hub — design

Status: for approval · 2026-12-07 · branch `AI-Integration`

Decisions from the user: approach B (hub plugin + hub AI pipeline); AI preview never changes existing shapes;
Penpot's dashboard locked, hub is the only way in; host RAM and Cloudflare Zero Trust admin rights are available.

## Intent

The team wants to do Figma-style UI design (boards, shapes, text, styles, layout) without paying for Figma, inside
HTML Hub, with the same AI help drawings already have: describe what you want in a chat, see the proposed result,
then Apply or Discard. Penpot (open source, MPL-2.0, self-hostable) provides the editor; HTML Hub provides the
file list, sign-in, versions and the AI chat, the way it does for Excalidraw drawings.

## Goals

- A new hub file type, **Design**, backed by a Penpot file. "New design" in the hub creates it; opening it shows the
  Penpot workspace inside a hub page (`/design/<slideId>`), with the hub's top bar (title, Save version, History, AI).
- One sign-in: hub users open Penpot without a separate account or password.
- Versions in the hub: Save version, History, Restore and Download work on `.penpot` exports stored under
  `uploads/`, like `.excalidraw` versions.
- AI chat for allowlisted users that proposes changes to the current Penpot page, shows them, and only keeps them on
  Apply. Same server pipeline as drawing AI edit: locked-down single-turn Claude Code CLI, JSON schema answer,
  validation, layout review, refine rounds, queue, streaming progress, saved chats, model/effort pickers.

## Non-goals (v1)

- AI for prototyping (interactions, flows), components/variants, design tokens, images, vector paths.
- Converting Excalidraw drawings to Penpot or back.
- Penpot's own MCP server (`enable-mcp`). Not deployed.
- Hub-side live sync: Penpot does real-time multi-user editing itself.
- Thumbnails in the hub list.

## Anti-goals (failure even if it works)

- AI writing to a design without the user pressing Apply (Discard must leave the file as it was).
- Users needing to create, pay for or log into a separate Penpot account.
- A design existing only inside Penpot with no copy in hub `uploads/` (lost if Penpot's database is lost).
- Loosening the AI sandbox: the CLI keeps no tools, no MCP, no settings, single turn.

## Constraints (from the current hub)

- Hub runs behind Cloudflare Access (`CF_ACCESS_*`, `APP_HOST`, `FILES_HOST`), one Bun process, SQLite, Docker
  compose with the port bound to loopback and cloudflared in front.
- Editor pages have a strict CSP (`frame-src 'none'`, no third-party origins); this page needs `frame-src` for the
  Penpot host only.
- AI edit config and limits (`CLAUDE_CODE_OAUTH_TOKEN`, `AI_ALLOWED_EMAILS`, one call at a time, queue, timeouts)
  are shared with drawings, not duplicated.
- Penpot facts (from its docs): self-hosted via Docker (frontend, backend, exporter, postgres, valkey); supports
  OIDC login; has an RPC API usable with access tokens; has a Plugin API (plugins run in the open workspace, with an
  optional UI iframe served from the plugin's own origin).

## Approaches considered

| | How AI works | Trade-off |
|---|---|---|
| A. Claude drives Penpot's MCP | Server runs a multi-turn CLI allowed to call `mcp__penpot__*` (mainly `execute_code`, JS in the user's tab) with each user's MCP key | Least code, full Plugin API reach; but AI writes directly (no preview/Apply), no layout review, CLI sandbox must be opened up, Penpot itself calls it slow and error-prone |
| **B. Hub plugin + hub AI pipeline (chosen)** | A hub-made Penpot plugin sends a summary of the page to the hub, the locked CLI returns `{ add, update, delete }`, the server validates and refines, the plugin previews, the user applies | Most work (plugin, schema, converter, review rules); keeps the proven pipeline and safety model |
| C. Penpot only, no hub AI | Users bring their own AI client to Penpot MCP | Almost no work; no AI in the hub |

The user picked **B**: it is the "same method as Excalidraw", and the validation/refine/preview steps are where
plain MCP is weakest.

## Design

### 1. Penpot deployment and sign-in

- Add Penpot services to `docker-compose.yml` (official images, pinned version), reachable at a new
  `PENPOT_HOST` (e.g. `design.<domain>`) through the same cloudflared tunnel and a Cloudflare Access policy matching
  the hub's.
- Penpot login via OIDC with **Cloudflare Access as the OIDC provider** (Access "SaaS application", OIDC).
  Penpot flags: `enable-login-with-oidc`, `disable-login-with-password`, `disable-registration` except via OIDC,
  `disable-email-verification`. Users are matched by email, the same emails as `users.json`.
- All designs live in one Penpot team owned by a hub service account; the hub talks to Penpot's RPC API with that
  account's access token (`PENPOT_ACCESS_TOKEN`, server-side only). Hub users must be members of that team
  (the RPC mechanism for adding them is settled in the spike, see Phase 0).
- Host and access are confirmed: the hub machine has enough RAM for the Penpot services, and the team has admin
  rights in Cloudflare Zero Trust to create the Access SaaS (OIDC) application.
- **Users (builder's call, check while reading):** a hub user signs in to Penpot only with the *first* email in
  their `users.json` entry, so one person is one Penpot account (the Access SaaS app policy allows only those
  emails). The hub adds a user to the team the first time they open a design. A user sync (at startup and every
  `PENPOT_AUTOSAVE_MS`) removes from the team anyone who no longer has an email in `users.json`.
- **Penpot's dashboard is locked (user's decision):** the hub is the only way in. The proxy in front of Penpot
  redirects Penpot's dashboard, project and team routes to the hub; only the workspace of a file (and the routes
  it needs: API, assets, login/OIDC callback) is reachable. Users therefore cannot create, rename, move or delete
  Penpot files or projects outside the hub, and never see the "Archive" project. Hub users get Penpot's editor
  role (not admin/owner).

### 2. Design file type in the hub

- `slides.file_type = 'PENPOT'`, plus columns `penpot_file_id`, `penpot_project_id` (nullable for other types).
- `POST /api/designs { title, categoryId, ownerName? }` → creates a Penpot file in the hub team's project for that
  category (one Penpot project per hub category, created on demand), stores the slide, v1 is an export of the
  empty file.
- `/design/<slideId>`: hub page (built like the drawing editor, own bundle) with the top bar and an iframe of the
  Penpot workspace URL for that file. CSP: `frame-src https://PENPOT_HOST`, everything else as strict as `/draw`.
- Hub list, groups, tags, links, rename, delete work as for any file. Delete in the hub soft-deletes the slide
  and leaves the Penpot file in place (moved to an "Archive" project) so nothing is lost.

### 3. Versions

- **Save version** (button, Ctrl/Cmd+S on the hub top bar): server exports the Penpot file as `.penpot`
  (binfile) through the RPC API, writes `uploads/<category>/<slideId>/v<N>.penpot`, adds `slide_versions`
  (author, required description, sha256, size). Identical export to latest → 409 `no_changes`.
- **Autosave when the last person leaves** (user's decision, like drawings): the `/design/<slideId>` page keeps a
  presence connection to the hub (WebSocket or heartbeat). `PENPOT_LEAVE_GRACE_MS` (default 30 s) after the last
  person leaves, the server exports the file and saves "Autosave" if Penpot's revision changed since the last
  saved version, credited to the last person who had it open. So closing the tab after drawing leaves a fresh
  copy in the hub.
- **Periodic autosave** (safety net for long sessions): every `PENPOT_AUTOSAVE_MS` (default 1 h) the same check runs
  for designs that are open.
- **Restore vN**: imports v N into Penpot as a new file, points the slide at it, archives the old Penpot file, and
  records a new version "Restored vN". Everyone with the design open is told to reload (hub top bar message).
- **Download** (files host): latest saved version as `<title>.penpot`.
- History panel lists versions (no visual compare in v1).

### 4. AI: plugin bridge

- The hub serves a Penpot plugin at `https://APP_HOST/penpot-plugin/manifest.json` ("HTML Hub AI"): plugin code
  (runs in Penpot's plugin sandbox) plus a tiny UI page on the hub origin.
- The **chat stays in the hub page** (sidebar, reusing `AiChat.jsx` and its streaming/progress code). The plugin is
  only a bridge: hub page ⇄ plugin UI via `BroadcastChannel("html-hub-design:<slideId>")` (both on the hub
  origin), plugin UI ⇄ plugin code via Penpot's `ui.sendMessage` / `onmessage`.
- Bridge messages: `hello` (plugin ready, file id, page id), `summary-request` → `summary`, `preview` →
  `previewed`, `apply`, `discard`, `selection` (current selection ids, so "make this blue" works).
- If the plugin is not running, the AI panel shows how to open it (Plugins menu → HTML Hub AI) and stays disabled.

### 5. AI: what the model sees and returns

- Summary of the current page (integers, ≤ 2000 shapes): `id, type (board|rect|ellipse|text|group), name,
  parentId, x, y, width, height`, and when present `fill, stroke, strokeWidth, radius, opacity, text, fontSize,
  fontWeight, textAlign, textColor`, and board `layout` (flex: `direction, gap, padding, alignItems,
  justifyContent`). Coordinates are absolute on the page.
- Answer schema `{ add, update, delete, message, followUp }` like drawings, with design types: `board`, `rect`,
  `ellipse`, `text`; new ids are temporary strings the plugin maps to Penpot ids; `parentId` places a shape in a
  board (new or existing). Updates may change geometry, styles, text, name, parent and board layout.
- Server validation as for drawings: known types/fields only, finite numbers, color strings, update/delete ids
  exist, new ids unique, parents are boards, ≤ 300 per list; invalid entries dropped with reasons.
- Layout review (`src/ai-review.js` gets a design mode): overlaps between siblings in the same board (ignored inside
  flex-layout boards), shapes sticking out of their board, text too large for its box (estimated), new boards
  overlapping other boards. Refine rounds, queue, timeouts, streaming events, chat storage, model/effort and
  "auto" (empty page → `AI_AUTO_NEW`) are reused unchanged.
- Route: the existing `POST /api/slides/:id/ai` accepts design slides and picks the design prompt/schema/review
  by file type; chats are stored the same way.

### 6. AI: preview, Apply, Discard (non-destructive preview — user's decision)

- Penpot is shared in real time, so whatever the preview puts in the file is visible to everyone in it. The preview
  therefore **never touches existing shapes**. It only adds one locked group, "AI preview — not applied", on top of
  the page, containing:
  - the new shapes as they would be;
  - for each updated shape, a semi-transparent copy showing the new state (the original stays untouched);
  - for each deleted shape, a red outline over it (the shape itself stays).
- **Apply**: remove the preview group, then perform the real changes (create, update, delete) on the file as it is
  *now*, inside one undo block, so one Ctrl/Cmd+Z reverts the AI edit. Shapes changed or deleted by someone else
  since the preview are skipped, and the chat says which.
- **Discard**: remove the preview group. Existing shapes were never changed, so nothing else has to be restored.
- **Leftovers**: the server keeps a record of open previews (slide, message, preview group id). When the design is
  opened again, or the plugin reconnects, a leftover preview group is removed and the message is marked discarded.
  The preview group's name and plugin-data tag also let the export step strip it.
- **Versions while a preview is open**: Save version is refused (as for drawings), and Autosave skips that design
  until the preview is applied or discarded.
- The chat stores applied/discarded on the message, as today.

## Phases

0. **Spike (throwaway, ~2 days):** Penpot in compose + Cloudflare Access OIDC login; workspace inside a hub iframe
   (framing headers, cookies, same-site); which Penpot routes the dashboard lock must redirect without breaking
   the workspace; RPC create/export/import with an access token; adding and removing a team member; a minimal plugin that reads the page and draws a rectangle, talking to a hub page via BroadcastChannel.
   Each item: works / workaround / blocker. Plan for phases 1–3 is adjusted with the results.
1. **Designs without AI:** compose, SSO, `PENPOT` file type, create/open/list/delete, Save version, History,
   Restore, Download, Autosave, docs in `IMPLEMENTATION_PLAN.md`, tests (RPC calls stubbed).
2. **AI bridge and basic shapes:** plugin, summary, schema, validation, preview/Apply/Discard, chat in the design page.
3. **AI quality:** design layout review + refine, flex layout boards, prompt tuning on sample tasks
   (login screen, dashboard card, landing hero).

## Configuration (new)

`PENPOT_HOST`, `PENPOT_PUBLIC_URI`, `PENPOT_INTERNAL_URI` (hub → backend, inside compose), `PENPOT_ACCESS_TOKEN`,
`PENPOT_TEAM_ID`, `PENPOT_AUTOSAVE_MS`, `PENPOT_LEAVE_GRACE_MS`, Penpot's own secrets (`PENPOT_SECRET_KEY`, DB password, OIDC client
id/secret). Design pages are off (button hidden) when `PENPOT_HOST` is unset, so the hub still starts without Penpot.

## Left to the builder

- Exact Penpot RPC command names and payloads (export/import binfile, create file/project, team membership) and
  the Penpot version to pin; verify in the spike.
- Plugin API details (undo blocks, flex layout setters, text styling), bundle layout for the plugin.
- Retry/timeout handling for RPC calls, test doubles for Penpot.
- Hub UI details of the top bar and history panel, following the drawing editor's look.
