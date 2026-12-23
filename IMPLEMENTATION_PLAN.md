# HTML Hub Implementation Plan

## Target architecture

- Single Docker app on the Pop!_OS host, bound to `127.0.0.1:4173` only (`HOST_PORT` overrides).
- `cloudflared` on the same host exposes two public hostnames, both pointing at the app:
  - `APP_HOST` (e.g. `html-hub.<zone>`): SPA + JSON API.
  - `FILES_HOST` (e.g. `html-hub-files.<zone>`): uploaded files only.
- Both hostnames sit behind one Cloudflare Access application (Google login, email allowlist).
- SQLite persisted at `./data/html-hub.sqlite`.
- Uploaded files persisted under `./uploads/`.
- Categories managed in the UI and stored in SQLite (`categories.json` only seeds new ids on startup).

## Authentication

- Cloudflare Access authenticates users with Google before requests reach the app.
- The app verifies the `Cf-Access-Jwt-Assertion` header on every API and file request:
  RS256 signature against `<CF_ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` (cached, refetched on unknown `kid`),
  `iss` = team domain, `aud` ∈ `CF_ACCESS_AUD`, `exp`/`nbf` with 60s skew.
- The token's `email` must match an active user in `users.json` (`[{ name, emails: [...] }]`, case-insensitive).
  A user may have several sign-in addresses (e.g. personal Gmail + work account); all map to the same user.
  The legacy `"email": "..."` (string or array) is still accepted. Addresses are stored in `user_emails`.
  - Missing/invalid token → 401. Valid token, email not listed → 403.
  - Users without `email` can be slide owners but cannot sign in.
  - Users removed from `users.json` are deactivated on the next restart.
- No passwords and no app sessions. Sign-out is `/cdn-cgi/access/logout`.
- The server refuses to start unless `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `APP_HOST` and `FILES_HOST` are set.
- Local dev only: `AUTH_DEV_EMAIL=<email>` skips token verification. Allowed only when `NODE_ENV` is exactly
  `development` or `test`; any other value makes the server refuse to start.

## File serving

- Files are served only from `FILES_HOST` at `/<slideId>`, looked up in SQLite (never by disk path).
  Deleted slides return 404. Only `GET`/`HEAD`.
- Response headers: explicit `Content-Type`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `Cache-Control: private, no-store`, `Cross-Origin-Resource-Policy: same-origin`.
- HTML/HTM: inline, `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; frame-ancestors 'none'`
  (no `allow-same-origin`, so uploaded scripts run in an opaque origin).
- PDF: inline. ZIP/PPT: `attachment` with the original file name (RFC 5987).
- `?download=1` serves any file as an `attachment`. For types that open in the browser (HTML, PDF, previews) the
  slide's `downloadUrl` points there, and the "⋯" menu shows Download.
- MD/MARKDOWN/DOCX: rendered to a read-only HTML page (`src/document-preview.js`: `Bun.markdown` with the GFM tag
  filter, `mammoth` for Word) served with a script-free CSP (`sandbox` without `allow-scripts`, `default-src 'none'`,
  inline styles, `data:`/`https:` images). Uploads of `.docx` files that mammoth cannot read are rejected with 400. Rendered pages
  are cached in memory (20 most recent, at most 100 MB of text, keyed by path + mtime + size).
- PPTX: same page and CSP; `src/pptx-preview.js` draws each slide as static HTML + SVG (text, pictures, shapes, groups,
  tables, SmartArt, theme/layout/master inheritance). Not drawn: charts (labelled box), EMF/WMF pictures, effects,
  animations. Hidden slides and speaker notes are left out. Limits per deck: 50 MB of XML, 40 MB of pictures. Unreadable
  or password-protected decks are accepted and answer 422 with a page that offers the download.
- Without `FILES_HOST` (dev only) files are served from `/f/<slideId>` on the app host with the same headers.

## API contract

All endpoints except `/api/health` require a valid Access token for a listed email.
Non-GET/HEAD API requests must carry an `Origin` header whose host equals `APP_HOST` (else 403).

- `GET /api/health` — app health, no auth, any host.
- `GET /api/auth/me` — `{ user: { id, name, email }, aiEnabled }`, or 401/403 `{ user: null, error, email }`.
  `aiEnabled` is true only when AI edit is configured and this sign-in email is on `AI_ALLOWED_EMAILS`.
- `GET /api/categories` — active categories with slide counts, in server order.
- `POST /api/categories` — JSON `{ name, description? }`. Name 1–60 chars, unique (case-insensitive) among active
  categories; id is a slug of the name (diacritics stripped, `-2`, `-3`… on collision). Re-using the id of a deleted
  category restores it. New categories go last.
- `PATCH /api/categories/:id` — JSON `{ name?, description? }`. The id never changes (it is part of upload paths).
- `DELETE /api/categories/:id` — JSON `{ moveTo? }`. Soft delete. If the category has live slides, `moveTo` (another
  active category) is required and all its slides are moved there (409 with `slideCount` otherwise). The last active
  category cannot be deleted.
- `GET /api/users` — active users `{ id, name }` (for the owner picker).
- `GET /api/slides[?category=]` — slide metadata; `url` is `https://<FILES_HOST>/<slideId>`.
- `POST /api/slides` — multipart `categoryId`, `title`, `tags`, `ownerName`, `file`.
- `DELETE /api/slides/:id` — soft delete; the file stops being served immediately.

