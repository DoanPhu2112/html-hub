# Penpot AI auto-connect — design

Date: 2026-12-08. Status: draft for approval. Spike evidence: `.superpowers/sdd/2026-12-08-penpot-designs-ai/autoload-spike-report.md` (Penpot 2.19.5, real stack, prototype at `/tmp/claude-1000/s/021276651368/scratchpad/hub-ai-autoload.js`).

## Intent
Today a user must install the "HTML Hub AI" plugin in Penpot's Plugin Manager and keep its panel open before the AI chat on `/design/<id>` works. Goal: open a design and the AI chat just works, with no manual step.

## Goals
- First visit: the plugin is installed for the signed-in Penpot user and opened automatically (about 13 s, one forced page reload).
- Later visits: opened automatically (about 7–10 s after the workspace appears).
- The plugin panel is invisible; the user never sees it.
- If anything fails, the hub page shows the existing manual "Open Plugins → HTML Hub AI" help panel, as today.

## Non-goals / anti-goals
- No change to what the plugin does (summary, preview, Apply, Discard, cleanup) or to the AI pipeline.
- Do not edit Penpot's database or its Docker images; no Penpot fork.
- It must never break the design page when it fails: silent fallback, no stuck states, no loops.

## Constraints
- Penpot has no supported pre-install or auto-open. The approach uses internals (`window["ɵloadPlugin"]`, RPC `add-profile-plugin`, the `plugin-modal` element). Penpot is pinned at 2.19.5.
- Plugin permissions are checked against the plugin list the frontend loaded at page start. A plugin opened before it is in that list can read and create shapes but its writes are silently dropped. So the first install must be followed by one reload.
- Penpot clamps `ui.open` to at least 200×200, so the panel is hidden with CSS instead of shrunk.

## Approaches considered
1. **Injected script installs and opens the plugin (chosen).** The gate already injects `hub-lock.js` into Penpot's `index.html`; add a second script the same way.
2. Auto-open only, manual install once: still needs the internal open call, so about the same risk for less benefit.
3. Write `profile.props.plugins` in Postgres at sign-in: most fragile, rejected.

## Design
- **`deploy/penpot/hub-ai-autoload.js`** (new, served by the gate like `hub-lock.js`; adapted from the spike prototype). Runs only when Penpot is framed by the hub. When `screen=workspace` and a file id is in the URL, and the plugin runtime is ready:
  1. Fetch the plugin manifest (`data-manifest`, default `<hub>/penpot-plugin/manifest.json`) and build the plugin entry.
  2. If the profile has no entry for it, POST `add-profile-plugin` with the session cookie, then reload once (guarded by `sessionStorage`).
  3. Call `ɵloadPlugin(...)` to open it. A guard stops double install, double load and double injection.
  4. Hide the panel with `plugin-modal[iframe-src^=<hub>/penpot-plugin/]{display:none}`.
  5. Report state to the hub with `postMessage({type:"penpot-gate:ai-autoload", state})`. Accept `postMessage({type:"hub-ai:open"})` to re-open it.
- **`deploy/penpot/gate.conf`**: a second `sub_filter` for the script and a `location = /hub-ai-autoload.js`, same headers as `hub-lock.js`. The `docker-compose.yml` gate service needs the new file mounted like `hub-lock.js`.
- **Hub design page** (`src/design/design-page.jsx`, `src/design/ai-bridge.js`): listen for `penpot-gate:ai-autoload`. While the script is starting or installing, show "Connecting AI…" instead of the install help; after a timeout or a failure state, fall back to the manual help panel. A "Reconnect" action sends `hub-ai:open`.
- **Plugin `apply`** (`src/penpot-plugin/shapes.js`): read back one written value after each Apply and fail loudly if the write was dropped (the permissions problem above returns "ok" otherwise).
- **Local dev and docs**: `deploy/local/README.md` and `HOST_SETUP_CHECKLIST.md` say the install is automatic and the manual flow is the fallback.
- **Tests**: unit tests for the hub page state handling; an end-to-end script against the pinned local Penpot (remove the plugin, load the design page, wait for connected, run summary-request and preview/discard, reload and check no duplicate). Run it on every Penpot version bump.

## My calls (not yours yet)
- Hide the panel with CSS rather than a 200×200 corner panel.
- The script runs only when framed by the hub (top-level Penpot windows are left alone).
- Fall back to the manual panel after about 30 s without a connection.
- Hub, plugin and gate must be deployed together; an old plugin instance already open in a user's Penpot is left alone.

## Left to the builder
Exact timeouts and polling intervals, the wording of "Connecting AI…", how the E2E script is wired into the repo, and the manual-recovery UI.
