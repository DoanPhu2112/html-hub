# HTML Hub MCP — Tools & Testing Reference

Version: `2.1.0` · Endpoint: `POST /mcp` (Streamable HTTP JSON-RPC 2.0 + OAuth 2.1 / PAT)

## 0. File tools (HTML, Markdown & Excalidraw)

Always available when `MCP_ENABLED` is not `false`; they do not need Penpot. The sections below are about the Penpot tools, which are only listed when designs are enabled.

| Tool | What it does |
|---|---|
| `list_files` | Find files by title, file name, tag or category; also lists the categories |
| `read_file` | Read the source, in parts if long (`offset` / `nextOffset`), latest or an older `version` |
| `search_file` | Find text inside one file, with offsets for `read_file` |
| `create_file` | Upload a new HTML or Markdown file |
| `add_google_sheet`, `add_google_doc`, `add_google_slides` | Put a Google Sheet, Doc or Slides file on the hub from its link |
| `edit_file` | Exact text replacements, all or nothing |
| `replace_file` | Replace the whole source |
| `read_drawing` | Excalidraw elements, live edits included, or an older `version` |
| `create_drawing` | New Excalidraw drawing, optionally with its first elements |
| `edit_drawing` | Add, update and delete elements by id |
| `list_file_versions` / `restore_file_version` | History and undo, for all three file types |

- Every change to HTML or Markdown, and every restore, needs `baseVersion`, the version it is based on. If someone saved in between, the call fails with `REVISION_CONFLICT` and nothing is written.
- `edit_drawing` needs no `baseVersion`: it is merged per element into the live drawing, so people who have it open keep their edits. Unsaved live edits are saved as their own version first.
- Drawing changes are all or nothing; layout problems (overlaps, labels that do not fit) come back as `warnings`. Images, free drawing and fonts cannot be changed. Text widths are estimated on the server (`src/drawing-convert.js`).
- An uploaded HTML or Markdown file counts as version 1. Its first change through MCP records the original as v1 and saves v2.
- Any signed-in user can change any file, as on the website; the MCP LOYALTY files below are the exception. Changes are written to the MCP audit log.
- Limits: UTF-8 text up to 10 MB. PPTX, DOCX, PDF and ZIP are listed but cannot be read or changed. There is no delete tool.

### MCP LOYALTY

One category with three fixed files that other systems read. BAs (`"loyaltyEditor": true` in `users.json`) save drafts, then publish. The files are independent: each has its own versions and is published on its own. Everyone else, in MCP and on the links, only gets published versions.

| File | MCP file ID | Fixed link |
|---|---|---|
| Admin design (HTML) | `mcp-loyalty-admin` | `https://<FILES_HOST>/mcp-loyalty-admin` |
| Customer app design (HTML) | `mcp-loyalty-customer` | `https://<FILES_HOST>/mcp-loyalty-customer` |
| Excel | `mcp-loyalty-xlsx` | `https://<FILES_HOST>/mcp-loyalty-xlsx` |

**Excel as a Google Sheet:** a BA can connect a Google Sheet to the Excel file ("Use Google Sheet" on the card). The fixed link does not change: a browser opens the Sheet inside a hub page, and other programs still download an `.xlsx` with the Sheet as it is now (at most 15 seconds old). `read_loyalty_excel` reads the Sheet and returns `googleSheetUrl` instead of a version. There are no drafts, and the edit, publish and restore tools refuse the Excel file until a BA disconnects the Sheet; then the link gives the last published version again. The Sheet must be shared with "Anyone with the link" as Viewer, because the hub reads it without a Google account.

Google Sheets, Docs and Slides in other categories are links only: `list_files` returns their `googleSheetUrl`, `googleDocUrl` or `googleSlidesUrl`, and the file tools do not read or change them. MCP LOYALTY takes Sheets only.

Whenever a file is a Google file, the tools say so and return `howToEdit` to people who may change it: the agent changes it directly with its own Google tools, then says so and gives the hub link. Without such tools it tells the user to add the connector (Settings, Connectors): Google Sheets for a Sheet, Google Drive for a Doc or Slides.