## Categories

- Any signed-in member can create, rename and delete categories. Every change is recorded in `category_events`
  (`category_id`, `user_id`, `event_type` = created | restored | updated | deleted, `details` JSON with before/after
  values and moved slide counts) so mistakes can be traced and reverted by hand.
- Display order is per user and per browser: drag in the sidebar (or ▲▼ in *Manage*) saves an id list in
  `localStorage` under `html-hub:category-order:<email>`. New categories appear at the end; deleted ones are dropped;
  *Reset order* returns to the server order. Logic lives in `public/category-order.js`.

## Hub navigation

- The hub shows one category at a time (master–detail). The sidebar (sticky, scrolls on its own when long; a
  horizontal chip bar on phones) lists *All* plus every category in the user's order with slide counts.
- The selection lives in the URL hash (`/#loyalty`, `/#all`), so links can be shared and Back/Forward work.
  Without a hash the hub opens the category this user viewed last (`localStorage`
  `html-hub:last-category:<email>`), else the first one. Unknown/deleted categories fall back the same way.
- Search covers every category and groups matches by category; picking a category ends the search.
- Upload / New drawing default to the category being viewed; after uploading elsewhere the hub switches to that
  category. Logic lives in `public/hub-view.js` (unit-tested).

## Excalidraw drawings

- Uploads ending in `.excalidraw`, `.excalidraw.png` or `.excalidraw.svg` (exported with "Embed scene") become
  drawings (`file_type = EXCALIDRAW`). PNG/SVG payloads are decoded server-side (`src/excalidraw-format.js`) and
  stored as plain JSON; the uploaded PNG/SVG is kept next to it as `original.excalidraw.png|svg`.
- *New drawing* creates an empty scene (v1 "Created").
- Every save writes an immutable `uploads/<category>/<slideId>/v<N>.excalidraw`, a `slide_versions` row
  (author, required description ≤ 300 chars, sha256, size) and moves `slides.current_version` / `file_path`.
  The files-host link always serves the latest version as `<title>.excalidraw`.
- Saves send the `baseVersion` they started from. If someone saved in between: 409 `{ code: "conflict", latest }`
  unless `force: true`. Identical content: 409 `{ code: "no_changes" }`. Restore copies an old version into a new one.
- The editor (`/draw/<slideId>`) is React + `@excalidraw/excalidraw` 0.18.1, bundled by `scripts/build-editor.js`
  into `public/editor/` (gitignored; built in the Docker image). It is self-hosted (fonts included) and served with a
  strict CSP: `script-src 'self'`, no eval, no third-party origins, `frame-src 'none'`; web embeds are disabled.
  Build output names are content-hashed and cached as immutable; `draw.html`/`config.js` are not cached.
- Editor features: live editing with everyone who has the drawing open (see Live editing), Save version
  (Ctrl/Cmd+S) with description, History panel, side-by-side compare of any version with the previous one
  (added = green, changed = orange, removed = red, clickable change list, shared viewport), restore for
  everyone, and AI edit for allowlisted users (see below).
- Diff logic is pure and unit-tested (`src/editor/diff.js`): bookkeeping fields (`version`, `versionNonce`,
  `updated`, `seed`, `index`, `boundElements`) are ignored; labels in containers are folded into the container.

### Drawing API

- `POST /api/drawings` — JSON `{ title, categoryId, ownerName? }` → new blank drawing.
- `GET /api/slides/:id` — slide metadata (`isDrawing`, `currentVersion`, `url` = editor for drawings, `downloadUrl`).
- `GET /api/slides/:id/versions` — `{ currentVersion, versions: [{ version, description, authorName, createdAt, fileSize }] }`.
- `GET /api/slides/:id/versions/:n[?download=1]` — scene JSON of version n.
- `POST /api/slides/:id/versions` — `{ description }` → 201 `{ version, currentVersion }`: saves the live copy
  ("Save version"); 409 `no_changes` if it matches the latest version. API clients may instead send
  `{ baseVersion, description, scene, force? }` (409 `conflict` if not based on the latest version); that scene then
  replaces the live copy for everyone, after unsaved live edits are kept as a version.
- `POST /api/slides/:id/versions/:n/restore` — `{ description? }` → new version with v n's content. Unsaved live
  edits are kept as a version first; the restored scene becomes the live copy for everyone.
