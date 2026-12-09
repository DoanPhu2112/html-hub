# Penpot Remote MCP — Phase 1 & Phase 2 Upgrade Design

Date: 2026-12-09 · Status: Approved (Approach A) · Branch: `AI-Integration`
Builds on: `docs/superpowers/specs/2026-12-09-penpot-mcp-design.md`

---

## 1. Objective & Scope

Upgrade HTML Hub's Penpot Remote MCP from v1 to a reliable, agent-friendly UI/UX design platform by delivering **Phase 1 (Stability & Correctness)** and **Phase 2 (Agent Usability)** while preserving full backward compatibility with all existing 11 MCP tools, built-in AI Chat, and Penpot gate scripts.

### Issues & Requirements Covered

| Group | Covered IDs & Sections |
|---|---|
| Connection Management | BUG-01, BUG-02, BUG-05 · Section 3 (auto-init, 6-state machine, independent heartbeat, health checks, reconnect) |
| Operation Execution | BUG-03, BUG-04, BUG-10 · Section 4 (tracked operations, SQLite persistence, idempotency, chunked batching, cancellation, rollback, resume) |
| Automatic Navigation | BUG-09 · Section 5 (`open_design`, `focus_design`, `get_active_design`, `close_design`, `switch_design`, explicit `slideId` & `pageId`) |
| Screenshot & Visual Tools | BUG-06, BUG-07, BUG-11 · Section 6 (fixed export, bounds validation, non-blocking encoding, MCP image format, batch & visual tools) |
| Rich Design Context | BUG-08 · Section 7 (normalized fills including `fillImage`, full geometry/style/layout metadata, pagination, filtering, search, revision diff) |
| Asset Management | Section 10 (PNG/JPEG/WebP/GIF/SVG/Base64, batch import, SSRF & SVG sanitization, SHA-256 deduplication, asset lifecycle tools) |
| Automatic UI Validation | BUG-11 · Section 11 (deterministic `validate_layout` detecting overflow, overlaps, contrast, alignment, spacing, radii, duplicates, zero-size, missing assets) |
| Structured Errors & Observability | BUG-12 · Section 13 (structured error codes, retry hints, `correlationId`, structured JSON logging) |
| Security & Testing | Sections 14 & 15 (strict per-user isolation, SVG sanitization, SSRF protection, comprehensive unit & integration tests) |

### Explicitly Out of Scope (Deferred to Phase 3 & Phase 4)
- Native Penpot design tokens, component libraries, variant publishing, and prototype interactions (Phase 3).
- Vector path/mask/gradient/shadow creation primitives beyond reading existing ones and optional `createShapeFromSvg` (Phase 3).
- Full observability metrics dashboard, audit log export UI, and multi-browser Playwright E2E benchmarking suite (Phase 4).

---

## 2. Confirmed Root Causes in Existing Code

Inspection of the current implementation confirmed the exact causes of the observed failures:

1. **BUG-01 / BUG-05 (Plugin disconnects after heavy operations & inconsistent status):**
   - `src/penpot-plugin/plugin.js` sends `hello` on `setInterval(hello, 3000)` inside Penpot's single-threaded plugin sandbox.
   - `src/design/ai-bridge.js` expires the connection after `HELLO_TIMEOUT_MS = 10_000` by resetting `instanceId = null` and emitting `connected = false`.
   - `applyChanges()` in `src/penpot-plugin/shapes.js` executes all shape mutations synchronously in a single tight loop. Any batch exceeding 10 seconds starves `setInterval(hello)`, triggers `helloTimer`, sends `{ type: "status", pluginConnected: false }` over WebSocket, and drops the eventual `result` reply because `message.instanceId !== instanceId` (now `null`).
2. **BUG-02 (Manual Reconnect required on tabs):**
   - `src/design/design-page.jsx` only posts `{ type: "hub-ai:want" }` when `autoloadState === "waiting"`. If the Penpot iframe posts `"waiting"` before `/api/auth/me` resolves `mcpEnabled` or before the listener attaches, auto-load never triggers. There is also no automatic recovery retry if the plugin stops responding.
3. **BUG-03 / BUG-04 / BUG-10 (25s timeouts, silent background completion, duplicate layers on retry):**
   - `src/mcp/bridge.js` (`defaultTimeoutMs = 25_000`) and `src/design/design-page.jsx` (hardcoded `25_000` / `30_000`) use synchronous fire-and-wait RPC without operation IDs, progress events, chunked execution, or idempotency keys.
4. **BUG-06 / BUG-07 (Screenshot timeout, plugin disconnect, empty/metadata-only responses):**
   - `encodeBase64()` in `src/penpot-plugin/shapes.js` performs byte-by-byte string concatenation (`out += ...`) for up to 4 MB inside QuickJS, blocking the sandbox thread past `HELLO_TIMEOUT_MS`.
   - `mcpExportPng()` does not validate `target.width > 0 && target.height > 0` before calling `target.export()`.
   - Multi-board screenshot workflows have no batching or tracked operation support.
