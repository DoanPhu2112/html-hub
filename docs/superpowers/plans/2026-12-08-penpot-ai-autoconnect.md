# Penpot AI auto-connect Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Opening `/design/<id>` connects the AI chat with no manual plugin install or panel: a gate-injected script installs and opens the "HTML Hub AI" plugin for the signed-in Penpot user, hidden.

**Architecture:** `deploy/penpot/hub-ai-autoload.js` (served by the nginx gate next to `hub-lock.js`, injected into Penpot's `index.html`) waits for the workspace, installs the plugin through RPC `add-profile-plugin` (once per profile, then one forced reload), opens it with `window["ɵloadPlugin"]`, hides its panel with CSS and reports state to the hub page by `postMessage`. The hub design page shows "Connecting AI…" while the script works and falls back to the existing manual help panel on failure or timeout. The plugin's `apply` reads back a write so a silently dropped write becomes an error.

**Tech Stack:** nginx gate (`deploy/penpot/gate.conf`), docker-compose, plain browser JS (the injected script), React (`src/design/`), Bun tests, Playwright Chromium (E2E, already in `~/.cache/ms-playwright`), Penpot 2.19.5 (pinned).

**Spec:** `docs/superpowers/specs/2026-12-08-penpot-ai-autoconnect-design.md`. Spike evidence and the prototype's full code: `.superpowers/sdd/2026-12-08-penpot-designs-ai/autoload-spike-report.md` (prototype at `/tmp/claude-1000/s/021276651368/scratchpad/hub-ai-autoload.js`, may be gone after a reboot: the report has the full code).

**Runs on:** the local stack (`bash deploy/local/dev.sh`, hub on :4173). The gate container must be recreated to pick up the new mount (`docker compose -p html-hub-local ... up -d penpot-gate` — `dev.sh` does it). Nothing goes to production until Task 5 passes locally.

## Global Constraints

- The script runs only when Penpot is framed by the hub (`window !== window.top`); it does nothing on a top-level Penpot window.
- Every internal access is feature-checked; on any failure the script does nothing visible, posts `{type:"penpot-gate:ai-autoload", state, detail}` (`state` ∈ `waiting|installing|loaded|unavailable|failed`) to the hub origin, and the hub shows the manual help panel (today's behavior).
- Auto-install is idempotent: no install when the profile already has an entry whose `url` or `code` matches the manifest; no second `ɵloadPlugin` for an open plugin; at most one forced reload per browser tab (`sessionStorage` guard), never a reload loop.
- Install RPC: `POST /api/main/methods/add-profile-plugin`, session cookie only, headers `content-type: application/json` and `accept: application/json`, body `{plugin:{pluginId,name,description,host,code,permissions,version,url}}` (required: pluginId, name, host, code, permissions).
- Open call: `window["ɵloadPlugin"]({pluginId,name,version,description,host,code,allowBackground:false,permissions}, null, undefined)`.
- Trigger: URL has `screen=workspace` and `file-id`, `ɵloadPlugin` is a function and `ɵcontext.currentFile.id` equals the URL `file-id`; poll every 700 ms; give up after 45 s without the runtime, 90 s without the workspace.
- Hide the panel with `plugin-modal[iframe-src^="<hub>/penpot-plugin/"]{display:none}` (Penpot clamps `ui.open` to ≥ 200×200). Optional script attributes: `data-hub` (required), `data-manifest` (default `<hub>/penpot-plugin/manifest.json`), `data-hidden="0"`, `data-framed-only="0"`.
- Messages: script → hub `{type:"penpot-gate:ai-autoload", state, detail}`; hub → script `{type:"hub-ai:open"}` (re-open). Both checked against the exact origins.
- Hub page: fall back to the manual help panel after 30 s without a connected plugin, or immediately on `unavailable`/`failed`.
- No new env vars; the manifest URL comes from the script's `data-hub`/`data-manifest`, set by the gate from `APP_ORIGIN`.
- Pinned Penpot 2.19.5: the E2E (Task 5) must run on every Penpot version bump.

## Review Focus

1. **Install does not show up after the reload (or install RPC fails)** → no second install, no reload loop; script reports `failed` and the hub falls back to the manual panel. Test in Task 1.
2. **The user already installed the plugin through Plugin Manager (older entry, same manifest `url`)** → no duplicate entry, plugin is just opened. Test in Task 1.
3. **The hub is down or CORS blocks the manifest fetch** → `unavailable`/`failed`, no uncaught exception, page still usable. Test in Task 1.
4. **The hidden panel is closed or the plugin instance is gone (hello stops)** → the hub shows "Reconnect"; clicking it sends `hub-ai:open` and the plugin comes back. Test in Task 2 (state helper) and Task 5 (E2E).
5. **A Penpot write is silently dropped (plugin opened before it was in the page-start list)** → `apply` fails with a clear error and leaves no half-created shapes. Test in Task 3.

---

### Task 1: The auto-load script and the gate

**Files:**
- Create: `deploy/penpot/hub-ai-autoload.js`
- Modify: `deploy/penpot/gate.conf`, `docker-compose.yml` (penpot-gate volumes), `deploy/penpot/setup.sh` (post-install check next to the `/hub-lock.js` one at ~line 232)
- Test: `tests/hub-ai-autoload.test.js` (new, runs the script in `node:vm` with a fake `window`, `document`, `fetch`, `sessionStorage`, timers), `tests/designs.test.js` (gate wiring test next to the existing `gate.conf and hub-lock.js` one at ~line 582)

**Interfaces:**
- Produces: a classic script (IIFE) reading `document.currentScript` attributes `data-hub`, `data-manifest`, `data-hidden`, `data-framed-only`, and two test-only attributes `data-poll-ms` (default 700) and `data-runtime-wait-ms` (default 45000). Sets `window.__hubAiAutoload = {state, detail}`; posts the messages in Global Constraints; listens for `hub-ai:open`. Never throws to the page.

- [ ] **Step 1: Write the failing tests** (`tests/hub-ai-autoload.test.js`; build the fake window per test, run the file's source with `vm.runInNewContext`, advance a fake timer queue)
  - `does nothing when Penpot is the top window` (no `fetch`, no postMessage).
  - `waits for the workspace and the runtime, then installs once and reloads once`: fake profile without the plugin → exactly one `add-profile-plugin` POST with the Global Constraints headers/body shape, `sessionStorage` flag set, one `location.reload()`, state `installing`.
  - `opens without installing when the profile already has the plugin` (entry matches manifest `url`) → no POST, one `ɵloadPlugin` call with the Global Constraints argument shape, state `loaded`; and the same when the entry matches only by `code` (review focus 2).
  - `does not reload twice` (flag already set, entry still missing) → no second POST/reload, state `failed` (review focus 1).
  - `reports unavailable when the runtime never appears` (advance past `data-runtime-wait-ms`) and `reports failed when the manifest fetch rejects` (review focus 3), neither throws.
  - `re-opens on hub-ai:open from the hub origin and ignores other origins`.
  - `hides the plugin panel by default and not with data-hidden=0`.
- [ ] **Step 2:** Run `bun test tests/hub-ai-autoload.test.js` → FAIL (file missing).
- [ ] **Step 3: Create `deploy/penpot/hub-ai-autoload.js`** from the prototype in the spike report, keeping its logic; add the two test-only attributes and the `sessionStorage` reload guard; state names exactly as in Global Constraints.
- [ ] **Step 4:** Run the test file → PASS.
- [ ] **Step 5: Wire the gate.** In `deploy/penpot/gate.conf` the existing `sub_filter '</head>' ...` (with `sub_filter_once on`) must inject both scripts in one replacement string: `<script src="/hub-lock.js" data-hub="${APP_ORIGIN}/"></script><script src="/hub-ai-autoload.js" data-hub="${APP_ORIGIN}/" data-manifest="${APP_ORIGIN}/penpot-plugin/manifest.json"></script></head>`; add `location = /hub-ai-autoload.js` copying the `hub-lock.js` block (same `default_type`, `Cache-Control "no-cache"`, `frame-ancestors`). Add the `./deploy/penpot/hub-ai-autoload.js:/usr/share/nginx/penpot-gate/hub-ai-autoload.js:ro` volume to `penpot-gate` in `docker-compose.yml`. In `deploy/penpot/setup.sh` add a check beside the hub-lock one that greps for `/hub-ai-autoload.js` in the index and prints `OK (injected)` or a `WARNING`.
- [ ] **Step 6: Gate wiring test** in `tests/designs.test.js`: `gate.conf injects hub-ai-autoload.js and serves it, and compose mounts it` (reads the three files; asserts the sub_filter string contains both script tags, the `location = /hub-ai-autoload.js` block exists, the compose volume line exists, and `hub-ai-autoload.js` parses with `new Function`).
- [ ] **Step 7:** Run `bun test tests/hub-ai-autoload.test.js tests/designs.test.js` → PASS. Recreate the local gate (`bash deploy/local/dev.sh` flow or `docker compose -p html-hub-local --env-file .localdev/dev-settings --profile penpot up -d penpot-gate`; do NOT stop the hub) and verify `curl -s http://localhost:9001/?screen=workspace | grep hub-ai-autoload` (use the local gate port from `.localdev/dev-settings`).
- [ ] **Step 8: Commit** `feat: auto-install and open the AI plugin from the gate`.

---

### Task 2: Hub page — connecting state, fallback and Reconnect

**Files:**
- Modify: `src/design/ai-bridge.js`, `src/design/design-page.jsx`, `src/design/styles.css`
- Test: `tests/design-bridge.test.js`

**Interfaces:**
- Produces in `ai-bridge.js`: `autoConnectView({ pluginConnected: boolean, autoload: "waiting"|"installing"|"loaded"|"unavailable"|"failed"|null, waitedMs: number, fallbackMs = 30000 }) → "connected"|"connecting"|"manual"`. Rules: connected plugin → `"connected"`; `unavailable`/`failed` → `"manual"`; otherwise `"connecting"` until `waitedMs ≥ fallbackMs`, then `"manual"`; when the script never reports (older gate, `autoload: null`) `"manual"` immediately (today's behavior).
- Consumes: Task 1's messages; the existing `pluginConnected` state and `MANIFEST_URL` in `design-page.jsx`.

- [ ] **Step 1: Write the failing tests** in `tests/design-bridge.test.js`: `autoConnectView is connected when the plugin is connected`; `…is connecting while the script reports waiting/installing/loaded and under the fallback time`; `…falls back to manual after fallbackMs`; `…is manual immediately on unavailable and failed`; `…is manual when no script ever reported` (null) (review focus 4 lives in the Reconnect wiring below and the E2E).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement `autoConnectView`. In `design-page.jsx`: extend the existing `message` listener (the one handling `penpot-gate:auth-login`/`leave`) to store `penpot-gate:ai-autoload` `{state}` and the time it first arrived; show `Connecting AI…` (small text in the AI chat aside, same `hh-plugin-help` shell, no install instructions) for view `"connecting"`, the existing manual panel for `"manual"`, and in the manual panel add a **Reconnect** button that posts `{type:"hub-ai:open"}` to the Penpot iframe's `contentWindow` with target origin `penpotOrigin`. Add minimal CSS only if the existing classes do not cover it.
- [ ] **Step 4:** Run `bun test tests/design-bridge.test.js` and `bun run build:editor` → PASS.
- [ ] **Step 5: Commit** `feat: show AI auto-connect state on the design page`.

---

### Task 3: Apply fails loudly when Penpot drops a write

**Files:**
- Modify: `src/penpot-plugin/shapes.js` (`applyChanges`, ~line 205)
- Test: `tests/penpot-plugin-shapes.test.js`

**Interfaces:**
- Consumes: the existing `applyChanges(penpot, changes, basis) → { created, skipped, unmoved }` and the rollback style of `buildPreview` (removes the shapes it created, then rethrows).
- Produces: `applyChanges` throws `Error("Penpot ignored the changes (the AI plugin has no write access yet): reload the design and try again")` when, after creating or updating a shape, reading back a property it just wrote (`x`) does not match, and first removes the shapes it created in this call.

- [ ] **Step 1: Write the failing tests:** `applyChanges throws and removes what it created when the fake drops writes` (fake whose setters for `x`/`y`/`width` are no-ops → rejects with the message above; page snapshot equals the pre-apply snapshot) and `applyChanges is unaffected when writes work` (the existing apply tests stay green). Extend the existing fake in the test file with a `dropWrites` switch.
- [ ] **Step 2:** Run `bun test tests/penpot-plugin-shapes.test.js` → FAIL.
- [ ] **Step 3:** Implement the read-back after each created shape's position write and each update's geometry write (compare the value written with `Math.round`-safe equality), throwing inside the existing undo-block `try/finally` after rolling back created shapes.
- [ ] **Step 4:** Run the file → PASS; `bun run build:editor` OK.
- [ ] **Step 5: Commit** `fix: fail Apply when Penpot silently drops writes`.

---

### Task 4: Docs and local setup

**Files:**
- Modify: `deploy/local/README.md`, `HOST_SETUP_CHECKLIST.md`, `IMPLEMENTATION_PLAN.md`

- [ ] **Step 1:** `deploy/local/README.md`: replace the manual "install the plugin once per user" paragraph with "installed and opened automatically the first time a design opens (one extra reload); the manual steps are the fallback"; mention recreating the gate after pulling this change.
- [ ] **Step 2:** `HOST_SETUP_CHECKLIST.md`: hub, plugin and gate must be deployed together; recreate `penpot-gate` (new mounted file); the Cloudflare Access Bypass for `/penpot-plugin/` is still required; Penpot upgrades require running the Task 5 E2E first; a user with the old manually opened plugin should reopen it once.
- [ ] **Step 3:** `IMPLEMENTATION_PLAN.md` (Design AI section): a short "Auto-connect" subsection linking the spec and listing the internal Penpot APIs it depends on (`ɵloadPlugin`, `ɵcontext`, RPC `add-profile-plugin`, the `plugin-modal` element).
- [ ] **Step 4: Commit** `docs: AI plugin auto-connect`.

---

### Task 5: End-to-end check and local sign-off

**Files:**
- Create: `scripts/e2e-autoconnect.js` (Playwright, Bun)

**Interfaces:**
- Consumes: the running local stack (hub :4173, Penpot via the gate), a design slide id (argument), Penpot login helper approach from `.superpowers/sdd/2026-12-08-penpot-designs-ai/task-9b-report.md` and the spike's `al/` scripts described in `autoload-spike-report.md`.
- Produces: exit 0 and a per-step PASS/FAIL table; no AI/Claude CLI calls.

- [ ] **Step 1:** Write the script: (1) remove the plugin entry from the test Penpot profile (RPC as the spike did, or Plugin Manager); (2) open `/design/<slideId>` in headless Chromium; (3) wait ≤ 40 s for the page to show the AI chat as connected without any click (no help panel); (4) `summary-request` then a `preview` of a hand-written change and `discard` through the page's BroadcastChannel, asserting the group name `AI preview — not applied` appears then disappears; (5) reload, assert no duplicate plugin entry in the profile and reconnect ≤ 15 s; (6) close the hidden panel (`ɵunloadPlugin`), wait for the hub's manual panel + Reconnect, click Reconnect, assert connected again (review focus 4); (7) simulate the failure fallback by blocking `/penpot-plugin/manifest.json` with a route and assert the manual panel shows after the fallback (review focus 3), then restore.
- [ ] **Step 2:** Run it against the local stack (hub and docker stay running; restore the dev profile's original plugin entry afterwards). Expected: all steps PASS.
- [ ] **Step 3:** Full `bun test` once (known flaky: upload-stall 16 s pause) and `bun run build:editor`.
- [ ] **Step 4: Commit** `test: end-to-end check for AI plugin auto-connect`.

---

## Things only the user can do
- Visual check in a real browser: open a design as a user who never installed the plugin and watch the chat connect.
- Production rollout: recreate `penpot-gate`, deploy hub + plugin + gate together, keep the Cloudflare Access Bypass for `/penpot-plugin/`.