- `GET /api/slides/:id/live` — WebSocket upgrade for live editing (see below).
- `GET|PUT /api/slides/:id/live/files/:fileId` — images of the live copy (`{ mimeType, dataURL, created }`).
- `POST /api/slides/:id/ai` — `{ prompt, elements, conversationId? }` → `{ add, update, delete, message, followUp, refine, conversation, messages }`
  (see AI edit). Stores the chat turn; never saves the drawing.
- `GET /api/slides/:id/ai/conversations` — the current user's chats on this drawing, newest first.
- `GET /api/slides/:id/ai/conversations/:cid` — `{ conversation, messages }`.
- `DELETE /api/slides/:id/ai/conversations/:cid` — deletes the chat and its messages.

## Live editing (drawings)

Everyone who opens a drawing edits one shared **live copy**; there is no Save-and-F5 cycle.

- Transport: one WebSocket per open editor, `GET /api/slides/:id/live`, on the app host. The handshake goes through
  the normal Cloudflare Access check plus an `Origin` check (no cross-site WebSocket hijacking); deleted drawings
  and other file types are refused. The socket closes when the Access token expires and the client reconnects,
  which re-checks the sign-in. The editor CSP allows `wss://APP_HOST`. Clients ping every 25 s (Cloudflare drops
  idle WebSockets after ~100 s).
- Sync (`src/live.js` server, `src/editor/live.js` browser): clients send only elements whose `version` is newer
  than what the server has; the server merges per element with Excalidraw's rule (higher `version` wins, on a tie
  the lower `versionNonce`) and relays accepted elements to the others. Deletions are tombstones (`isDeleted`).
  The browser merges incoming elements with Excalidraw's `reconcileElements` and applies them without history, so
  Ctrl/Cmd+Z only undoes your own edits. The background color syncs too. Images go over HTTP
  (`/live/files/:fileId`); the socket announces new ones (`file-added`).
- Presence: other people's cursors, name tags and selections on the canvas (Excalidraw `collaborators`), avatars
  in the top bar.
- Storage: the live copy (with tombstones) is written to `live.excalidraw` next to the versions at most every
  `LIVE_PERSIST_MS` (default 1500) and on shutdown (SIGTERM/SIGINT), so it survives restarts. `slides.live_updated_at`
  feeds the hub's "updated" column.
- Versions stay named checkpoints: **Save version** snapshots the live copy on the server (tombstones and unused
  images dropped). "Edited since vN" compares what is visible (bookkeeping fields such as `version` and `index` are
  ignored, so Excalidraw re-measuring text on open is not an edit).
- Autosave: `LIVE_AUTOSAVE_GRACE_MS` (default 30 s) after the last person leaves, an edited live copy is saved as
  **"Autosave (live edits)"**, credited to the last person who edited. Live copies found at startup get the same check.
- Restores (and whole-scene API saves) bump the room's `epoch` and send `reset`: every editor loads the new scene,
  and updates still tagged with the old epoch are ignored.
- Offline: edits keep working locally and are sent when the socket is back (the client resends everything the
  server is missing). While offline they are also backed up in `localStorage`; a backup that never made it is
  offered as "Merge them in" on the next visit.
- Limits: `LIVE_MAX_MESSAGE_BYTES` (default 16 MB per message), `LIVE_MAX_FILE_BYTES` (default 20 MB per image),
  `MAX_SCENE_BYTES` for the whole live copy, 20 000 elements, and a per-socket message rate limit.
- Single process: rooms live in memory, so the app must run as one instance (as it does today).
- Known limits: two people changing the same element at once keep one whole element (the higher version), not a
  field-by-field merge; undo can revert an element someone else has since changed; Compare and History show
  saved versions only.

## AI edit (drawings)

- An allowed user types a prompt in the editor's **AI** panel. The server runs the Claude Code CLI once, headless,
  on the owner's Claude subscription, and returns a list of changes. The browser applies them to the open canvas
  as one undoable step (`updateScene` with `CaptureUpdateAction.IMMEDIATELY`); applied changes are ordinary edits
  and reach everyone through live sync. A preview is local to the person who asked: it is not shared, and other
  people's edits arriving meanwhile are held back and merged in on Apply/Discard (on Apply the answer is re-applied
  to the current drawing). The AI itself never writes the drawing, its live copy or `slide_versions`.