5. **BUG-08 (Imported images appear as rectangles with `fill: null`):**
   - `summarizeShape()` in `src/penpot-plugin/shapes.js` reads only `shape.fills[0].fillColor`, ignoring `shape.fills[0].fillImage` set during image creation.
6. **BUG-12 (Generic error strings):**
   - `src/mcp/tools.js` and `src/mcp/protocol.js` return unstructured plain-text error messages without error codes, retryability flags, operation state, or correlation IDs.

---

## 3. Architecture Overview (Approach A)

```text
MCP Client (Claude / ChatGPT / mcp-remote)
  │  POST /mcp (JSON-RPC 2.0 + Bearer)
  ▼
src/mcp/protocol.js          ◄── assigns correlationId, formats structured errors
  │
  ▼
src/mcp/tools.js             ◄── tool routing, validation, adaptive sync-to-async wait
  ├── src/mcp/errors.js      ◄── canonical error codes & envelopes
  ├── src/mcp/operations.js  ◄── SQLite-backed operation lifecycle & idempotency store
  ├── src/mcp/assets.js      ◄── SVG sanitizer, imageInfo, base64/URL/batch import, dedup
  ├── src/ai-review-design.js◄── deterministic layout validation engine
  └── src/mcp/bridge.js      ◄── 6-state tab registry, heartbeat, progress events, nav
        │  WebSocket (/ws/mcp-bridge)
        ▼
Tab: src/design/design-page.jsx + src/design/ai-bridge.js
  │  6-state machine, busy-aware lease, auto-connect/retry, remote reconnect
  │  BroadcastChannel("html-hub-design")
  ▼
Plugin UI: src/penpot-plugin/ui.js (fast base64 helper, progress/cancel relay)
  │  window.postMessage
  ▼
Plugin Sandbox: src/penpot-plugin/plugin.js + src/penpot-plugin/shapes.js
  │  chunked async apply (batchSize=25, yield), cancel/rollback, rich context,
  │  validated screenshot export, revision tracking, SVG/image placement
  ▼
Live Penpot Canvas
```

### Module Boundaries

| File | Responsibility |
|---|---|
| `src/mcp/errors.js` *(new)* | Canonical `McpErrorCode` enum, `McpStructuredError` class, `formatToolError()` envelope builder, structured logger helper with `correlationId`. |
| `src/mcp/operations.js` *(new)* | SQLite schema (`mcp_operations`, `mcp_idempotency`), operation state transitions, payload hashing, idempotency deduplication & conflict detection, progress updates, cancellation flags, TTL pruning. |
| `src/mcp/assets.js` *(new)* | Safe SVG sanitization & dimension extraction, raster/SVG/Base64/batch asset ingestion, SHA-256 deduplication, asset lifecycle queries (`list`, `get`, `find`, `replace`, `deleteUnused`). |
| `src/mcp/bridge.js` *(upgraded)* | Per-user tab registry with explicit 6-state connection machine, independent ping/pong heartbeat & stale session reaper, active design tracking, progress & cancel message routing, remote reconnect & tab focus/close commands. |
| `src/mcp/tools.js` *(upgraded)* | All existing 11 tools (backward-compatible) + Phase 1 & Phase 2 tools, adaptive sync-to-async execution, structured errors, explicit `slideId` & `pageId` targeting. |
| `src/mcp/protocol.js` *(upgraded)* | Generates per-request `correlationId`, logs structured tool metrics/errors, ensures uncaught exceptions return structured error envelopes. |
| `src/design/ai-bridge.js` *(upgraded)* | Explicit 6-state machine (`DISCONNECTED`, `CONNECTING`, `CONNECTED`, `BUSY`, `RECONNECTING`, `ERROR`), plugin handshake verification, busy-aware lease extension, progress/cancel message forwarding. |
| `src/design/design-page.jsx` *(upgraded)* | Eliminates `hub-ai:want` race, automatic plugin reconnect backoff, WS pong watchdog, handles `reconnect`, `focus`, `close`, `cancel-op` server messages, forwards `progress` frames. |
| `deploy/penpot/hub-ai-autoload.js` *(upgraded)* | Adds `hub-ai:ping` state query so design pages always synchronize state regardless of iframe load timing. |
| `src/penpot-plugin/plugin.js` & `ui.js` *(upgraded)* | Handshake metadata (`pluginVersion`, `capabilities`), async message handler supporting progress notifications & cancellation, fast base64 encoding offload in `ui.js` (with fast chunked fallback in `shapes.js`). |
| `src/penpot-plugin/shapes.js` *(upgraded)* | Chunked async `applyChangesAsync` with yield/progress/cancel/rollback/resume, rich normalized `summarizeShape` with `fills[]` (`fillImage` + pluginData metadata), context pagination/filter/search/revision diff, validated PNG/JPEG screenshot export, optional `createShapeFromSvg`. |
| `src/ai-review-design.js` *(upgraded)* | Preserves `reviewDesignProposal()` and adds full `validateLayout()` deterministic quality checker. |
| `src/server.js` *(upgraded)* | Idempotent migration for `ai_images` (`sha256`, `source_url`) and `mcp_operations`/`mcp_idempotency`; wires new dependencies into `createMcpTools` and `createMcpBridge`. |

