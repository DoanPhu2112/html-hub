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
- PDF: inline. ZIP/PPT/PPTX: `attachment` with the original file name (RFC 5987).
- Without `FILES_HOST` (dev only) files are served from `/f/<slideId>` on the app host with the same headers.

## API contract

All endpoints except `/api/health` require a valid Access token for a listed email.
Non-GET/HEAD API requests must carry an `Origin` header whose host equals `APP_HOST` (else 403).

- `GET /api/health` — app health, no auth, any host.
- `GET /api/auth/me` — `{ user: { id, name, email } }`, or 401/403 `{ user: null, error, email }`.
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
- Editor features: Save (Ctrl/Cmd+S) with description, History panel, side-by-side compare of any version with the
  previous one (added = green, changed = orange, removed = red, clickable change list, shared viewport), restore,
  conflict dialog (see their changes / save anyway / load theirs), "someone saved a newer version" banner
  (30 s poll), local draft backup in `localStorage` with restore offer, unsaved-changes warning on leave.
- Diff logic is pure and unit-tested (`src/editor/diff.js`): bookkeeping fields (`version`, `versionNonce`,
  `updated`, `seed`, `index`, `boundElements`) are ignored; labels in containers are folded into the container.

### Drawing API

- `POST /api/drawings` — JSON `{ title, categoryId, ownerName? }` → new blank drawing.
- `GET /api/slides/:id` — slide metadata (`isDrawing`, `currentVersion`, `url` = editor for drawings, `downloadUrl`).
- `GET /api/slides/:id/versions` — `{ currentVersion, versions: [{ version, description, authorName, createdAt, fileSize }] }`.
- `GET /api/slides/:id/versions/:n[?download=1]` — scene JSON of version n.
- `POST /api/slides/:id/versions` — `{ baseVersion, description, scene, force? }` → 201 `{ version, currentVersion }`.
- `POST /api/slides/:id/versions/:n/restore` — `{ description? }` → new version with v n's content.

## Current constraints

- PPT/PPTX files are stored and shared, not converted to web slides.
- Drawings have no real-time co-editing; concurrent edits are handled by version conflicts.
- ZIP files are stored as archives, not unpacked.
- No background thumbnail generation.
- Any signed-in user can delete any slide.

## Next useful experiments

- Restrict delete to the slide owner.
- Add upload size display and progress bar.
- Add nightly backup script for `data/` and `uploads/`.