- Configuration (all optional; the server starts without them):
  - `CLAUDE_CODE_OAUTH_TOKEN` — from `claude setup-token` (the owner's personal subscription credential).
  - `AI_ALLOWED_EMAILS` — comma-separated sign-in emails allowed to use it.
  - `AI_MODEL_CHOICES` (default `sonnet,opus`), `AI_EFFORT_CHOICES` (default `low,medium,high`) — what a chat can
    pick besides "auto"; `AI_MODEL` / `AI_EFFORT` — defaults for new chats (default `auto`; a configured `AI_MODEL`
    is always a choice); `AI_AUTO_NEW` (default `opus:high`) / `AI_AUTO_EDIT` (default `sonnet:low`) — what auto
    means for an empty canvas and for edits.
  - `AI_TIMEOUT_MS` — optional, default 120000. Cloudflare's proxy gives up after ~100 s, so behind the tunnel
    ~95000 yields a clean "took too long" message instead of a Cloudflare 524.
  - `AI_CLAUDE_BIN` — CLI path, default `claude` (tests point it at a fake).
  - `AI_REFINE_ROUNDS` — extra layout-fixing calls after the first answer, default 2, 0 turns the loop off.
- **Allowlist rule:** the feature is on only when the token is set *and* `AI_ALLOWED_EMAILS` is non-empty. Because
  the token is personal, only users whose current sign-in email is listed may call the route; everyone else gets
  403 and the editor never shows the button (`/api/auth/me` → `aiEnabled: false`).
- `POST /api/slides/:id/ai` sits inside the normal API (Cloudflare Access + same-origin check), on live drawings only.
  Body ≤ 1 MB (413), `prompt` 1–4000 chars, `elements` ≤ 2000 summaries (400). 503 `{ code: "ai_disabled" }` when
  not configured, 403 `ai_forbidden` when not allowlisted, 429 `ai_busy` while another AI call runs (one at a time
  for the whole server: every call shares one subscription's limits; see Queue), 504 `ai_timeout`, 502 `ai_failed` for CLI
  failures (not signed in / revoked token, usage limit, overloaded, unusable answer) with a short message.
- The browser sends a summary, never files or image data: `id, type, x, y, width, height` (integers) and, when
  present, `text, containerId, strokeColor, backgroundColor, startId, endId` (`src/editor/ai-changes.js`).
- CLI call (`runClaudeCli` in `src/server.js`): `Bun.spawn` with an argument array, prompt + summary on stdin,
  `--print --output-format stream-json --verbose --include-partial-messages --thinking-display summarized
  --json-schema <schema> --system-prompt <fixed>`, no built-in tools (`--tools ""`),
  no MCP (`--strict-mcp-config --disallowedTools "mcp__*"`), no settings/CLAUDE.md/skills/plugins/hooks
  (`--setting-sources "" --safe-mode --disable-slash-commands`), `--permission-mode dontAsk`, `--max-turns 1`,
  `--no-session-persistence`. cwd and HOME are fresh temp dirs, deleted afterwards. The child env is only
  `PATH, HOME, TMPDIR, CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, DISABLE_AUTOUPDATER`
  (`ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` would override the subscription token). Killed on timeout or
  client disconnect. stderr is logged with the token redacted; the token never reaches the browser or a response.
- The answer (`structured_output`, or a JSON object in `result` as a fallback) is validated against the submitted
  summary: allowed types/fields only, finite numbers, simple color strings, update/delete ids must exist, new ids
  must not collide, arrow ends must be an existing or new rectangle/ellipse/diamond/text (not a label), ≤ 300 per
  list. Invalid entries are dropped; 502 only when every proposed change was invalid. An empty answer with a
  message (e.g. "the request is unclear") is a 200. Each call logs user id, slide id, outcome and duration.
- Applying (`applyChanges`, unit-tested with a stand-in converter): new shapes/labels/arrows go through
  Excalidraw's `convertToExcalidrawElements(..., { regenerateIds: false })`; existing shapes an arrow binds to are
  passed in as copies and only gain the arrow in `boundElements`. Arrows are routed edge to edge. Label text
  changes reuse Excalidraw's text layout so labels stay wrapped and centred. Moving/resizing a shape moves its
  label and re-routes its arrows. Deleting removes the bound label and dangling bindings. Unknown ids are skipped.
- **Chat:** AI edit is a conversation (`src/editor/AiChat.jsx`). The first message starts a chat titled after it;
  later messages send the conversation id and the server adds the last 20 successful turns (≤ 16 000 chars, with
  the change counts of each answer) to the model's input as `<history>`, so "make it red" works. The current
  diagram summary stays the source of truth (the user may have undone earlier edits). Questions without edits get
  a plain answer and empty change lists.
- **Chat storage** (SQLite, survives restarts and is backed up with `data/`): `ai_conversations` (id, slide, user,
  title, timestamps) and `ai_messages` (role, content, status `ok|error`, the full validated changes as JSON for the
  audit trail; the browser only gets the counts). Chats are private: every query is scoped to the drawing *and*
  the user (others get 404), and only allowlisted users can read them (403). Failed turns are stored with status
  `error`, shown in the chat, and left out of the model's context. Rejected requests (400/413/429) store nothing.
  The drawing itself is still only written by Save.
- **Layout:** the **AI** button toggles the chat (History and the chat close each other). On desktop it is a
  sidebar docked to the right of the canvas: the canvas shrinks (Excalidraw re-measures via its ResizeObserver),
  so results fitted with `scrollToContent` are never hidden behind it. On phones (≤ 760 px) it is a full-screen
  sheet while prompting and closes itself once changes are applied, with the reply shown as a toast. The chat stays
  mounted while hidden, so an answer that arrives after closing still lands in it. Esc closes it.
- **Chat UI:** Enter sends, Shift+Enter adds a line, nothing is sent while an IME (Telex) is composing. "Chats"
  lists this drawing's conversations (open, delete); "New" starts a fresh one; the latest chat reopens on load.
- **Asking back (`followUp`):** every answer carries `followUp: { question, options[] }` (schema-required; empty
  when there is nothing to ask). A clear request is drawn right away and followed by "what next?" with 2–4
  next steps that fit the diagram. A vague request ("draw a system diagram") changes nothing and gets one focused
  clarifying question with 2–4 options; the model clarifies at most once in a row, then proceeds on stated
  assumptions. Options are complete instructions in the user's language: the chat shows them as chips on the
  latest answer, and clicking one sends it as the next message (typing a free answer works too). The question and
  options are stored in `ai_messages.meta` and included in the model's `<history>` so "the second one" makes sense.
  Server-side cleanup: question ≤ 300 chars, ≤ 4 distinct non-empty options of ≤ 120 chars. A clarifying turn is
  tagged "Needs your input"; on phones it keeps the sheet open, while an edit closes it and the AI button shows a
  dot until the waiting question is answered.
- **Refine loop** (`runAiEdit`): after each answer the server previews the result and reviews the layout with
  `src/ai-review.js` (pure, unit-tested; shares arrow routing with the editor through `src/ai-geometry.js`). It
  only judges elements the answer adds or changes: overlaps, gaps under 60 px, labels too big for their box
  (estimated widths, lenient), arrows crossing other shapes (real ellipse/diamond outlines), re-adding an existing
  element, free text on top of a shape, plus every entry validation dropped, with the reason. Problems go back to
  the model with its previous answer (`<previous_proposal>`, `<issues>`) for a complete corrected answer, up to
  `AI_REFINE_ROUNDS` (default 2, 0 = off) extra calls. All rounds share the `AI_TIMEOUT_MS` budget and a round is
  only started if it can plausibly finish. The answer with the fewest problems wins; a round that is no better
  stops the loop; a failed refine round falls back to the earlier answer. An answer whose every entry was invalid
  is retried the same way before giving up with 502. Questions and plain answers skip the review. Each call is
  still a fresh, locked-down, single-turn CLI run. The response and the stored message carry
  `refine: { rounds, remainingIssues }` (the chat shows "refined N×" and a warning when problems remain); the log
  line shows the problem count per round, e.g. `rounds=2 issues=3→1→0`.
- **Live progress:** the editor posts with `Accept: application/x-ndjson` and gets one JSON event per line while
  the AI works: `start` (configured or last-seen model, max rounds), `round` (draft/fix, issues being fixed),
  `model` (what the CLI really runs, from its init event), `thinking` (summary text deltas), `phase`
  (`writing` when the structured answer starts, `checking` during the layout review), `review` (problem count and
  the first three), `note`, a `ping` every 15 s, and finally `{ type: "done", status, body }` with exactly what the
  JSON response would contain. Rejected requests (400/403/404/413/429/503) are never streamed; clients without the
  header get plain JSON. Headers go out at once, so the proxy's ~100 s time-to-first-byte limit no longer applies.
  The chat shows a compact block: status line with elapsed seconds ("Thinking", "Writing the changes",
  "Fixing 2 layout issues · fix 1/2"), round chips, and a two-line tail of the current thinking (click for all).
  The model is shown at the bottom of the chat tab ("Model: claude-opus-5-5"; `/api/auth/me` returns `aiModel` =
  `AI_MODEL` or the model the CLI reported last). Each answer stores its model and thinking (≤ 4000 chars) in
  `ai_messages.meta` and shows them under a collapsed "Thinking · <model>".
- Thinking text needs `--thinking-display summarized`: current models omit thinking text by default. The flag is
  what the Agent SDK's `thinking.display` option uses but is not in `claude --help`; if a CLI version rejects it,
  the server retries that call without it, logs a warning and keeps it off (answers still work, only the thinking
  text is missing). Re-check it when bumping `CLAUDE_CODE_VERSION`.
- **Queue:** one AI call runs at a time (one subscription); the others wait in a FIFO line with no length limit.
  Streaming clients get `{ type: "queued", ahead }` whenever their position changes ("Waiting in line · 1 request
  ahead"); JSON clients simply wait. Nothing (conversation, messages) is created until a request reaches the
  front, and `AI_TIMEOUT_MS` only starts then. A request gives up after `AI_QUEUE_WAIT_MS` (default 180 s) with
  429 `ai_queue_timeout`; a client that disconnects or presses Stop leaves the line. Each person may have one
  request running or waiting (a second is 429 `ai_busy`, usually a double send).
- **Preview before applying** (default on; "Preview first" in the chat footer, per browser): an answer with changes
  is shown on the canvas without history (`CaptureUpdateAction.NEVER`); deleted elements stay visible at 20 %
  opacity; the canvas is read-only and edits are not marked dirty or written to the draft. A bar over the canvas
  and the chat message offer **Apply** (restore the previous elements without history, then apply the result with
  `IMMEDIATELY`, so one Ctrl/Cmd+Z still reverts the whole edit) and **Discard** (restore the previous elements;
  Ctrl/Cmd+Z in the chat does the same). Sending another message or picking a suggestion while a preview is open
  applies it first. Save is refused while a preview is open; loading another version drops it.
  `PATCH /api/slides/:id/ai/messages/:mid { applied }` stores the decision (author's own answers with changes
  only, else 404); the chat shows "Applied" / "Discarded" and the model's `<history>` says whether earlier changes
  were applied or discarded. On phones the chat closes and the bar (with a Chat button) sits at the bottom.
  Before creating text the editor loads the Excalifont glyphs the answer needs (`document.fonts.load`), otherwise
  labels on a fresh page are measured with a fallback font and overflow their boxes.
- **Frames and styles:** the answer can add frames (`{ type: "frame", id, name, children }`, children = existing or
  newly added non-frame elements; labels and frames are refused with a reason), set `strokeStyle`
  (solid/dashed/dotted) on shapes and arrows, and `strokeColor`, `startArrowhead` / `endArrowhead`
  (none, arrow, triangle, bar, circle, diamond) on arrows. Updates may change those, a frame's `name`, and an
  element's `frameId` (an existing frame, or "" to take it out). Deleting a frame keeps its children. The editor
  builds an empty frame with Excalidraw's converter (it would otherwise require every child and every element
  bound to it in the same call), sizes it around its children with 24 px padding, puts it after them, and gives
  the children and their labels its `frameId`; frames whose children move, join or leave are refitted (Excalidraw
  clips elements to their frame). The summary carries `frameId`, frame `name`, non-solid `strokeStyle` and arrowheads.
  The layout review ignores frames as obstacles but reports a new frame that overlaps another frame. The prompt
  allows frames only when the user asks to group, and limits suggested next steps to what the schema can do.
- **Model and effort per chat:** the chat footer has Model and Effort pickers (`/api/auth/me` returns `aiChoices`).
  The request may send `model` / `effort` ("auto" or a configured choice, else 400); the conversation stores them
  (columns `ai_conversations.model/effort`) and later messages reuse them. Each turn resolves "auto": an empty canvas
  (no elements besides orphan labels) gets `AI_AUTO_NEW`, anything else `AI_AUTO_EDIT`; the CLI gets `--model` and
  `--effort`. The `start` event carries the resolved and requested values, each answer stores the model the CLI
  reported and the effort used, and the footer shows "→ claude-sonnet-5-5". A new chat starts with the last choice
  made in this browser (`localStorage html-hub:ai-choice`).
- **Subscription usage:** the CLI's `rate_limit_event` is reduced to `{ status, windows: [{ name, utilization,
  resetsAt, status }] }` (overage and account details dropped), streamed as `{ type: "usage" }` and returned by
  `/api/auth/me` as `aiUsage` (last known value, in memory; null until the first call after a restart). Every
  allowlisted user sees it in the chat footer: the busiest window ("5h limit 42%") with a small bar, yellow from
  80 % (then with the reset time), red with "Usage limit reached · resets …" when a window is limited; the tooltip
  lists every window.
- **Stop:** the chat's Stop button aborts the streamed request; the server stops the CLI (or removes the request
  from the queue). A started turn is stored as stopped (grey, left out of the model's context); the server sends
  `{ type: "conversation" }` first so the chat can reload a stopped new chat.
- The canvas is read-only (`viewModeEnabled`) while a request runs. Ctrl/Cmd+Z (and redo) typed in an empty
  composer is forwarded to the canvas, so one keystroke reverts the whole AI edit without leaving the chat.
- Docker: the runtime image installs a pinned Claude Code CLI (`CLAUDE_CODE_VERSION`, currently 2.1.334) with the
  native installer, plus `bash` (required by Claude Code on Alpine). The container needs outbound HTTPS to Anthropic;
  networking is otherwise unchanged.

## Penpot designs

Design: `docs/superpowers/specs/2026-12-07-penpot-ai-design.md`; plan: `docs/superpowers/plans/2026-12-07-penpot-designs-phase-0-1.md`.
Spike results (Penpot 2.19.5 RPC contract, routes, framing): `docs/superpowers/specs/2026-12-07-penpot-spike-results.md`.

- **Deployment:** Penpot 2.19.5 runs in `docker-compose.yml` under the compose profile `penpot`
  (`docker compose --profile penpot up -d`): frontend, backend, exporter, admin-console and mcp (the 2.19 frontend
  depends on both), Postgres 15 and Valkey 8.1, data in `./penpot-data/` (back it up with `data/` and `uploads/`).
  Without the profile only the hub starts, and designs stay off. Host setup: `HOST_SETUP_CHECKLIST.md` → "Penpot designs".
- **Penpot flags:** `enable-access-tokens disable-email-verification enable-login-with-oidc enable-oidc-registration
  disable-login-with-password disable-registration disable-onboarding` (+ `PENPOT_EXTRA_FLAGS`, empty except during
  one-off setup; later flags win). Sign-in is only OIDC through a Cloudflare Access SaaS app
  (`PENPOT_OIDC_CLIENT_ID`, `PENPOT_OIDC_CLIENT_SECRET`, `PENPOT_OIDC_BASE_URI`, `PENPOT_OIDC_SCOPES`; redirect URI
  `<PENPOT_PUBLIC_URI>/api/auth/oidc/callback`); a first OIDC sign-in creates the Penpot account.
- **Gate:** browsers reach Penpot only through `penpot-gate` (nginx, `deploy/penpot/gate.conf` as an envsubst
  template, `deploy/penpot/hub-lock.js`), bound to `127.0.0.1:${PENPOT_HOST_PORT:-9001}`; cloudflared sends
  `PENPOT_HOST` there. It proxies everything (incl. `/api`, `/assets`, `/ws/` websockets) to `penpot-frontend:8080`,
  drops `X-Frame-Options: SAMEORIGIN` and adds `Content-Security-Policy: frame-ancestors https://APP_HOST`. Penpot 2.19
  routes by the `screen` query parameter on `/`: a full page load of `/` (or `/index.html`) is passed only for
  `workspace`, `auth-login`, `auth-register-validate`, `auth-register-success`, `auth-verify-token`, `frame-preview`,
  `render-sprite`; anything else, including no `screen` (the dashboard), is a 302 to `https://APP_HOST/`. In-app
  navigation (`history.pushState`) never reaches nginx, so the gate injects `/hub-lock.js` into `index.html`; it
  wraps `pushState`/`replaceState`, listens to `popstate`, and on a disallowed screen posts
  `{ type: "penpot-gate:leave" }` to the parent and sends the top window to the hub.