---

## 4. Detailed Design

### 4.1 Connection Management & Heartbeat (Section 3)

#### Connection State Machine
Both `ai-bridge.js` (browser↔plugin) and `bridge.js` (server↔browser) track explicit states:

| State | Meaning | Transitions |
|---|---|---|
| `DISCONNECTED` | No active WS or plugin instance | → `CONNECTING` on WS open or autoload start |
| `CONNECTING` | WS open or plugin loading; awaiting plugin handshake | → `CONNECTED` on verified plugin `hello` handshake; → `ERROR` / `DISCONNECTED` on timeout/close |
| `CONNECTED` | Verified plugin handshake active & idle | → `BUSY` when an operation starts; → `RECONNECTING` if heartbeat lapses; → `DISCONNECTED` on tab close |
| `BUSY` | Executing an active operation (`currentOperationId` set) | → `CONNECTED` on operation completion/cancel; → `RECONNECTING` only if BOTH `hello` and `progress` cease for `BUSY_STALE_MS` (35s) |
| `RECONNECTING` | Attempting WS reconnect or `hub-ai:open` plugin reload | → `CONNECTING` / `CONNECTED` on recovery; → `ERROR` after max retries |
| `ERROR` | Unrecoverable plugin or bridge failure (with `lastError`) | → `CONNECTING` on `reconnect_design` or user reload |

#### Handshake Requirement
- Opening `/ws/mcp-bridge` registers the tab in state `CONNECTING` (`pluginConnected: false`).
- A tab transitions to `CONNECTED` **only** after receiving a plugin handshake message `{ type: "hello", fileId, instanceId, pageId, pluginVersion, capabilities }` relayed from the plugin sandbox through `ui.js` → `design-page.jsx` → WS `{ type: "status", state: "CONNECTED", pluginConnected: true, handshake: { instanceId, fileId, pageId, pluginVersion, capabilities } }`.

#### Independent Heartbeat & Stale Session Cleanup
- **WS Heartbeat:** Browser sends `{ type: "ping", ts }` every `15s`; server replies `{ type: "pong", ts, serverTime }` and updates `tab.lastHeartbeatAt`. Server also runs a lightweight reaper every `30s` (or lazily on access) marking tabs with no message/heartbeat for `> 90s` as stale and closing them.
- **Browser Pong Watchdog:** If the browser receives no `pong` within `10s` of a `ping`, it closes and reconnects the WebSocket using exponential backoff (`1s → 2s → 4s → 8s → 15s` + ±20% jitter).
- **Plugin Busy Lease:** While `inFlight > 0` in `ai-bridge.js`, any `progress` or `hello` frame resets the lease timer (`BUSY_STALE_MS = 35_000`, vs idle `HELLO_TIMEOUT_MS = 12_000`). The plugin itself emits `hello` after each async batch yield so a 60-second operation never triggers a false disconnect.

#### Automatic Plugin Initialization & Recovery
- `design-page.jsx` sends `{ type: "hub-ai:ping" }` and `{ type: "hub-ai:want" }` both when `pluginWanted` becomes true and on iframe `load` (idempotent in `hub-ai-autoload.js`).
- If the plugin has not completed handshake within `12s` after workspace ready (or drops unexpectedly while visible), `design-page.jsx` automatically dispatches `{ type: "hub-ai:open" }` up to 3 times with backoff (`5s`, `10s`, `20s`).
- Server-initiated `{ type: "reconnect" }` over WS triggers `reconnectPlugin()` in `design-page.jsx` and waits for handshake recovery.
- **Penpot 2.19 Restriction (Documented):** First-time installation of the plugin on a fresh Penpot profile requires one automatic iframe reload (handled by `hub-ai-autoload.js`) because Penpot validates `content:write` permissions against the profile plugin list loaded at workspace bootstrap.

#### New Connection Tools
- `get_connection_status({ slideId? })`: Returns state (`DISCONNECTED`..`ERROR`), `pluginConnected`, `lastHeartbeatAt`, `connectionAgeMs`, `currentOperationId`, `handshake`, `reconnectCount`, and all tabs summary.
- `health_check({ slideId? })`: Performs an active end-to-end round-trip `mcp-ping` through Server → WS → `BroadcastChannel` → Plugin sandbox, returning latency breakdown (`wsAlive`, `pluginResponsive`, `roundTripMs`, `activePage`, `state`).
- `reconnect_design({ slideId?, waitForReadyMs? })`: Triggers remote plugin reconnect on the target tab and waits (default `15s`) for verified handshake.

---

### 4.2 Tracked Operations, Idempotency & Batch Execution (Section 4)

