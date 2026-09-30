# HTML Hub Implementation Plan

## Target architecture

- Single Docker app on the Pop!_OS host.
- Same-origin SPA and API to avoid CORS.
- Public access through Cloudflare Tunnel to `http://localhost:4173`.
- SPA routes and static assets served by the app.
- JSON API under `/api/*`.
- SQLite persisted at `./data/html-hub.sqlite`.
- Uploaded files persisted under `./uploads/`.
- Categories managed by code in `categories.json`.

## Implemented v0 scope

- [x] SPA front page with categories-first layout.
- [x] Unique one-word name plus password login (Argon2id hashes, HttpOnly session cookie).
- [x] User rows stored in SQLite through `/api/auth/*`.
- [x] Upload form with manual category selection.
- [x] Upload metadata stored in SQLite.
- [x] Uploaded files stored on host disk.
- [x] Slide list loaded from `/api/slides`.
- [x] Category list loaded from `/api/categories`.
- [x] Dockerfile and Docker Compose setup.

## API contract

- `GET /api/health`
  - Returns app health.

- `GET /api/categories`
  - Returns active code-managed categories and slide counts.

- `GET /api/slides`
  - Returns uploaded slide metadata. Requires session cookie.

- Login is gated by `users.json` on the host. Operator writes `[{ name, passwordHash }, ...]` using `bun scripts/hash-password.js <password>`. Server seeds/upserts rows on every start. `password_hash` is Argon2id; plaintext is never stored on the server.

- `POST /api/auth/login`
  - Body: `{ "name": "Phu", "password": "..." }`
  - Verifies the password, sets the cookie, returns `{ "user" }`.

- `GET /api/auth/me`
  - Returns `{ "user": null }` or `{ "user" }`.

- `POST /api/auth/logout`
  - Clears the session cookie and deletes the matching session row.

- `POST /api/slides`
  - Multipart form fields:
    - `categoryId`
    - `title`
    - `tags`
    - `ownerName`
    - `file`
  - Requires session cookie; owner must be a registered user.
  - Saves file to `uploads/` and metadata to SQLite.

## Current constraints

- Hub APIs and `/uploads/*` require the session cookie except `/api/health`.
- Registration is gated by a per-name invite token. Operators seed `user_invites` rows; the token is consumed on first use. Without a matching unconsumed invite, `/api/auth/register` returns 401 `Invalid name or invite token`. Existing users re-login without an invite.
- PPT/PPTX files are stored and shared, not converted to web slides.
- ZIP files are stored as archives, not unpacked yet.
- No background thumbnail generation.

## Next useful experiments

- Add ZIP extraction for HTML decks with `index.html` preview.
- Add delete/rename slide operations.
- Add upload size display and progress bar.
- Add Cloudflare Tunnel service file for the host.
- Add nightly backup script for `data/` and `uploads/`.
