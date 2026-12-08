# Penpot designs AI (Phases 2–3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** AI chat on `/design/<slideId>` that proposes changes to the current Penpot page, shows them as a non-destructive preview, and changes the file only on Apply — same server pipeline as drawing AI edit.

**Architecture:** A hub-served Penpot plugin ("HTML Hub AI") is a bridge: plugin code reads/writes the page through Penpot's Plugin API; its UI page (hub origin) relays messages to the design page over `BroadcastChannel("html-hub-design")`, every message carrying the Penpot `fileId`. The design page runs the existing `AiChat`, sends the page summary to the existing `POST /api/slides/:id/ai`, which picks a *design mode* (prompt, JSON schema, validation, layout review) by file type; everything else (locked single-turn CLI, queue, refine rounds, streaming, chat storage, model/effort) is shared with drawings.

**Tech Stack:** Bun, SQLite, React (design page bundle), Penpot 2.19.5 Plugin API, Claude Code CLI (`AI_CLAUDE_BIN`), Playwright Chromium (local browser checks, already in `~/.cache/ms-playwright`).

**Spec:** `docs/superpowers/specs/2026-12-07-penpot-ai-design.md` (sections 4–6, Phases 2–3). Spike facts: `docs/superpowers/specs/2026-12-07-penpot-spike-results.md` (Step 7: plugins).

**Runs on:** the local stack, `bash deploy/local/dev.sh` (`deploy/local/README.md`). Nothing goes to production until every task here is done and checked locally.

## Global Constraints

- AI never writes to a design without Apply; Discard leaves the file exactly as it was (spec anti-goal).
- The preview never touches existing shapes: one locked group named `AI preview — not applied` holding new shapes, semi-transparent copies of updated shapes, red outlines over deleted shapes.
- CLI sandbox unchanged: no tools, no MCP, no settings, single turn. Only the prompt, schema and summary differ by mode.
- Summary: integers, ≤ `AI_MAX_ELEMENTS` (2000) shapes, fields `id, type (board|rect|ellipse|text|group), name, parentId, x, y, width, height` + when present `fill, stroke, strokeWidth, radius, opacity, text, fontSize, fontWeight, textAlign, textColor`, board `layout {direction, gap, padding, alignItems, justifyContent}`. Coordinates absolute on the page.
- Answer: `{ add, update, delete, message, followUp }`; add types `board|rect|ellipse|text`; new ids match `AI_NEW_ID_PATTERN`; each list ≤ `AI_MAX_LIST` (300); `parentId` must be a board (existing or new).
- Save version is refused (409 `preview_open`) and autosave skips a design while one of its AI previews is open.
- Plugin files are static and public (no secrets): served without hub auth, CORS limited to the Penpot origin.
- AI config is shared with drawings (`CLAUDE_CODE_OAUTH_TOKEN`, `AI_ALLOWED_EMAILS`, `AI_*`); no new AI env vars.

## Review Focus

1. **Someone else edits the page between preview and Apply** → Apply skips shapes changed/deleted since the preview and the chat lists them; nothing else is lost. Test in Task 5 (`applyChanges skips shapes changed since the summary`).
2. **The plugin is closed, or the tab reloads, while a preview is open** → the leftover preview group is removed when the plugin next connects, the message is marked discarded, saves are allowed again. Tests in Task 4 (registry cleared on decision) and Task 6 (`cleanupPreviews removes groups whose message is not open`).
3. **Two people preview in the same file at once** → each preview group is tagged with its message id; cleanup removes only groups not in the server's open list. Test in Task 6.
4. **The AI returns a parentId that is not a board, or an update to a shape inside the preview group** → dropped with a reason, never applied. Test in Task 2 (`validateDesignChanges drops non-board parents and preview-group ids`).
5. **Design-only or drawing-only routes crossed** → drawing AI still rejects non-drawings except designs; design AI never runs the Excalidraw prompt. Test in Task 3 (`design slide uses the design schema and prompt`).

---

### Task 0: Browser spike — plugin bridge on the local stack (throwaway, results kept)

Goal: settle the Plugin API names Tasks 5–6 use, and prove the BroadcastChannel path, before building on it.

**Files:**
- Create (scratchpad, not committed): `spike-plugin/{manifest.json,plugin.js,ui.html}` and a Playwright script.
- Modify: `docs/superpowers/specs/2026-12-07-penpot-spike-results.md` — append "Step 8 — Plugin bridge in a browser".