#### SQLite Schema (`initMcpOperationsSchema(db)`)
```sql
CREATE TABLE IF NOT EXISTS mcp_operations (
  operation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  slide_id TEXT NOT NULL,
  page_id TEXT,
  action TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('QUEUED','RUNNING','SUCCEEDED','PARTIALLY_SUCCEEDED','FAILED','CANCELLED')),
  idempotency_key TEXT,
  payload_hash TEXT,
  total_actions INTEGER NOT NULL DEFAULT 0,
  completed_actions INTEGER NOT NULL DEFAULT 0,
  progress REAL NOT NULL DEFAULT 0,
  phase TEXT,
  correlation_id TEXT,
  temp_id_map_json TEXT,
  result_json TEXT,
  error_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mcp_ops_user_created ON mcp_operations(user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_ops_user_idem ON mcp_operations(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
```
- Completed/terminal operations are retained for 24 hours (pruned opportunistically on write).
- On server startup, any leftover `QUEUED` or `RUNNING` operations from a prior process crash are marked `FAILED` with error code `PLUGIN_DISCONNECTED` ("Server restarted while operation was in progress").

#### Idempotency Rules
- Mutation requests (`apply_design_changes`, `export_multiple_boards`) accept optional `idempotencyKey` (1–128 chars).
- Server computes `payloadHash = sha256(canonicalJson({ slideId, pageId, action, normalizedPayload }))`.
- Lookup `(userId, idempotencyKey)`:
  - **Hit + same `payloadHash`:**
    - If terminal (`SUCCEEDED` / `PARTIALLY_SUCCEEDED` / `FAILED` / `CANCELLED`): return stored result immediately with `idempotentReplay: true`.
    - If `QUEUED` / `RUNNING`: attach to the active operation (wait up to `waitMs` if `executionMode !== "async"`) and return status without dispatching a duplicate.
  - **Hit + different `payloadHash`:** Reject immediately with `INVALID_PAYLOAD` (`details.reason = "idempotency_key_conflict"`).
- `tempIdMap` (`{ [agentTempId]: penpotShapeId }`) is persisted on every batch progress update and on completion, allowing agents to inspect created IDs or resume without recreating completed shapes.

#### Adaptive Sync-to-Async Execution
- `apply_design_changes` accepts:
  - Existing: `slideId`, `add`, `update`, `delete`
  - New optional: `pageId`, `idempotencyKey`, `executionMode` (`"auto"` | `"sync"` | `"async"`, default `"auto"`), `waitMs` (default `15_000`, range `0..25_000`), `batchSize` (default `25`, range `1..100`), `rollbackOnError` (default `false`), `resumeOperationId`.
- Flow:
  1. Server validates payload upfront (all shapes, coordinates, parent references, image IDs; `maxList` raised to `1000` for MCP calls).
  2. Server creates `operationId` (`op_<random>`) in `QUEUED` state and dispatches to the tab's serialized slide queue.
  3. If `executionMode === "async"` (or `waitMs === 0`), return immediately:
     `{ operationId, status: "QUEUED", totalActions, slideId, pageId }`.
  4. Otherwise (`"auto"` or `"sync"`), wait up to `waitMs` (or up to `60_000` in explicit `"sync"` mode) for the operation promise:
     - If completed in time: return full result including `operationId`, `status` (`SUCCEEDED` or `PARTIALLY_SUCCEEDED`), `addedIds`, `updatedIds`, `deletedIds`, `succeeded`, `failed`, `skipped`, `unmoved`, `warnings`, `revision`.
     - If still running when `waitMs` elapses (in `"auto"` mode): return clean non-error progress response:
       `{ operationId, status: "RUNNING", completedActions, totalActions, progress, phase, slideId, recommendedAction: "get_operation_status" }` — **never timing out the HTTP request** while execution continues reliably.

#### Chunked Batch Execution, Rollback & Resume in Plugin (`shapes.js`)
- `applyChangesAsync(penpot, changes, basis, media, options)`:
  - Pre-orders `add` items via topological parent-first `orderAdds()` + `sortFlexSiblings()`.
  - Opens a single `undoBlock = penpot.history.undoBlockBegin()` inside `try / finally { penpot.history.undoBlockFinish(undoBlock); }`.
  - Executes work in chunks of `batchSize` (default 25 actions: creates, updates, deletes):
    - Each action records into `succeeded[]`, `failed[]` (with `{ action, id, error }`), or `skipped[]`.
    - Supports `resumeOperationId`: skips `add` entries whose `tempId` already exists in the prior operation's `tempIdMap` (resolving their children's `parentId` to the already-created Penpot shape IDs!).
    - Between chunks: checks `isCancelled()`, emits `{ type: "progress", requestId, operationId, completedActions, totalActions, progress, phase, createdChunk }`, triggers a `hello` heartbeat, and yields via `await new Promise((r) => setTimeout(r, 0))`.
    - On `cancel` or fatal error with `rollbackOnError: true`: removes all shapes created in this operation in reverse order and restores pre-update snapshots where applicable, finishing cleanly with `CANCELLED` or `FAILED`.

#### New Operation Tools
- `get_operation_status({ operationId })`: Returns live progress, status, `tempIdMap`, and full result/error once terminal.
- `list_operations({ slideId?, status?, limit? })`: Lists recent operations for the authenticated user.
- `cancel_operation({ operationId, rollback? })`: Signals cancellation to the bridge & plugin (and marks `QUEUED` operations `CANCELLED` immediately).