| Tool | Who | What it does |
|---|---|---|
| `read_loyalty_admin_html`, `read_loyalty_customer_html` | everyone | Read the HTML source, or find text in it |
| `read_loyalty_excel` | everyone | Sheets, rows of a sheet or range, or a search over all sheets |
| `edit_loyalty_admin_html`, `edit_loyalty_customer_html` | BA | Text replacements or a full rewrite, saved as a draft |
| `edit_loyalty_excel` | BA | Set cells and save a draft; formatting is kept |
| `publish_loyalty_admin_html`, `publish_loyalty_customer_html` | BA | Publish the draft of that design; fails if a newer draft exists than the version named |
| `publish_loyalty_excel` | BA | Publish the Excel draft, same rule |
| `list_loyalty_versions` | everyone | History of one file (`admin`, `customer` or `excel`); readers get published versions only |
| `restore_loyalty_version` | BA | Bring an old version back unchanged, as a new draft |

The general file tools also work on the two designs, with the same rules.

- BAs can view a draft before publishing: **View draft** on the website, or the `draftUrl` that the edit tools return (`?version=N`; for Excel `?version=N&view=1`, which shows the sheets as plain tables). Nobody else can open a version that was never published.
- A fixed link always serves the latest published version. A page inside a design is linked as `/mcp-loyalty-admin#/<page>`; `/mcp-loyalty-admin/<page>` redirects there.
- `mcp-loyalty-html`, the single HTML file from before, is read-only. Its link works until a BA deletes it.

- The first upload of each file is done on the website. So are structural Excel changes (sheets, inserted rows or columns).
- A save based on an old version fails with `REVISION_CONFLICT` (MCP) or HTTP 409 (website); a change by anyone but a BA fails with `READ_ONLY`.
- Editing cells clears stored formula results, because they may be outdated. Excel recalculates them when it opens the file; `read_loyalty_excel` shows the formula with an empty value until someone saves the file in Excel and uploads it.
- The fixed links are behind Cloudflare Access like every other file. Systems that cannot sign in there use MCP with a token.
- Limit: 10 MB per file.

Connect: hub home → **Connect Claude**, or:

```bash
claude mcp add --transport http --scope user html-hub https://<APP_HOST>/mcp   # then /mcp to sign in
```

## 1. Connection Lifecycle & State Machine

Explicit states tracked per design tab:
`DISCONNECTED` → `CONNECTING` → `CONNECTED` ↔ `BUSY` → `RECONNECTING` / `ERROR`.

- Opening `/ws/mcp-bridge` registers the tab in `CONNECTING` (`pluginConnected: false`).
- Only a verified plugin handshake (`hello` / `handshake` carrying `instanceId`, `fileId`, `pageId`, `pluginVersion`, `capabilities`) transitions the tab to `CONNECTED`.
- During heavy operations (`BUSY`), plugin chunk progress resets both the browser's `BUSY_TIMEOUT_MS` (35s) lease and the server's dispatch timeout so long operations never drop replies.
- **Penpot 2.19 Restriction:** First-time auto-install of `HTML Hub AI` on a brand-new Penpot profile performs one automatic iframe reload so Penpot grants `content:write` permission cleanly.

## 2. Operation Lifecycle & Idempotency

`apply_design_changes` and `export_multiple_boards` run as SQLite-tracked operations (`QUEUED`, `RUNNING`, `SUCCEEDED`, `PARTIALLY_SUCCEEDED`, `FAILED`, `CANCELLED`):
- Pass `idempotencyKey` on mutations so retried identical calls replay stored results (`idempotentReplay: true`) without duplicating layers. Reusing a key with a different payload fails with `INVALID_PAYLOAD` (`idempotency_key_conflict`).
- Default `executionMode: "auto"` waits up to `waitMs` (default `15000` ms) and either returns the completed result synchronously or returns `{ operationId, status: "RUNNING", progress, recommendedAction: "get_operation_status" }` before any HTTP timeout occurs.
- Pass `expectedRevision` to detect concurrent human/agent edits (`REVISION_CONFLICT`) before mutating.
- Pass `createCheckpointBefore: true` to automatically snapshot the design before large mutations.
- Pass `resumeOperationId` to continue a partial operation without recreating already-created `tempId`s.