- **Hub → Penpot:** the `app` service gets `PENPOT_*` passthrough (all optional); `PENPOT_INTERNAL_URI` defaults to
  `http://penpot-frontend:8080` (API and export downloads inside the compose network, not through the gate).
- **Operator `.env` additions** (documented in `.env.example`): `PENPOT_HOST`, `PENPOT_PUBLIC_URI` (optional),
  `PENPOT_HOST_PORT` (optional, 9001), `PENPOT_SECRET_KEY` (required with the profile; not enforced by compose so the
  hub alone still starts), `PENPOT_DB_PASSWORD` (optional, default `penpot`, internal network only),
  `PENPOT_OIDC_CLIENT_ID`, `PENPOT_OIDC_CLIENT_SECRET`, `PENPOT_OIDC_BASE_URI`, `PENPOT_OIDC_SCOPES` (optional),
  `PENPOT_ACCESS_TOKEN`, `PENPOT_TEAM_ID`, and optionally `PENPOT_TIMEOUT_MS`, `PENPOT_AUTOSAVE_MS`,
  `PENPOT_LEAVE_GRACE_MS`, `PENPOT_TAB_TIMEOUT_MS`, `PENPOT_INTERNAL_URI`, `PENPOT_EXTRA_FLAGS`.
- Checked end to end (2026-12-08) against a real Penpot 2.19.5 with the gate in front: create, design session,
  `no_changes`, save, restore, download, presence → Autosave, delete → file moved to "Archive". Not yet checked: the
  OIDC login through Cloudflare Access and the workspace inside the hub iframe on HTTPS (needs the real hosts).