---

### 4.3 Automatic Design Navigation (Section 5)

- `bridge.js` maintains `activeSlideIdByUser: Map<userId, string>` updated on browser tab focus (`active` WS message), `open_design`, `focus_design`, and `switch_design`.
- `open_design({ slideId, activate = true, autoConnect = true, waitForReady = true, waitForReadyMs = 25_000 })`:
  1. Validates `slideId` exists and is not deleted.
  2. If already open & connected: activates it (marks `activeSlideId`, sends `focus` hint to browser) and returns `{ slideId, title, url, status: "already_open", connectionState, pluginConnected: true }`.
  3. If already open & loading: if `autoConnect`, sends `reconnect` hint if needed and waits up to `waitForReadyMs`.
  4. If not open: prefers an idle Hub home tab (`role === "hub"`), else tries opening a new tab via `window.open(url, "_blank")` from an open Hub tab when requested without disrupting other open designs (respecting browser popup blockers — falls back to navigating a safe tab without an open AI preview).
  5. If no browser tab is connected or navigation is blocked by an open AI preview/popup blocker: returns structured `DESIGN_NOT_OPEN` error containing `details: { url, slideId, reason }` and `recommendedAction`.
- **New Navigation Tools:**
  - `focus_design({ slideId })`: Sets `slideId` as active target and sends focus hint to its browser tab.
  - `switch_design({ slideId, autoConnect?, waitForReady? })`: Switches active design to `slideId`, opening it if not already open.
  - `get_active_design()`: Returns active `slideId`, title, URL, connection state, `activePage`, and count of open tabs.
  - `close_design({ slideId })`: Sends close request to the matching browser tab; reports whether the tab closed or if browser security prevented script-closing a user-opened tab.
- **Explicit `slideId` & `pageId` Targeting:** Every canvas tool (`get_design_context`, `get_selection`, `apply_design_changes`, `export_*`, `validate_layout`, `get_shape*`, `search_shapes`, etc.) accepts optional `slideId` and `pageId`. If `pageId` differs from `penpot.currentPage.id`, the plugin switches to `pageId` before executing (rejecting invalid `pageId` with `INVALID_PAYLOAD`).

---

### 4.4 Screenshot Export & Visual Tools (Section 6)

#### Fixes to `export_design_screenshot`
- **Pre-export Validation:**
  - Rejects missing targets with `INVALID_SHAPE_ID` or `INVALID_EXPORT_BOUNDS` (empty canvas).
  - Rejects targets with `!(width > 0 && height > 0)` with `INVALID_EXPORT_BOUNDS`.
- **Parameters:** `slideId?`, `pageId?`, `shapeId?`, `format` (`"png" | "jpeg"`, default `"png"`), `scale` (`0.25..4`, default `1`), `width?`, `height?`, `maxBytes?` (default `4 MB`), `background?` (`"transparent"` or hex color).
  - If `width` or `height` is provided, computes effective `scale = Math.min(width / target.width, height / target.height)` clamped to `[0.25, 4]`.
  - For `background`: passes Penpot export option or documents solid background behavior (note: JPEG automatically composites opaque background).
- **Non-Blocking Encoding:**
  - Replaces `out += ...` in `encodeBase64()` with chunked array encoding (`chunks.push(...)` + `chunks.join("")`) AND yields every 256 KB during encoding in `shapes.js` (and when running in browser `ui.js`, converts raw `Uint8Array` via native `btoa` in 32 KB slices) so plugin heartbeat is never blocked.
- **Strict MCP Image Response:**
  - Always returns:
    ```json
    {
      "content": [
        { "type": "image", "data": "<base64>", "mimeType": "image/png" },
        { "type": "text", "text": "{\"slideId\":...,\"shapeId\":...,\"name\":...,\"width\":...,\"height\":...,\"format\":\"png\",\"bytes\":...}" }
      ]
    }
    ```
  - If export yields 0 bytes or fails base64 validation, returns structured error `SCREENSHOT_RENDER_FAILED` — never metadata-only success.

#### New Visual Tools
- `export_board({ slideId?, pageId?, boardId, format?, scale?, width?, height?, background? })`: Validates target is a board (or top-level container) and exports it.
- `export_page({ slideId?, pageId?, region?, format?, scale?, background? })`: Exports the page's top-level boards or a specified bounding region (`{ x, y, width, height }`) by exporting matching boards/root.
- `export_selection({ slideId?, pageId?, format?, scale?, background? })`: Exports currently selected shape(s).
- `export_multiple_boards({ slideId?, pageId?, boardIds?, format?, scale?, executionMode?, waitMs?, idempotencyKey? })`: Tracked operation that sequentially exports multiple boards (default: all top-level boards on the page) with progress reporting and yields between boards so exporting 10 boards never disconnects or times out. When returning completed results (either synchronously or via `get_operation_status({ operationId, includeImages: true })`), returns MCP `image` content blocks for each exported board alongside a JSON summary text block containing `{ boardId, name, width, height, mimeType, bytes }`.
- `get_design_preview({ slideId?, pageId?, scale? })`: Lightweight lower-res (`scale: 0.5`, JPEG/PNG) overview screenshot of the primary board or first top-level board.
- `get_canvas_bounds({ slideId?, pageId? })`: Returns bounding box (`minX`, `minY`, `maxX`, `maxY`, `width`, `height`), board list with bounds, and empty-canvas flag.
- `compare_design_versions({ slideId?, fromVersion?, toVersion? })`: Compares two saved versions (or live canvas against latest saved version) at the metadata/structural level (version metadata, size/hash delta, Penpot revn delta; when comparing live vs cached snapshot revision, includes added/removed/modified shape summary).