- [ ] **Step 1:** Serve the spike plugin from the hub origin (`http://localhost:4173/penpot-plugin-spike/…`, temporary static route or `bun` file server on 4173's sibling port with CORS `http://localhost:9001`). Manifest permissions: `content:read`, `content:write`, `allow:localstorage` only if needed.
- [ ] **Step 2:** With Playwright Chromium (headed off), sign in to Penpot as `dev@example.com`, open a design through `http://localhost:4173/design/<id>`, install the plugin via Plugin Manager inside the framed workspace (manifest URL), open it.
- [ ] **Step 3:** Record works / workaround / blocker for each:
  - plugin UI iframe ⇄ hub page via `BroadcastChannel` (hub page top-level, Penpot iframe, plugin UI iframe inside it);
  - reading all shapes of the current page with absolute geometry, parent ids, fills/strokes/text props, board flex layout;
  - `createBoard/createRectangle/createEllipse/createText`, `appendChild` into a board, `penpot.group([...])`, `blocked = true`, `setPluginData/getPluginData`, `opacity`;
  - `penpot.history.undoBlockBegin()/undoBlockFinish(id)`: one Ctrl/Cmd+Z reverts several creates/updates/removes;
  - `board.addFlexLayout()` and its `dir/rowGap/columnGap/padding/alignItems/justifyContent` setters;
  - `penpot.on("selectionchange")` + `penpot.selection`;
  - plugin stays installed after reload (profile `props.plugins`), whether it must be reopened by hand each time.
- [ ] **Step 4:** Write the exact API names found into the spike results doc and fix Tasks 5–6 of this plan where they differ. A blocker on BroadcastChannel → switch the relay to `window.parent.postMessage` chain (plugin UI → Penpot workspace cannot forward; so the fallback is plugin UI `window.top.postMessage` to the hub page, origin-checked) and note it.
- [ ] **Step 5: Commit** the doc change: `docs: Penpot plugin bridge browser spike`.

### Task 1: Serve the plugin from the hub

**Files:**
- Create: `src/penpot-plugin/manifest.json`, `src/penpot-plugin/ui.html`, `src/penpot-plugin/ui.js`, `src/penpot-plugin/plugin.js` (entry, stub that opens the UI for now)
- Modify: `scripts/build-editor.js` (bundle `plugin.js` as one IIFE file and copy manifest/ui to `public/penpot-plugin/`), `src/server.js` (route), `deploy/local/dev.sh` (nothing to change if the build runs already)
- Test: `tests/designs.test.js` (new `describe("penpot plugin files")`)

**Interfaces:**
- Produces: `GET /penpot-plugin/manifest.json`, `/penpot-plugin/plugin.js`, `/penpot-plugin/ui.html`, `/penpot-plugin/ui.js`; manifest `{ name: "HTML Hub AI", code: "<APP origin>/penpot-plugin/plugin.js", permissions: ["content:read","content:write"] }` with `code` rewritten at serve time to the request's hub origin.

- [ ] **Step 1: Write the failing tests**

```js
test("plugin files are public, CORS-limited to Penpot, and absent when designs are off", async () => {
  await start();
  const res = await app.request("/penpot-plugin/manifest.json"); // no token
  expect(res.status).toBe(200);
  expect(res.headers.get("access-control-allow-origin")).toBe(`https://${PENPOT_HOST}`);
  const manifest = await res.json();
  expect(manifest.name).toBe("HTML Hub AI");
  expect(manifest.code).toBe(`https://${APP_HOST}/penpot-plugin/plugin.js`);
  expect(manifest.permissions).toEqual(["content:read", "content:write"]);
  expect((await app.request("/penpot-plugin/../server.js")).status).toBe(404);
});
test("no plugin route without Penpot", async () => { /* start without PENPOT_HOST */ expect(status).toBe(404); });
```

- [ ] **Step 2:** `bun test tests/designs.test.js -t "plugin"` → FAIL (404).
- [ ] **Step 3:** Route in `src/server.js` before auth, only when `designsEnabled`: fixed allowlist of the four names from `public/penpot-plugin/`, `access-control-allow-origin: PENPOT_FRAME_ORIGIN`, `cache-control: no-cache`, `ui.html` served with a CSP allowing only `'self'` scripts. Build script: second `Bun.build` for `src/penpot-plugin/plugin.js` with `format: "iife"`, no splitting, output `public/penpot-plugin/plugin.js`.
- [ ] **Step 4:** Tests pass; `bun run build:editor` produces `public/penpot-plugin/*`.
- [ ] **Step 5: Commit** `feat: serve the HTML Hub AI Penpot plugin`.

### Task 2: Design AI mode — prompt, schema, summary, validation (pure)

**Files:**
- Create: `src/ai-design.js`
- Test: `tests/ai-design.test.js`

**Interfaces:**
- Consumes: constants passed in, not imported from server.js: `{ maxList, newIdPattern, colorPattern, coordMax, sizeMax, textMax }`.
- Produces:
  - `DESIGN_AI_SYSTEM_PROMPT: string`, `DESIGN_AI_SCHEMA: object`
  - `sanitizeDesignSummary(shapes: unknown[]) → Shape[]` (the Global Constraints fields only, integers, dedup ids, drops unknown types and anything tagged `previewOf`/inside the preview group)
  - `validateDesignChanges(raw, summary, limits) → { add, update, delete, message, followUp, dropped: string[] } | { error: string, dropped: string[] }` — same return shape as `validateAiChanges`.

- [ ] **Step 1: Write the failing tests** (names and key assertions):
  - `sanitizeDesignSummary keeps known fields and rounds numbers` — `{id:"a",type:"rect",x:1.6,fill:"#fff",evil:1}` → `{id:"a",type:"rect",x:2,fill:"#fff"}`.
  - `sanitizeDesignSummary drops unknown types and preview shapes`.
  - `validateDesignChanges accepts board/rect/ellipse/text adds with new-board parents`.
  - `validateDesignChanges drops non-board parents and preview-group ids` — `dropped` has one reason per entry.
  - `validateDesignChanges caps each list at 300 and rejects duplicate new ids`.
  - `validateDesignChanges rejects layout on non-boards and unknown flex values` (`direction ∈ row|column`, `alignItems/justifyContent ∈ start|center|end|stretch|space-between`).
  - `DESIGN_AI_SCHEMA has only add/update/delete/message/followUp at the top`.
- [ ] **Step 2:** `bun test tests/ai-design.test.js` → FAIL (module missing).
- [ ] **Step 3:** Implement. Prompt: role "UI design assistant editing a Penpot page", absolute coordinates, boards as screens/cards, text needs width/height, use flex layout for stacked content, keep existing shapes unless asked, answer only through the schema. Model the schema on `AI_SCHEMA` (`src/server.js:1853`) with design fields.
- [ ] **Step 4:** Tests pass.
- [ ] **Step 5: Commit** `feat: design AI prompt, schema and validation`.

### Task 3: Route AI requests by file type

**Files:**
- Modify: `src/server.js` (`handleAiEdit`, `runAiEdit`, `runAiAttempt`, `buildAiInput`, `runClaudeCli` args, conversation/decision/delete handlers)
- Test: `tests/ai-edit.test.js` (new `describe("design AI")`; needs the fake Penpot from `designs.test.js` — move `startFakePenpot` into `tests/helpers.js` if it is local to that file)

**Interfaces:**
- Consumes: Task 2 exports.
- Produces: `aiModeFor(fileType) → { kind: "drawing"|"design", systemPrompt, schema, sanitize, validate, review, label }`; `requireAiSlide(slideId) → { row, mode } | { response }` replacing `requireDrawing` in the five AI handlers. `buildAiInput(prompt, summary, history, refine, mode)` uses `mode.label` ("Current diagram elements" / "Current design shapes") and the same `<elements>` tag.

- [ ] **Step 1: Write the failing tests**
  - `design slide uses the design schema and prompt` — fake CLI argv has `--json-schema` equal to `JSON.stringify(DESIGN_AI_SCHEMA)` and `--system-prompt` starting `DESIGN_AI_SYSTEM_PROMPT`'s first line.
  - `design answer is validated with design rules` — fake returns one valid rect + one rect with a non-board parent → 200, `add.length === 1`.
  - `drawing AI unchanged` — existing tests stay green.
  - `non-drawing non-design slide → 400 "AI edit works on drawings and designs"`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement: thread `mode` from `handleAiEdit` through `runAiEdit` → `runAiAttempt` → `runClaudeCli`; `review` for designs is `(summary, changes, dropped) => dropped` until Task 8.
- [ ] **Step 4:** `bun test tests/ai-edit.test.js tests/designs.test.js` pass.
- [ ] **Step 5: Commit** `feat: AI edit for designs uses the design mode`.

### Task 4: Open-preview registry, save and autosave guards

**Files:**
- Modify: `src/designs.js`, `src/server.js` (routes, `handleAiMessageDecision`, version create)
- Test: `tests/designs.test.js`

**Interfaces:**
- Produces (designs service): `openPreview(slideId, { messageId, userId, groupId })`, `closePreview(slideId, messageId)`, `openPreviews(slideId) → [{ messageId, userId, groupId }]`. In memory (lost on restart; leftovers then cleaned by the plugin, Task 6).
- Routes: `POST /api/slides/:id/ai/previews { messageId, groupId }` → 204 (message must be the caller's assistant message with changes); `GET /api/slides/:id/ai/previews` → `{ open: [messageId…] }`; `PATCH …/ai/messages/:mid { applied }` also calls `closePreview`.

- [ ] **Step 1: Write the failing tests**
  - `save version is refused while a preview is open` → 409 `{ code: "preview_open" }`; after PATCH `applied:false` → save works.
  - `autosave skips a design with an open preview` (reuse the presence/autosave test helpers; no new version after the grace period).
  - `previews list is per slide and only the caller's messages can be registered` (other user's message → 404).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; autosave check inside the `withLock` autosave path.
- [ ] **Step 4:** Pass.
- [ ] **Step 5: Commit** `feat: block saves while an AI preview is open`.

### Task 5: Plugin shape logic — summary and Apply (pure, fake Penpot API)

**Files:**
- Create: `src/penpot-plugin/shapes.js`
- Test: `tests/penpot-plugin-shapes.test.js` (with a small in-memory fake of the Plugin API objects Task 0 confirmed)

**Interfaces:**
- Produces:
  - `summarizePage(penpot) → Shape[]` (Task 2 field set, absolute coordinates, skips the preview group and its children)
  - `applyChanges(penpot, changes, basis: Shape[]) → { created: Record<tempId, penpotId>, skipped: string[] }` — inside one undo block; creates parents before children (topological by `parentId`); `skipped` lists update/delete ids whose current state differs from `basis` (geometry, text, fill) or no longer exist.

- [ ] **Step 1: Write the failing tests**
  - `summarizePage returns absolute geometry and parent ids`.
  - `applyChanges creates a board then its children inside it`.
  - `applyChanges runs inside one undo block` (fake records begin/finish once).
  - `applyChanges skips shapes changed since the summary` → `skipped: ["a"]`, other changes applied.
  - `applyChanges sets flex layout on boards`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement with the API names from Task 0 (spike results Step 8: `findShapes`, `type` `rectangle`→summary `rect`, text `align`/string `fontSize`/`fontWeight`, `undoBlockBegin/Finish`, `addFlexLayout` fields). **Step 4:** Pass.
- [ ] **Step 5: Commit** `feat: plugin page summary and apply`.

### Task 6: Plugin preview, discard, cleanup and the message bridge

**Files:**
- Modify: `src/penpot-plugin/shapes.js`, `src/penpot-plugin/plugin.js`, `src/penpot-plugin/ui.js`
- Test: `tests/penpot-plugin-shapes.test.js`

**Interfaces:**
- Produces:
  - `buildPreview(penpot, changes, messageId) → groupId` — one blocked group named `AI preview — not applied`, pluginData `html-hub:preview = <messageId>`; new shapes as proposed, updated shapes as copies at opacity 0.5, deleted shapes as red (`#e03131`) 2 px outline rects.
  - `removePreview(penpot, groupId)`; `cleanupPreviews(penpot, keepMessageIds: string[]) → string[]` (removed message ids).
  - Bridge messages on `BroadcastChannel("html-hub-design")`, all `{ type, fileId, requestId?, … }`; each side ignores messages for another `fileId` (the plugin knows `penpot.currentFile.id`, the page gets it from the design session). Plugin → page: `hello {pageId}` (on open and every 3 s), `selection {ids}`, `result {requestId, ok, data|error}`. Page → plugin: `summary-request`, `preview {changes, messageId}`, `apply {changes, groupId}`, `discard {groupId}`, `cleanup {keep}`.
- [ ] **Step 1: Write the failing tests**
  - `buildPreview adds one locked group and never changes existing shapes` (fake: deep-equal snapshot of existing shapes before/after).
  - `removePreview leaves the page as before buildPreview`.
  - `cleanupPreviews removes groups whose message is not open` — two groups, keep one.
- [ ] **Step 2:** FAIL. **Step 3:** Implement shapes + `plugin.js` message loop (`penpot.ui.open("HTML Hub AI", "<origin>/penpot-plugin/ui.html", { width: 280, height: 120 })`, status text in the UI) + `ui.js` relay. **Step 4:** Pass.
- [ ] **Step 5: Commit** `feat: plugin preview, discard and bridge`.

### Task 7: AI chat on the design page

**Files:**
- Create: `src/design/ai-bridge.js`
- Modify: `src/design/design-page.jsx`, `src/design/styles.css`
- Test: `tests/design-bridge.test.js` (bridge with an in-memory BroadcastChannel stub; Bun has `BroadcastChannel`)

**Interfaces:**
- Consumes: Task 6 messages; `AiChat` props as used in `src/editor/main.jsx:902`; `hubApi.aiEditStream`, `aiSetApplied`; Task 4 preview routes (add `aiPreviewOpen`, `aiPreviews` to `hubApi` in `src/editor/api.js`).
- Produces: `createDesignBridge({ fileId, channel? }) → { connected: boolean, onChange(cb), request(type, payload, timeoutMs = 15000) → Promise, close() }`.

Flow: Send → `request("summary-request")` → `aiEditStream(slideId, { prompt, elements: summary, … })` → if changes: `request("preview", {changes, messageId})` → `aiPreviewOpen` → AiChat shows Apply/Discard. Apply → `request("apply", {changes, groupId})` → `aiSetApplied(true)`; skipped ids shown as a notice. Discard → `request("discard")` → `aiSetApplied(false)`. On connect: `aiPreviews` → `request("cleanup", {keep})`. Save version button disabled while a preview is open.

- [ ] **Step 1: Write the failing tests:** `request resolves with the matching result`, `request rejects on timeout`, `connected flips on hello and back after 10 s without a hello`, `messages for another fileId are ignored`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement bridge + page (AI button only when `aiEnabled`; panel shows "Open Plugins → HTML Hub AI" with the manifest URL to copy when not connected). **Step 4:** Pass; `bun run build:editor` ok.
- [ ] **Step 5: Local browser check** (Playwright script in scratchpad, same as Task 0): with a fake CLI (`AI_CLAUDE_BIN` pointing at `tests/fixtures` fake returning a board + text), Send → preview group appears and existing shapes unchanged → Discard → page identical; Send → Apply → shapes created, one Ctrl+Z removes them all; Save version refused while previewing.
- [ ] **Step 6: Commit** `feat: AI chat on the design page`.

### Task 8: Design layout review and refine

**Files:**
- Create: `src/ai-review-design.js`
- Modify: `src/server.js` (`aiModeFor("PENPOT").review`)
- Test: `tests/ai-review-design.test.js`

**Interfaces:**
- Produces: `reviewDesignProposal(summary, changes, extra = []) → string[]` (same contract as `reviewProposal`).

- [ ] **Step 1: Failing tests:** `siblings overlapping in a board`, `ignored inside flex boards`, `shape sticking out of its board`, `text too large for its box` (estimate width = chars × fontSize × 0.55, height = lines × fontSize × 1.3), `new board overlapping another board`, `clean proposal → []`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement on the post-change scene (summary + changes applied in memory). **Step 4:** Pass, plus one `ai-edit.test.js` case: design refine round runs when the fake's first answer overlaps.
- [ ] **Step 5: Commit** `feat: layout review for design AI`.

### Task 9: Prompt tuning on samples, docs, local sign-off

**Files:**
- Create: `scripts/ai-design-samples.js` (runs the real CLI through the hub API on the three spec samples against an empty page and prints rounds/issues/time)
- Modify: `src/ai-design.js` (prompt), `deploy/local/dev.sh` + `deploy/local/README.md` (AI vars), `IMPLEMENTATION_PLAN.md`, `HOST_SETUP_CHECKLIST.md`

- [ ] **Step 1:** `dev.sh` writes `AI_ALLOWED_EMAILS=<AUTH_DEV_EMAIL>` and an empty `CLAUDE_CODE_OAUTH_TOKEN=` into `dev-settings`; README says to paste the token there.
- [ ] **Step 2:** Run samples (login screen, dashboard card, landing hero): target ≤ 1 remaining issue each within `AI_TIMEOUT_MS`. Tune the prompt; keep results table in the plan's commit message.
- [ ] **Step 3:** Docs: `IMPLEMENTATION_PLAN.md` design AI section; checklist: Cloudflare Access **Bypass** application for path `<APP_HOST>/penpot-plugin/` (Penpot fetches the manifest and code cross-site, without the hub's Access cookie), per-user one-time install (Plugins → install from URL `https://<APP_HOST>/penpot-plugin/manifest.json`).
- [ ] **Step 4:** Full `bun test` (known flaky: upload-pause) and the Task 7 browser check with the real CLI.
- [ ] **Step 5: Commit** `feat: tune design AI prompt; docs and local AI setup`.

---

## Things only the user can do

- Put a `CLAUDE_CODE_OAUTH_TOKEN` in `.localdev/dev-settings` (Task 9) — the assistant cannot read the production `.env`.
- Visual sign-off in a real browser after Task 7 and Task 9.
- Production (after all tasks): Cloudflare OIDC SaaS app, tunnel hostname, Access Bypass for `/penpot-plugin/`, `bash deploy/penpot/setup.sh` on the host.