## 3. Structured Error Envelope

Every failed tool call returns `isError: true` with JSON payload:
```json
{
  "error": {
    "code": "REVISION_CONFLICT",
    "message": "Revision conflict: expected revision 3, but canvas is at revision 4",
    "retryable": false,
    "correlationId": "cor_a1b2c3d4e5f6",
    "recommendedAction": "get_context_diff",
    "details": { "expectedRevision": 3, "actualRevision": 4 }
  }
}
```
Codes: `PLUGIN_DISCONNECTED`, `DESIGN_NOT_OPEN`, `DESIGN_BUSY`, `OPERATION_TIMEOUT`, `INVALID_PAYLOAD`, `INVALID_SHAPE_ID`, `INVALID_PARENT_ID`, `FILE_NOT_FOUND`, `ASSET_NOT_FOUND`, `ASSET_FETCH_FAILED`, `SCREENSHOT_RENDER_FAILED`, `INVALID_EXPORT_BOUNDS`, `REVISION_CONFLICT`, `INTERNAL_ERROR`.

## 4. Complete Tool Catalog (67 Tools)

| Category | Tools |
|---|---|
| **Discovery & Navigation** | `list_designs`, `create_design`, `open_design`, `focus_design`, `switch_design`, `get_active_design`, `close_design`, `list_active_tabs`, `switch_page` |
| **Connection & Health** | `get_connection_status`, `health_check`, `reconnect_design` |
| **Tracked Operations** | `apply_design_changes`, `get_operation_status`, `list_operations`, `cancel_operation` |
| **Design Context & Query** | `get_design_context`, `get_selection`, `get_shape`, `get_shape_tree`, `get_board_context`, `get_design_summary`, `search_shapes`, `get_context_diff` |
| **Screenshots & Visual QC** | `export_design_screenshot`, `export_board`, `export_page`, `export_selection`, `export_multiple_boards`, `get_design_preview`, `get_canvas_bounds`, `validate_layout` |
| **Creation & Layout Ops** | `create_frame`, `create_auto_layout`, `group_shapes`, `ungroup_shapes`, `duplicate_shape`, `reorder_layers`, `align_shapes`, `distribute_shapes`, `resize_to_fit`, `set_prototype_interaction` |
| **Design System & Tokens** | `get_design_tokens`, `create_design_tokens`, `update_design_tokens`, `list_components`, `get_component`, `create_component`, `instantiate_component`, `create_component_variant`, `publish_library` |
| **Asset Lifecycle** | `import_image_from_url` (URL/base64/SVG/batch + SHA-256 dedup), `list_assets`, `get_asset`, `find_asset`, `replace_asset`, `delete_unused_assets` |
| **Version Control & Checkpoints** | `save_design_version`, `list_design_versions`, `get_design_version`, `create_checkpoint`, `restore_design_version` (requires `confirm: true`), `compare_design_versions`, `compare_versions` |
| **Observability & Audit** | `get_mcp_metrics` (and `GET /api/mcp/metrics`) |
| **UI Design Skills** | `list_ui_skills`, `get_ui_skill` (plus MCP `initialize.instructions`, `prompts/list`, `prompts/get`, `resources/list`, `resources/read`, and Hub UI `/#ui-skills`) |

## 5. Verification Commands

```bash
# Build frontend & Penpot plugin bundles
bun run build:editor

# Run all MCP, plugin, bridge, design system, and 17-scenario E2E tests
bun test tests/mcp-*.test.js tests/penpot-plugin-shapes.test.js tests/design-bridge.test.js tests/ai-review-design.test.js tests/hub-ai-autoload.test.js

# Run performance benchmark (10 boards / 310 shapes + 10-board export)
bun scripts/benchmark-mcp.js
```