- A **Design** (`slides.file_type = 'PENPOT'`) is backed by a Penpot file (`slides.penpot_file_id`) in the hub's
  Penpot team, one Penpot project per category (`penpot_projects`), created on first use.
- Configuration (designs are off and the button hidden unless host, internal URI, token and team are all set):
  `PENPOT_HOST` (browser-facing host), `PENPOT_PUBLIC_URI` (default `https://PENPOT_HOST`), `PENPOT_INTERNAL_URI`
  (hub → Penpot inside compose), `PENPOT_ACCESS_TOKEN` (service account's access token; server-side only, needs
  Penpot's `enable-access-tokens` flag), `PENPOT_TEAM_ID`, `PENPOT_TIMEOUT_MS` (default 30000),
  `PENPOT_LEAVE_GRACE_MS` (default 30000), `PENPOT_AUTOSAVE_MS` (default 3600000), `PENPOT_TAB_TIMEOUT_MS` (default 30000).
- Penpot RPC (`src/penpot-client.js`, Penpot 2.19.5 command names): `create-project`, `create-file`,
  `get-file-stats` (revision `revn`), `rename-file`, `export-binfile` / `import-binfile` (SSE), `move-files`, `get-team-members`,
  `create-team-invitations`, `delete-team-member`. Failures and timeouts → 502 `penpot_unavailable` / `penpot_rejected`;
  nothing half-written is left in the hub.
- `POST /api/designs { title, categoryId, ownerName? }` → 201 `{ slide }` (v1 = export of the empty file).
- Versions reuse the drawing routes: Save version exports `v<N>.penpot` unless Penpot's revision is unchanged
  (409 `no_changes`; exports are not byte-stable). Restore saves unsaved Penpot edits first, imports the version as a new
  Penpot file, points the design at it and moves the old file to the "Archive" project. Delete also archives the
  Penpot file (and refuses if Penpot does). Downloads are `.penpot` attachments.
- `POST /api/slides/:id/design-session` → `{ workspaceUrl, penpotFileId, member }`; adds the user's primary
  (first) email to the team as editor. `member: false` means the person never signed in to Penpot yet (no profile to
  add); the page asks them to sign in and reload. Members no longer in `users.json` are removed at startup and every
  `PENPOT_AUTOSAVE_MS`; owners/admins are kept.
- `POST /api/slides/:id/presence { tabId, leaving? }` (every 10 s, `sendBeacon` on close) → `{ penpotFileId, others }`.
  `PENPOT_LEAVE_GRACE_MS` after the last tab leaves (or stops sending for `PENPOT_TAB_TIMEOUT_MS`), a changed design is
  saved as "Autosave"; open designs are also autosaved every `PENPOT_AUTOSAVE_MS`.
- `/design/<id>` (`src/design/design-page.jsx`, built into `public/editor/design.html`): hub top bar around the Penpot
  workspace iframe; CSP as the drawing editor except `frame-src https://PENPOT_HOST`.

## Design AI (Penpot)

Design: `docs/superpowers/specs/2026-12-07-penpot-ai-design.md`; plan: `docs/superpowers/plans/` (Penpot designs AI).

- **Plugin bridge:** a Penpot plugin (`src/penpot-plugin/`, served from `/penpot-plugin/`) runs inside the workspace and
  talks to the hub's design page over a `BroadcastChannel` keyed by the Penpot `fileId`; the page asks it for a shape
  summary and tells it to draw.
- **Design mode in the shared AI pipeline:** `POST /api/slides/:id/ai` uses `src/ai-design.js` (prompt, schema,
  `sanitizeDesignSummary`, `validateDesignChanges`) for design slides; the same refine rounds, conversations and streaming as drawings.
- **Layout review:** `src/ai-review-design.js` checks each proposal (overlaps, out-of-bounds, text fit, alignment) and feeds
  the issues back for up to `AI_REFINE_ROUNDS` rounds; the answer with the fewest problems wins.
- **Preview, Apply, Discard:** the plugin draws a proposal in a preview group on the board; **Apply** keeps it,
  **Discard** (or disconnect/reconcile) removes it. The page reports open previews with `POST /api/slides/:id/ai/previews`.
- **Save guards:** while a preview is open, saving a version is refused with `preview_open` (the group is not part of the design yet).
- **Local check:** `scripts/ai-design-samples.js` runs the three sample prompts against a design slide.
- **Attached images:** in a design's AI chat the user attaches or pastes pictures (PNG, JPEG, WebP, GIF, ≤ 5 MB, ≤ 4 per
  message; `POST /api/slides/:id/ai/images`, stored under the slide's `ai-images/`, table `ai_images`). The model only gets
  each picture's id, name and size (`<images>`) and places it with an `image` add; the page sends the bytes to the
  plugin, which uploads them to Penpot once (`uploadMediaData`) and fills a rectangle with the picture.
- **Auto-connect** (`docs/superpowers/specs/2026-12-08-penpot-ai-autoconnect-design.md`): `penpot-gate` injects
  `deploy/penpot/hub-ai-autoload.js` into Penpot, which installs the plugin per user (RPC `add-profile-plugin`, then one
  reload), opens it with `window["ɵloadPlugin"]` and hides its `<plugin-modal>`; the design page shows "Connecting AI…"
  and falls back to the manual steps with a Reconnect button. Penpot internals it depends on: `ɵloadPlugin`,
  `ɵunloadPlugin`, `ɵcontext`, the RPCs `get-profile` / `add-profile-plugin`, the `<plugin-modal>` element.
  `scripts/e2e-autoconnect.js` checks it; run it before every Penpot upgrade.

## Current constraints

- PPT files are stored and shared, not converted. PPTX has a quick view only, which approximates PowerPoint's layout.
- Drawings have no real-time co-editing; concurrent edits are handled by version conflicts.
- ZIP files are stored as archives, not unpacked.
- No background thumbnail generation.
- Any signed-in user can delete any slide.

## Next useful experiments

- Restrict delete to the slide owner.
- Add upload size display and progress bar.
- Add nightly backup script for `data/` and `uploads/`.