---

### 4.5 Rich Design Context & Optimization (Section 7)

#### Normalized Shape Schema & BUG-08 Image Metadata Fix
- When `applyChanges` places an `image` shape, it stores Hub metadata on the shape via `shape.setPluginData("html-hub:image-meta", JSON.stringify({ imageId, sourceUrl, fit, naturalWidth, naturalHeight }))`.
- `summarizeShape(shape, options)` emits normalized fields (preserving legacy `fill`, `stroke`, `strokeWidth`, `radius`, `textColor` for backward compatibility):
  - Identity & hierarchy: `id`, `type`, `name`, `parentId`, `childrenIds`, `zIndex`
  - Geometry: `x`, `y` (absolute), `relativeX`, `relativeY` (relative to parent), `width`, `height`, `bounds: { x, y, width, height, right, bottom }`, `rotation`
  - Visibility & flags: `visible` (`!shape.hidden`), `locked` (`Boolean(shape.blocked)`), `clipContent`
  - Appearance:
    - `fills`: array of normalized fill objects:
      - Solid: `{ type: "solid", color, opacity }`
      - Gradient: `{ type: "gradient", gradientType, startX, startY, endX, endY, stops, opacity }`
      - Image (BUG-08 fix): `{ type: "image", imageId, penpotMediaId, sourceUrl?, width, height, mtype, fit, opacity }`
    - `strokes`: array of `{ color, width, opacity, style, alignment }`
    - `shadows`: array of `{ style, color, opacity, offsetX, offsetY, blur, spread, hidden }`
    - `blur`: `{ type, value, hidden }` (when present)
    - `borderRadius` & `cornerRadii: { r1, r2, r3, r4 }` (when individual radii differ)
    - `opacity`
  - Typography (for `text`): `text`, `fontFamily`, `fontSize`, `fontWeight`, `lineHeight`, `letterSpacing`, `textAlign`, `textColor`, `growType`, `textTransform`, `textDecoration`
  - Layout & constraints: `layout` (flex `direction`, `gap`, `rowGap`, `columnGap`, `padding` / 4-side padding, `alignItems`, `justifyContent`, `wrap`; or grid summary if `shape.grid`), `constraints` (`horizontal`, `vertical`)
  - Component metadata (read-only in Phase 2): `componentId`, `componentFileId`, `isComponentInstance`, `isComponentRoot`
- Shapes whose primary fill is `fillImage` remain `type: "rect"` (or carry `hasImageFill: true` + complete `fills[0]` with `type: "image"`) so existing schemas don't break while agents unambiguously see image presence, dimensions, `imageId`, and `sourceUrl`.

#### Context Filtering, Pagination & Revision Diff
- `get_design_context` gains optional parameters: `pageId`, `boardId`, `types[]`, `depth`, `offset` (default `0`), `limit` (alias/successor to `maxShapes`, default `200`, max `2000`), `includeRichMetadata` (default `true`).
- Plugin maintains a per-page monotonic `revision` counter + lightweight shape snapshot cache (`state.revisions`, last 20 revisions per page) bumped whenever shapes change or are read with a diff.
- **New Context Tools:**
  - `get_shape({ slideId?, pageId?, shapeId, includeChildren? })`: Returns full rich metadata for a single shape (or `INVALID_SHAPE_ID`).
  - `get_shape_tree({ slideId?, pageId?, rootId?, maxDepth? })`: Returns hierarchical tree `{ id, type, name, bounds, visible, locked, children: [...] }` without bulky style payloads.
  - `get_board_context({ slideId?, pageId?, boardId, depth?, limit? })`: Returns only the target board and its descendants.
  - `get_design_summary({ slideId?, pageId? })`: Lightweight overview — pages, board list with bounds & child counts, shape counts by type, image count, total shapes, active `revision`.
  - `search_shapes({ slideId?, pageId?, query?, types?, boardId?, hasImage?, limit? })`: Case-insensitive search by shape `name` or `text` content + type/board filter.
  - `get_context_diff({ slideId?, pageId?, sinceRevision })`: Compares current page shapes against cached `sinceRevision` and returns `{ fromRevision, toRevision, added, updated, deleted }` (or `REVISION_CONFLICT` if `sinceRevision` is unknown/expired).

---

### 4.6 Asset Management & Safe SVG Support (Section 10)

#### Database Extension (`ai_images`)
Idempotent migration in `src/server.js`:
- `ALTER TABLE ai_images ADD COLUMN sha256 TEXT`
- `ALTER TABLE ai_images ADD COLUMN source_url TEXT`
- `ALTER TABLE ai_images ADD COLUMN created_at TEXT`
- Index: `CREATE INDEX IF NOT EXISTS idx_ai_images_slide_hash ON ai_images(slide_id, sha256)`

#### Asset Ingestion (`src/mcp/assets.js`)
- Supported formats: PNG, JPEG, WebP, GIF (validated via magic bytes in `imageInfo()`), and **SVG** (validated & sanitized).
- **SVG Sanitization:**
  - Enforces UTF-8 XML starting with `<svg`, max size `1 MB` (raster limit remains `5 MB`).
  - Strips `<script>`, `<foreignObject>`, `<iframe>`, `<object>`, `<embed>`, `<animate*>` event triggers, all `on*` attributes, `javascript:` / `vbscript:` / `data:text/html` URIs, and external `http(s):` references in `href`/`xlink:href`/`url(...)`.
  - Extracts `width` / `height` from attributes or `viewBox` (defaulting to `24x24` if absent, bounded to `1..20000`).
- **Inputs supported on `import_image_from_url` (and batch):**
  - Public `url` (fetched via existing SSRF-safe `safeFetch` with redirect & size limits), OR `base64` + optional `mimeType` / `svg` text.
  - Optional `items[]` for batch import (up to 20 items per call, returning per-item `{ ok, imageId, deduplicated, ... }` or structured error).
  - Content-hash deduplication: matching `(slideId, sha256)` reuses the existing `imageId` and returns `deduplicated: true`.
  - When placing an SVG asset (`image/svg+xml`) via `apply_design_changes` (default `asVector: true`), the plugin uses `penpot.createShapeFromSvg(svgString)` (feature-detected) to create native editable vector shapes resized/positioned to the requested bounds; if `createShapeFromSvg` is unavailable in the runtime, it returns a structured `INVALID_PAYLOAD` error explaining the runtime limitation.

#### New Asset Lifecycle Tools
- `list_assets({ slideId?, mime?, query? })`: Lists stored assets for the design (`imageId`, `name`, `mime`, `width`, `height`, `sha256`, `sourceUrl`, `createdAt`).
- `get_asset({ slideId?, imageId })`: Returns asset metadata (and optional `includeBase64: true`).
- `find_asset({ slideId?, query?, sourceUrl?, sha256? })`: Searches existing assets so agents reuse logos/icons without re-importing.
- `replace_asset({ slideId?, imageId, url?, base64?, name? })`: Replaces an asset's bytes/metadata (validated & sanitized) and reports affected shapes if the canvas is open.
- `delete_unused_assets({ slideId?, dryRun? })`: Inspects live canvas shapes (via plugin) to find stored assets not referenced by any shape's `fills` / `image-meta`, deletes them (unless `dryRun: true`), and returns `{ deletedIds, keptIds }`.

---

### 4.7 Automatic UI Quality Validation (Section 11)

`validateLayout(shapes, options)` in `src/ai-review-design.js` performs deterministic geometric, hierarchy, and visual checks and returns:

```json
{
  "slideId": "test-mobile-app",
  "pageId": "...",
  "summary": { "totalShapes": 120, "errorCount": 2, "warningCount": 5, "infoCount": 1 },
  "issues": [
    {
      "type": "TEXT_OVERFLOW",
      "severity": "warning",
      "shapeId": "shape_123",
      "message": "Text exceeds its container width (~240px needed vs 180px box)",
      "metrics": { "neededWidth": 240, "actualWidth": 180 }
    }
  ]
}
```

#### Checks Implemented
1. `ZERO_SIZE` (`error`): `width <= 0 || height <= 0`.
2. `BOARD_OVERFLOW` (`warning`): Child extends beyond parent board bounds (> 1 px tolerance).
3. `TEXT_OVERFLOW` (`warning`): Estimated width/height (using font size, character metrics, line count) exceeds fixed text box by > 15%.
4. `UNINTENTIONAL_OVERLAP` (`warning`): Sibling shapes inside a non-flex board overlap **excluding intentional layering** (a shape wholly contained inside another like text on a button, a full-bleed background rect covering ≥ 90% of its parent board, or explicitly invisible shapes).
5. `MISSING_ASSET` (`error`): Image-tagged shape (`hasImageFill` or `image-meta`) whose `fillImage` is missing/broken or references a deleted Hub asset.
6. `INVALID_PARENT` (`error`): `parentId` references a non-existent shape or non-container shape.
7. `LOW_CONTRAST` (`warning`): Text `textColor` vs effective background fill (immediate containing sibling rect or parent board solid fill) has WCAG 2.1 contrast ratio `< 4.5` (normal text) or `< 3.0` (large text ≥ 18px bold / ≥ 24px).
8. `DUPLICATE_LAYER` (`warning`): Two siblings with identical `type`, `name`, `x`, `y`, `width`, `height` (and same `text` if text shape) — directly catches accidental duplicate renders.
9. `MISALIGNED_ELEMENTS` (`info`): Sibling elements in a non-flex board whose left/top edges differ by `1–4 px` (near-miss alignment).
10. `INCONSISTENT_SPACING` (`info`): Vertical/horizontal sibling stacks with ≥ 3 items where gaps vary slightly (`1–4 px`) around the median gap.
11. `INCONSISTENT_RADIUS` (`info`): Sibling rects/cards of similar size using near-identical radii (e.g., `8px` vs `9px`).
12. `MISSING_FONT` (`info`): Text shape with empty/unresolved font family when expected.
13. `BROKEN_COMPONENT_REF` (`warning`): Component instance with missing `componentId` reference.

Tool: `validate_layout({ slideId?, pageId?, boardId?, maxIssues?, severities? })`.

---

### 4.8 Structured Errors, Security & Observability (Sections 13 & 14)

#### Error Envelope (`src/mcp/errors.js`)
Every failed tool invocation returns `isError: true` with a single JSON text block:
```json
{
  "error": {
    "code": "OPERATION_TIMEOUT",
    "message": "Design operation has not completed",
    "retryable": true,
    "correlationId": "cor_a1b2c3d4",
    "operationId": "op_123",
    "operationState": "RUNNING",
    "recommendedAction": "get_operation_status",
    "details": {}
  }
}
```

Canonical error codes:
`PLUGIN_DISCONNECTED`, `DESIGN_NOT_OPEN`, `DESIGN_BUSY`, `OPERATION_TIMEOUT`, `INVALID_PAYLOAD`, `INVALID_SHAPE_ID`, `INVALID_PARENT_ID`, `ASSET_NOT_FOUND`, `ASSET_FETCH_FAILED`, `SCREENSHOT_RENDER_FAILED`, `INVALID_EXPORT_BOUNDS`, `REVISION_CONFLICT`, `INTERNAL_ERROR`.

#### Correlation IDs & Logging
- `protocol.js` assigns `correlationId = "cor_<random>"` to every `tools/call` (or accepts client header `x-correlation-id`).
- Forwarded through `bridge.js` → WS frames → `design-page.jsx` → `BroadcastChannel` → `plugin.js`.
- Structured JSON log lines emitted on server (`[mcp]` prefix) with `{ ts, correlationId, userId, tool, slideId, operationId, durationMs, outcome, errorCode? }`, never logging Bearer tokens or raw image/SVG bytes.

#### Security Boundaries Maintained
- Strict `userId` scoping on every tab, operation (`get_operation_status`, `list_operations`, `cancel_operation`), asset, and design lookup — zero cross-user leakage.
- Same-origin + authenticated session check on `/ws/mcp-bridge`.
- SSRF protection (`safeFetch`), MIME/magic-byte verification, payload/file size limits, and strict SVG sanitization.
- AI Chat open-preview protection preserved (MCP mutations and saves never clobber an unapplied AI Chat preview).

---

## 5. Verification & Testing Plan

Add/update automated tests under `tests/` covering all Phase 1 & Phase 2 behaviors:
1. `tests/mcp-bridge.test.js`: 6-state machine transitions, handshake requirement, heartbeat/pong tracking, stale tab cleanup, busy-lease non-disconnect, multi-tab isolation, active design tracking, navigation (`open_design`, `focus_design`, `switch_design`, `close_design`, `get_active_design`), `reconnect_design`.
2. `tests/mcp-operations.test.js` *(new)*: SQLite persistence, `QUEUED`→`RUNNING`→`SUCCEEDED`/`PARTIALLY_SUCCEEDED`/`FAILED`/`CANCELLED`, idempotency replay & conflict rejection, `tempIdMap` persistence, startup crash recovery, adaptive sync-to-async wait cutoff.
3. `tests/penpot-plugin-shapes.test.js`: Chunked async `applyChangesAsync` with 300+ shapes & 10 boards, progress callbacks, mid-flight cancel + rollback, resume skipping completed `tempId`s, BUG-08 `fillImage` + `image-meta` extraction, rich normalized shape metadata, context pagination/filter/search/revision diff, screenshot bounds validation & PNG/JPEG export & non-blocking base64 encoding, `createShapeFromSvg`.
4. `tests/design-bridge.test.js`: 6-state machine in `ai-bridge.js`, busy-aware lease (no false disconnect during long ops), progress & cancel relay.
5. `tests/mcp-assets.test.js` *(new)*: Raster & Base64 import, SVG sanitization (XSS/script/foreignObject/external href rejection), SHA-256 deduplication, batch import, `list_assets`/`get_asset`/`find_asset`/`replace_asset`/`delete_unused_assets`.
6. `tests/ai-review-design.test.js`: Full `validateLayout()` coverage (text overflow, board overflow, unintentional vs intentional overlap, WCAG low contrast, duplicate layers, zero-size, missing asset, misalignment, spacing/radius inconsistency).
7. `tests/mcp-protocol.test.js`: Structured error envelopes, `correlationId` propagation, multimodal MCP image response format verification, end-to-end tool schemas.
8. Rebuild client bundles (`bun run build:editor`) and run full test suite (`bun test`) to confirm zero regressions.
