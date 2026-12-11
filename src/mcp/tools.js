// MCP tools for HTML Hub Penpot designs (Phase 1 Stability & Correctness + Phase 2 Agent Usability).
// Preserves all 11 v1 tools with backward compatibility while adding connection health, tracked operations,
// idempotency, chunked batching, navigation, rich context/search/diff, screenshot/visual tools,
// deterministic layout validation, and safe asset lifecycle management.
import { Database } from "bun:sqlite";
import { DESIGN_AI_SCHEMA, validateDesignChanges } from "../ai-design.js";
import { reviewDesignProposal, validateLayout } from "../ai-review-design.js";
import { safeFetch } from "../ai-web/net.js";
import { MCP_ERROR_CODES, McpStructuredError, toStructuredError, toolErrorResult } from "./errors.js";
import { createMcpOperationStore, TERMINAL_OPERATION_STATES } from "./operations.js";
import { createDesignSystemStore, TOKEN_CATEGORIES } from "./design-system.js";
import { createMcpAuditLog, createMcpMetrics } from "./observability.js";
import { createMcpSkillsStore } from "./skills.js";
import { decodeAssetBase64, inspectAssetBytes, MAX_RASTER_BYTES } from "./assets.js";

const EXPORT_TIMEOUT_MS = 35_000;
const BATCH_OP_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_MS = 15_000;
const MAX_BATCH_IMPORTS = 20;

const DEFAULT_LIMITS = {
  maxList: 1000,
  newIdPattern: /^[A-Za-z0-9_-]{1,64}$/,
  colorPattern: /^(?:#[0-9a-f]{3}|#[0-9a-f]{6}|#[0-9a-f]{8}|transparent)$/i,
  coordMax: 100_000,
  sizeMax: 100_000,
  textMax: 2000,
  messageMax: 4000,
  sanitizeFollowUp: () => ({ question: "", options: [] }),
};

const ADD_SCHEMA = DESIGN_AI_SCHEMA.properties.add;
const UPDATE_SCHEMA = DESIGN_AI_SCHEMA.properties.update;
const DELETE_SCHEMA = DESIGN_AI_SCHEMA.properties.delete;

const TOOL_DEFINITIONS = [
  // ---- Core Hub & Canvas tools (v1 preserved & upgraded) ----
  {
    name: "list_designs",
    description: "List Penpot design files stored in HTML Hub along with available categories. Call this to discover slideId and categoryId values.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        categoryId: { type: "string", description: "Optional category ID filter" },
        query: { type: "string", description: "Optional case-insensitive title substring filter" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max designs to return (default 30)" },
      },
    },
  },
  {
    name: "create_design",
    description: "Create a new empty Penpot design file in HTML Hub and return its slideId and browser URL. You can then call open_design(slideId) to open it automatically in the user's browser.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "categoryId"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200, description: "Design title" },
        categoryId: { type: "string", minLength: 1, description: "Target HTML Hub category ID (from list_designs)" },
      },
    },
  },
  {
    name: "open_design",
    description: "Automatically open (or reuse and activate) a Penpot design in the user's browser tab, trigger plugin initialization, and wait until the plugin handshake completes.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slideId"],
      properties: {
        slideId: { type: "string", minLength: 1, description: "Target design slideId (from list_designs or create_design)" },
        activate: { type: "boolean", description: "Focus/set as active design target (default true)" },
        autoConnect: { type: "boolean", description: "Automatically initialize/reconnect plugin if needed (default true)" },
        waitForReady: { type: "boolean", description: "Wait up to 25s for the Penpot plugin handshake before returning (default true)" },
      },
    },
  },
  {
    name: "list_active_tabs",
    description: "List the user's open HTML Hub design browser tabs connected to the MCP bridge, their connection state machine status, and hub tab count.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "save_design_version",
    description: "Export the current Penpot file and save it as a new version snapshot in HTML Hub's version history.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["description"],
      properties: {
        slideId: { type: "string", description: "Design slideId (omit to use the user's active open design tab)" },
        description: { type: "string", minLength: 1, maxLength: 300, description: "Short summary of what changed in this version" },
      },
    },
  },
  {
    name: "get_design_context",
    description: "Read normalized page structure of an open Penpot design with rich metadata (fills including image fills, strokes, shadows, typography, layout, bounds, z-index, revision) plus optional pagination and filtering.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Design slideId (omit to use the active open tab)" },
        pageId: { type: "string", description: "Optional target Penpot page ID" },
        boardId: { type: "string", description: "Optional board/container ID to scope returned subtree" },
        types: { type: "array", items: { type: "string" }, description: "Optional shape type filter (e.g. ['board','text','rect'])" },
        depth: { type: "integer", minimum: 0, maximum: 50, description: "Optional maximum tree depth from root or boardId" },
        offset: { type: "integer", minimum: 0, description: "Pagination offset (default 0)" },
        limit: { type: "integer", minimum: 1, maximum: 2000, description: "Max shapes to return (default 500)" },
        maxShapes: { type: "integer", minimum: 1, maximum: 2000, description: "Alias for limit (backward compatibility)" },
        includeRichMetadata: { type: "boolean", description: "Include full fills/strokes/shadows/bounds/component metadata (default true)" },
      },
    },
  },
  {
    name: "get_selection",
    description: "Read the shapes currently selected by the user on the Penpot canvas (including descendants of selected boards/groups).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Design slideId (omit to use the active open tab)" },
        pageId: { type: "string", description: "Optional target Penpot page ID" },
      },
    },
  },
  {
    name: "export_design_screenshot",
    description: "Render a PNG or JPEG screenshot of a board/shape (or selection/top-level board) from the live Penpot canvas and return actual MCP image content for visual inspection.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Design slideId (omit to use the active open tab)" },
        pageId: { type: "string", description: "Optional target Penpot page ID" },
        shapeId: { type: "string", description: "Optional shape or board ID to export (defaults to selection, else first top-level board)" },
        format: { type: "string", enum: ["png", "jpeg"], description: "Image format (default 'png')" },
        scale: { type: "number", minimum: 0.25, maximum: 4, description: "Export scale factor 0.25–4 (default 1)" },
        width: { type: "number", minimum: 1, maximum: 8192, description: "Optional target output width in px" },
        height: { type: "number", minimum: 1, maximum: 8192, description: "Optional target output height in px" },
        maxBytes: { type: "integer", minimum: 1024, maximum: 8388608, description: "Max output size in bytes (default 4 MB)" },
        background: { type: "string", description: "'transparent' or hex color (e.g. '#ffffff')" },
      },
    },
  },
  {
    name: "apply_design_changes",
    description: "Apply tracked, chunked structured edits (add, update, delete) to the open Penpot page inside a single undo block. Supports idempotencyKey (prevents duplicates on retry), automatic batching for hundreds of shapes, adaptive sync-to-async execution (returns RUNNING + operationId before HTTP timeout), rollbackOnError, and resumeOperationId.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Design slideId (omit to use the active open tab)" },
        pageId: { type: "string", description: "Optional target Penpot page ID" },
        add: ADD_SCHEMA,
        update: UPDATE_SCHEMA,
        delete: DELETE_SCHEMA,
        idempotencyKey: { type: "string", minLength: 1, maxLength: 128, description: "Unique key so retried identical requests never duplicate layers" },
        executionMode: { type: "string", enum: ["auto", "sync", "async"], description: "'auto' waits up to waitMs then returns RUNNING if still executing (default); 'async' returns QUEUED immediately; 'sync' waits longer for completion" },
        waitMs: { type: "integer", minimum: 0, maximum: 25000, description: "Max ms to wait synchronously in 'auto' mode before returning RUNNING snapshot (default 15000)" },
        batchSize: { type: "integer", minimum: 1, maximum: 100, description: "Shapes per internal plugin batch before yielding (default 25)" },
        rollbackOnError: { type: "boolean", description: "Remove shapes created by this operation if any action fails (default false)" },
        resumeOperationId: { type: "string", description: "Optional prior partially completed operationId to resume without recreating already-created tempIds" },
        expectedRevision: { type: "integer", minimum: 1, description: "Optional optimistic concurrency check: rejects with REVISION_CONFLICT if the canvas changed since this revision" },
        createCheckpointBefore: { type: "boolean", description: "Automatically save a design checkpoint version before applying mutations (default false)" },
        checkpointDescription: { type: "string", maxLength: 300, description: "Optional description for the automatic pre-mutation checkpoint" },
      },
    },
  },
  {
    name: "import_image_from_url",
    description: "Import a PNG, JPEG, WebP, GIF, or sanitized SVG asset from a public URL, base64 payload, raw SVG text, or batch items[]. Deduplicates automatically by SHA-256 content hash and enforces SSRF protection and size limits.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Design slideId (omit to use the active open tab)" },
        url: { type: "string", description: "Public http(s) URL of a PNG, JPEG, WebP, GIF, or SVG asset" },
        base64: { type: "string", description: "Raw base64 or data: URL payload (alternative to url)" },
        svg: { type: "string", description: "Raw SVG markup string (sanitized before storage)" },
        name: { type: "string", maxLength: 100, description: "Optional friendly asset name" },
        items: {
          type: "array",
          maxItems: MAX_BATCH_IMPORTS,
          description: "Optional batch of assets ({ url?, base64?, svg?, name? }) to import in one call",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              url: { type: "string" },
              base64: { type: "string" },
              svg: { type: "string" },
              name: { type: "string", maxLength: 100 },
            },
          },
        },
      },
    },
  },
  {
    name: "switch_page",
    description: "Switch the active page inside an open Penpot design tab to another pageId (from get_design_context).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["pageId"],
      properties: {
        slideId: { type: "string", description: "Design slideId (omit to use the active open tab)" },
        pageId: { type: "string", minLength: 1, description: "Target Penpot page ID" },
      },
    },
  },

  // ---- Phase 1: Connection Management & Health ----
  {
    name: "get_connection_status",
    description: "Inspect explicit connection state machine (DISCONNECTED, CONNECTING, CONNECTED, BUSY, RECONNECTING, ERROR), handshake info, last heartbeat, connection age, and active operation for a design or all open tabs.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Optional design slideId to inspect" },
      },
    },
  },
  {
    name: "health_check",
    description: "Run an active end-to-end ping/pong health check across MCP Server -> WebSocket -> Browser -> Penpot Plugin and report round-trip latency and responsiveness.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Optional design slideId (omit for active open tab)" },
        timeoutMs: { type: "integer", minimum: 500, maximum: 20000, description: "Ping timeout in ms (default 8000)" },
      },
    },
  },
  {
    name: "reconnect_design",
    description: "Remotely trigger Penpot plugin re-initialization on an open design tab and wait for a verified plugin handshake.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Optional design slideId to reconnect" },
        waitForReadyMs: { type: "integer", minimum: 0, maximum: 25000, description: "Max ms to wait for plugin handshake (default 15000)" },
      },
    },
  },

  // ---- Phase 1: Tracked Operations ----
  {
    name: "get_operation_status",
    description: "Check the status, progress percentage, persisted tempId-to-shapeId mappings, and final result or error of a tracked MCP operation.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["operationId"],
      properties: {
        operationId: { type: "string", minLength: 1, description: "Operation ID returned by apply_design_changes or export_multiple_boards" },
        includeImages: { type: "boolean", description: "For completed export_multiple_boards operations, include MCP image content blocks (default true)" },
      },
    },
  },
  {
    name: "list_operations",
    description: "List recent tracked MCP operations for your account, optionally filtered by slideId or status.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Optional design slideId filter" },
        status: { type: "string", enum: ["QUEUED", "RUNNING", "SUCCEEDED", "PARTIALLY_SUCCEEDED", "FAILED", "CANCELLED"] },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max operations to return (default 20)" },
      },
    },
  },
  {
    name: "cancel_operation",
    description: "Cancel a queued or running MCP operation and optionally roll back shapes created so far.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["operationId"],
      properties: {
        operationId: { type: "string", minLength: 1, description: "Operation ID to cancel" },
        rollback: { type: "boolean", description: "Roll back created shapes when cancelling (default true)" },
      },
    },
  },

  // ---- Phase 2: Navigation ----
  {
    name: "focus_design",
    description: "Set an already-open design tab as the active default target and send a focus hint to its browser tab.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slideId"],
      properties: {
        slideId: { type: "string", minLength: 1, description: "Open design slideId to focus" },
      },
    },
  },
  {
    name: "switch_design",
    description: "Switch the active design to target slideId, reusing an open tab or opening it automatically if not yet open.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slideId"],
      properties: {
        slideId: { type: "string", minLength: 1, description: "Target design slideId" },
        autoConnect: { type: "boolean", description: "Auto-initialize plugin if needed (default true)" },
        waitForReady: { type: "boolean", description: "Wait for plugin handshake (default true)" },
      },
    },
  },
  {
    name: "get_active_design",
    description: "Get the currently active design tab, its connection state, and counts of open design/hub tabs.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "close_design",
    description: "Request closing a connected design browser tab (subject to browser window.close() security rules).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slideId"],
      properties: {
        slideId: { type: "string", minLength: 1, description: "Open design slideId to close" },
      },
    },
  },

  // ---- Phase 2: Visual & Validation Tools ----
  {
    name: "export_board",
    description: "Export a specific board by boardId as a PNG or JPEG MCP image.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["boardId"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        boardId: { type: "string", minLength: 1, description: "Target board ID" },
        format: { type: "string", enum: ["png", "jpeg"] },
        scale: { type: "number", minimum: 0.25, maximum: 4 },
        width: { type: "number", minimum: 1, maximum: 8192 },
        height: { type: "number", minimum: 1, maximum: 8192 },
        background: { type: "string" },
      },
    },
  },
  {
    name: "export_page",
    description: "Export the primary board or a specific page region as a PNG or JPEG MCP image.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        region: {
          type: "object",
          additionalProperties: false,
          required: ["x", "y", "width", "height"],
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number", minimum: 1 },
            height: { type: "number", minimum: 1 },
          },
        },
        format: { type: "string", enum: ["png", "jpeg"] },
        scale: { type: "number", minimum: 0.25, maximum: 4 },
        background: { type: "string" },
      },
    },
  },
  {
    name: "export_selection",
    description: "Export the currently selected shape/board on the live canvas as a PNG or JPEG MCP image.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        format: { type: "string", enum: ["png", "jpeg"] },
        scale: { type: "number", minimum: 0.25, maximum: 4 },
        background: { type: "string" },
      },
    },
  },
  {
    name: "export_multiple_boards",
    description: "Export multiple boards (or all top-level boards on the page) sequentially as a tracked operation with progress reporting so exporting 10+ screens never disconnects or times out.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        boardIds: { type: "array", items: { type: "string" }, description: "Specific board IDs to export (omit to export all top-level boards)" },
        format: { type: "string", enum: ["png", "jpeg"] },
        scale: { type: "number", minimum: 0.25, maximum: 4 },
        background: { type: "string" },
        idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
        executionMode: { type: "string", enum: ["auto", "sync", "async"] },
        waitMs: { type: "integer", minimum: 0, maximum: 25000 },
      },
    },
  },
  {
    name: "get_design_preview",
    description: "Export a fast lower-resolution preview image (default scale 0.5) of the active design's primary board.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        shapeId: { type: "string" },
        scale: { type: "number", minimum: 0.25, maximum: 2, description: "Preview scale (default 0.5)" },
      },
    },
  },
  {
    name: "get_canvas_bounds",
    description: "Compute overall bounding box, empty-canvas status, and top-level board positions/sizes for a page.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
      },
    },
  },
  {
    name: "validate_layout",
    description: "Run deterministic UI quality validation on the live canvas (or a specific board) to detect text overflow, board overflow, unintentional overlaps (ignoring intentional layering), low WCAG contrast, duplicate layers, zero-size elements, missing assets, and alignment/spacing/radius inconsistencies.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        boardId: { type: "string", description: "Optional board ID to validate" },
        maxIssues: { type: "integer", minimum: 1, maximum: 500, description: "Max issues to return (default 100)" },
        severities: { type: "array", items: { type: "string", enum: ["error", "warning", "info"] } },
      },
    },
  },
  {
    name: "compare_design_versions",
    description: "Compare two saved versions of a design in HTML Hub version history (or compare the live design revision against a saved version).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        fromVersion: { type: "integer", minimum: 1, description: "Base version number (defaults to previous version)" },
        toVersion: { type: "integer", minimum: 1, description: "Target version number (defaults to latest version)" },
      },
    },
  },

  // ---- Phase 2: Optimized Context Tools ----
  {
    name: "get_shape",
    description: "Retrieve full normalized metadata (geometry, fills/image fills, strokes, shadows, typography, layout, constraints, component info) for a single shapeId.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shapeId"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        shapeId: { type: "string", minLength: 1 },
        includeChildren: { type: "boolean", description: "Also return direct child shapes (default false)" },
      },
    },
  },
  {
    name: "get_shape_tree",
    description: "Return a lightweight hierarchical layer tree (id, type, name, bounds, visible, locked, children) without bulky style payloads.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        rootId: { type: "string", description: "Optional root shape/board ID" },
        maxDepth: { type: "integer", minimum: 0, maximum: 50, description: "Max tree depth (default 10)" },
      },
    },
  },
  {
    name: "get_board_context",
    description: "Read rich normalized shapes for a single board and its descendants without fetching the entire page.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["boardId"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        boardId: { type: "string", minLength: 1 },
        depth: { type: "integer", minimum: 0, maximum: 50 },
        limit: { type: "integer", minimum: 1, maximum: 2000 },
      },
    },
  },
  {
    name: "get_design_summary",
    description: "Return a compact high-level summary of the design: pages, top-level boards with bounds & child counts, shape counts by type, image count, and active revision.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
      },
    },
  },
  {
    name: "search_shapes",
    description: "Search shapes on a page by name or text content substring, shape type, board scope, or image fill presence.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        query: { type: "string", description: "Case-insensitive substring matched against shape name or text content" },
        types: { type: "array", items: { type: "string" } },
        boardId: { type: "string" },
        hasImage: { type: "boolean", description: "When true, only return shapes with image fills" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max matches (default 50)" },
      },
    },
  },
  {
    name: "get_context_diff",
    description: "Return only shapes added, updated, or deleted since a previously observed page revision number.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sinceRevision"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        sinceRevision: { type: "integer", minimum: 1, description: "Revision number from an earlier get_design_context or apply_design_changes" },
      },
    },
  },

  // ---- Phase 2: Asset Lifecycle Tools ----
  {
    name: "list_assets",
    description: "List stored image/SVG assets attached to a design so agents can reuse them instead of re-importing.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        mime: { type: "string", description: "Optional MIME filter (e.g. 'image/png', 'image/svg+xml')" },
        query: { type: "string", description: "Optional case-insensitive name/URL substring filter" },
      },
    },
  },
  {
    name: "get_asset",
    description: "Retrieve metadata (and optionally base64 bytes) for a stored design asset by imageId.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["imageId"],
      properties: {
        slideId: { type: "string" },
        imageId: { type: "string", minLength: 1 },
        includeBase64: { type: "boolean", description: "Include base64 payload (default false)" },
      },
    },
  },
  {
    name: "find_asset",
    description: "Find existing design assets by name, sourceUrl, or SHA-256 content hash to avoid duplicate imports.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        query: { type: "string" },
        sourceUrl: { type: "string" },
        sha256: { type: "string" },
      },
    },
  },
  {
    name: "replace_asset",
    description: "Replace the bytes/metadata of an existing design asset (from url, base64, or svg) while keeping its imageId.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["imageId"],
      properties: {
        slideId: { type: "string" },
        imageId: { type: "string", minLength: 1 },
        url: { type: "string" },
        base64: { type: "string" },
        svg: { type: "string" },
        name: { type: "string", maxLength: 100 },
      },
    },
  },
  {
    name: "delete_unused_assets",
    description: "Find stored design assets not referenced on the live canvas and delete them (supports dryRun).",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        dryRun: { type: "boolean", description: "List unused asset IDs without deleting (default false)" },
      },
    },
  },

  // ---- Phase 3: High-Level Design Creation & Layout Operations ----
  {
    name: "create_frame",
    description: "Create a native Penpot frame/board with optional flex or grid layout, fills/gradients, shadows, blur, individual corner radii, and clipping.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["width", "height"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        parentId: { type: "string" },
        name: { type: "string", maxLength: 100 },
        x: { type: "number" },
        y: { type: "number" },
        width: { type: "number", minimum: 1, maximum: 100000 },
        height: { type: "number", minimum: 1, maximum: 100000 },
        fill: { type: "string" },
        fills: { type: "array", items: { type: "object" } },
        stroke: { type: "string" },
        strokeWidth: { type: "number" },
        radius: { type: "number" },
        cornerRadii: { type: "object" },
        shadows: { type: "array", items: { type: "object" } },
        blur: { type: "object" },
        opacity: { type: "number", minimum: 0, maximum: 1 },
        clipContent: { type: "boolean" },
        layout: { type: "object" },
        grid: { type: "object" },
      },
    },
  },
  {
    name: "create_auto_layout",
    description: "Configure flex or grid auto-layout on an existing boardId, or wrap shapeIds in a new native auto-layout board.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        boardId: { type: "string", description: "Existing board ID to configure" },
        shapeIds: { type: "array", items: { type: "string" }, description: "Shapes to wrap inside a new auto-layout board" },
        name: { type: "string", maxLength: 100 },
        fill: { type: "string" },
        layout: { type: "object", description: "Flex layout config ({ direction, gap, rowGap, columnGap, padding, alignItems, justifyContent, wrap })" },
        grid: { type: "object", description: "Grid layout config ({ rows, columns, rowGap, columnGap })" },
      },
    },
  },
  {
    name: "group_shapes",
    description: "Group multiple shapes into a native Penpot group (optionally as a mask group with masked: true).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shapeIds"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        shapeIds: { type: "array", minItems: 1, items: { type: "string" } },
        name: { type: "string", maxLength: 100 },
        masked: { type: "boolean", description: "Create as a mask group (default false)" },
      },
    },
  },
  {
    name: "ungroup_shapes",
    description: "Ungroup a Penpot group shape, releasing its children back to its parent.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["groupId"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        groupId: { type: "string", minLength: 1 },
      },
    },
  },
  {
    name: "duplicate_shape",
    description: "Duplicate a shape or board natively on the canvas with optional offset, new name, and target parentId.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shapeId"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        shapeId: { type: "string", minLength: 1 },
        offsetX: { type: "number", description: "Horizontal offset in px (default 20)" },
        offsetY: { type: "number", description: "Vertical offset in px (default 20)" },
        name: { type: "string", maxLength: 100 },
        parentId: { type: "string" },
      },
    },
  },
  {
    name: "reorder_layers",
    description: "Change a shape's z-order within its parent: front, back, forward, backward, or an explicit index.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shapeId"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        shapeId: { type: "string", minLength: 1 },
        position: { type: "string", enum: ["front", "back", "forward", "backward"] },
        index: { type: "integer", minimum: 0 },
      },
    },
  },
  {
    name: "align_shapes",
    description: "Align shapes along left, center, right, top, middle, or bottom (relative to each other or to their parent board).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shapeIds", "alignment"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        shapeIds: { type: "array", minItems: 1, items: { type: "string" } },
        alignment: { type: "string", enum: ["left", "center", "right", "top", "middle", "bottom"] },
        relativeToParent: { type: "boolean", description: "Align relative to parent board bounds instead of selection bounds" },
      },
    },
  },
  {
    name: "distribute_shapes",
    description: "Distribute shapes evenly horizontally or vertically (or with an explicit fixed gap).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shapeIds", "axis"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        shapeIds: { type: "array", minItems: 2, items: { type: "string" } },
        axis: { type: "string", enum: ["horizontal", "vertical"] },
        gap: { type: "number", description: "Optional explicit pixel gap between shapes" },
      },
    },
  },
  {
    name: "resize_to_fit",
    description: "Resize a board/container tightly around its children with optional uniform padding.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["boardId"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        boardId: { type: "string", minLength: 1 },
        padding: { type: "number", minimum: 0, maximum: 500 },
      },
    },
  },
  {
    name: "set_prototype_interaction",
    description: "Attach a prototype interaction (click/hover navigate-to, open-overlay, close-overlay, previous-screen, open-url) to a shape.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shapeId", "action"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        shapeId: { type: "string", minLength: 1 },
        trigger: { type: "string", enum: ["click", "mouse-enter", "mouse-leave", "after-delay"], description: "Trigger event (default 'click')" },
        action: { type: "string", enum: ["navigate-to", "open-overlay", "toggle-overlay", "close-overlay", "previous-screen", "open-url"] },
        destinationBoardId: { type: "string" },
        url: { type: "string" },
        animation: { type: "object" },
        preserveScroll: { type: "boolean" },
      },
    },
  },

  // ---- Phase 3: Design System & Components ----
  {
    name: "get_design_tokens",
    description: "Read design tokens (color, typography, spacing, borderRadius, shadow) across themes, combined with native Penpot local library colors & typographies when open.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        theme: { type: "string", description: "Optional theme filter (e.g. 'default', 'dark')" },
        category: { type: "string", enum: TOKEN_CATEGORIES },
      },
    },
  },
  {
    name: "create_design_tokens",
    description: "Create design tokens (color, typography, spacing, borderRadius, shadow) for a theme and sync color/typography tokens into Penpot's native local library when connected.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["tokens"],
      properties: {
        slideId: { type: "string" },
        theme: { type: "string", description: "Default theme name (default 'default')" },
        syncToPenpot: { type: "boolean", description: "Sync color/typography tokens to Penpot local library (default true)" },
        tokens: {
          type: "array",
          minItems: 1,
          maxItems: 200,
          items: {
            type: "object",
            required: ["category", "name", "value"],
            properties: {
              category: { type: "string", enum: TOKEN_CATEGORIES },
              name: { type: "string", minLength: 1, maxLength: 120 },
              value: {},
              theme: { type: "string" },
              description: { type: "string" },
            },
          },
        },
      },
    },
  },
  {
    name: "update_design_tokens",
    description: "Update existing design token values/themes and propagate color/typography updates to Penpot's native local library when connected.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["tokens"],
      properties: {
        slideId: { type: "string" },
        theme: { type: "string" },
        syncToPenpot: { type: "boolean" },
        tokens: {
          type: "array",
          minItems: 1,
          maxItems: 200,
          items: {
            type: "object",
            required: ["category", "name", "value"],
            properties: {
              category: { type: "string", enum: TOKEN_CATEGORIES },
              name: { type: "string", minLength: 1, maxLength: 120 },
              value: {},
              theme: { type: "string" },
              description: { type: "string" },
            },
          },
        },
      },
    },
  },
  {
    name: "list_components",
    description: "List native Penpot components from local and connected libraries along with instance counts on the active page.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        query: { type: "string", description: "Optional case-insensitive component name/path filter" },
      },
    },
  },
  {
    name: "get_component",
    description: "Inspect a native Penpot component's main shape, variants, and instances on the active page.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["componentId"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        componentId: { type: "string", minLength: 1 },
      },
    },
  },
  {
    name: "create_component",
    description: "Create a reusable native Penpot component from one or more shapes so future edits propagate automatically to all instances.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shapeIds"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        shapeIds: { type: "array", minItems: 1, items: { type: "string" } },
        name: { type: "string", maxLength: 100 },
        path: { type: "string", maxLength: 120, description: "Optional component group path (e.g. 'Buttons/Primary')" },
      },
    },
  },
  {
    name: "instantiate_component",
    description: "Place a live native instance of a Penpot component onto a board or page, with optional position, sizing, and child text/style overrides.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["componentId"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        componentId: { type: "string", minLength: 1 },
        parentId: { type: "string" },
        x: { type: "number" },
        y: { type: "number" },
        width: { type: "number", minimum: 1 },
        height: { type: "number", minimum: 1 },
        name: { type: "string", maxLength: 100 },
        overrides: { type: "object", description: "Map of child layer name -> replacement text string or style object" },
      },
    },
  },
  {
    name: "create_component_variant",
    description: "Create a named component variant under a base component group path (e.g. Button / State=Disabled).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["shapeIds", "variantName"],
      properties: {
        slideId: { type: "string" },
        pageId: { type: "string" },
        componentId: { type: "string", description: "Base component ID to inherit group path from" },
        componentName: { type: "string", description: "Explicit component group name (alternative to componentId)" },
        variantName: { type: "string", minLength: 1, maxLength: 100, description: "Variant label (e.g. 'State=Hover, Size=Large')" },
        shapeIds: { type: "array", minItems: 1, items: { type: "string" } },
      },
    },
  },
  {
    name: "publish_library",
    description: "Publish a versioned shared design library snapshot containing the design's tokens and native components.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        name: { type: "string", maxLength: 120 },
        description: { type: "string", maxLength: 400 },
      },
    },
  },

  // ---- Phase 3: Version Control & Checkpoints ----
  {
    name: "list_design_versions",
    description: "List all saved versions and checkpoints of a design in HTML Hub, including descriptions, timestamps, operationIds, and Penpot revision numbers.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: "get_design_version",
    description: "Get full metadata for a specific saved design version number.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["version"],
      properties: {
        slideId: { type: "string" },
        version: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    name: "create_checkpoint",
    description: "Save a named checkpoint snapshot before or after major AI design operations so the design can be safely restored.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["description"],
      properties: {
        slideId: { type: "string" },
        description: { type: "string", minLength: 1, maxLength: 300 },
        operationId: { type: "string", description: "Optional associated MCP operationId" },
      },
    },
  },
  {
    name: "restore_design_version",
    description: "Restore a design to an earlier saved version or checkpoint (automatically preserves unsaved edits first). Requires explicit confirm: true authorization.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["version", "confirm"],
      properties: {
        slideId: { type: "string" },
        version: { type: "integer", minimum: 1 },
        confirm: { type: "boolean", description: "Must be true to authorize restoring an earlier version" },
        description: { type: "string", maxLength: 300 },
      },
    },
  },
  {
    name: "compare_versions",
    description: "Compare two saved versions of a design (size, hash, Penpot revision delta, descriptions, and checkpoint metadata).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string" },
        fromVersion: { type: "integer", minimum: 1 },
        toVersion: { type: "integer", minimum: 1 },
      },
    },
  },

  // ---- Phase 4: Observability & Audit ----
  {
    name: "get_mcp_metrics",
    description: "Inspect live MCP observability metrics (request latency, operation duration, queue size, connection uptime, timeout rate, reconnect count, batch & screenshot success rates) and recent audit log entries.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        includeAuditLogs: { type: "boolean", description: "Include recent security audit entries for your account (default true)" },
        auditLimit: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
  },

  // ---- UI Design Skills (Built-in + Team Custom Brand Skills) ----
  {
    name: "list_ui_skills",
    description: "List available Penpot UI design skills and team brand guidelines (built-in playbooks + custom brand skills). Call this before designing a new screen or domain flow to pick the right guidelines.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        category: { type: "string", enum: ["brand", "domain", "layout", "system", "review"], description: "Optional filter by skill category" },
        query: { type: "string", description: "Optional search term matching slug, name, description, or tags" },
        includeDisabled: { type: "boolean", description: "Include disabled skills (default false)" },
      },
    },
  },
  {
    name: "get_ui_skill",
    description: "Read the full Markdown instructions of one or more UI design skills (e.g. `penpot-ui-foundations`, `mobile-app-ui`, `web-dashboard-admin`, `fintech-banking-ui`, or custom team brand skills) before calling `apply_design_changes`.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slug: { type: "string", description: "Single skill slug to read (e.g. 'mobile-app-ui')" },
        slugs: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 5,
          description: "Multiple skill slugs to read together (up to 5)",
        },
      },
    },
  },
];

function okJson(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function formatImageResponse(res, extraMeta = {}) {
  const { base64, mimeType = "image/png", ...meta } = res.data || {};
  if (!base64 || typeof base64 !== "string") {
    throw new McpStructuredError(
      MCP_ERROR_CODES.SCREENSHOT_RENDER_FAILED,
      "Screenshot export returned no usable image data",
      { retryable: true, recommendedAction: "get_canvas_bounds" },
    );
  }
  return {
    content: [
      { type: "image", data: base64, mimeType },
      { type: "text", text: JSON.stringify({ slideId: res.slideId, title: res.title, ...meta, ...extraMeta }) },
    ],
  };
}

function formatBatchExportOperationResponse(op, { includeImages = true } = {}) {
  const result = op.result || {};
  const exportsList = Array.isArray(result.exports) ? result.exports : [];
  const metaSummary = {
    operationId: op.operationId,
    status: op.status,
    slideId: op.slideId,
    completedActions: op.completedActions,
    totalActions: op.totalActions,
    progress: op.progress,
    exportedCount: exportsList.length,
    failed: result.failed || [],
    boards: exportsList.map(({ base64: _b, ...rest }) => rest),
  };
  if (!includeImages || !exportsList.length) return okJson(metaSummary);
  const content = [];
  for (const item of exportsList) {
    if (item.base64) {
      content.push({ type: "image", data: item.base64, mimeType: item.mimeType || "image/png" });
    }
  }
  content.push({ type: "text", text: JSON.stringify(metaSummary) });
  return { content };
}

/**
 * @param {{
 *   bridge: ReturnType<import("./bridge.js").createMcpBridge>,
 *   operations?: ReturnType<import("./operations.js").createMcpOperationStore>,
 *   publicOrigin: string | (() => string),
 *   listCategories: () => Array<{ id: string, name: string }>,
 *   listDesignSlides: (options: { categoryId?: string, query?: string, limit: number }) => Array<any>,
 *   getDesignSlide?: (slideId: string) => { id: string, title: string, currentVersion?: number, penpotRevn?: number } | null,
 *   listDesignVersions?: (slideId: string) => Array<any>,
 *   createDesign: (options: { title: string, categoryId: string, user: any }) => Promise<any>,
 *   saveDesignVersion: (options: { slideId: string, description: string, user: any }) => Promise<any>,
 *   hasOpenPreview: (slideId: string) => boolean,
 *   listSlideImages: (slideId: string) => Array<{ id: string, name: string, mime: string, width: number, height: number, sha256?: string, sourceUrl?: string, createdAt?: string }>,
 *   readSlideImageBase64: (slideId: string, imageId: string) => { name: string, mime: string, data: string, svg?: string, sourceUrl?: string, width?: number, height?: number } | null,
 *   storeSlideImage: (slideId: string, userId: string, bytes: Uint8Array, info: any, name: string, meta?: { sha256?: string, sourceUrl?: string }) => { id: string, name: string, width: number, height: number, deduplicated?: boolean, sha256?: string, sourceUrl?: string } | null,
 *   replaceSlideImage?: (slideId: string, imageId: string, bytes: Uint8Array, info: any, name?: string, meta?: { sha256?: string, sourceUrl?: string }) => any,
 *   deleteSlideImage?: (slideId: string, imageId: string) => boolean,
 *   fetchImpl?: typeof safeFetch,
 *   validationLimits?: typeof DEFAULT_LIMITS,
 * }} deps
 */
export function createMcpTools(deps) {
  const {
    bridge,
    publicOrigin,
    listCategories,
    listDesignSlides,
    getDesignSlide,
    listDesignVersions,
    createDesign,
    saveDesignVersion,
    restoreDesignVersion,
    hasOpenPreview,
    listSlideImages,
    readSlideImageBase64,
    storeSlideImage,
    replaceSlideImage,
    deleteSlideImage,
    fetchImpl = safeFetch,
    validationLimits = DEFAULT_LIMITS,
  } = deps;

  const fallbackDb = (!deps.operations || !deps.designSystem || !deps.auditLog || !deps.skills) ? new Database(":memory:") : null;
  const operations = deps.operations || createMcpOperationStore({ db: fallbackDb });
  const designSystem = deps.designSystem || createDesignSystemStore({ db: fallbackDb });
  const metrics = deps.metrics || createMcpMetrics();
  const auditLog = deps.auditLog || createMcpAuditLog({ db: fallbackDb });
  const skills = deps.skills || createMcpSkillsStore({ db: fallbackDb });

  const origin = () => String(typeof publicOrigin === "function" ? publicOrigin() : publicOrigin).replace(/\/+$/, "");
  const designUrl = (slideId) => (origin() ? `${origin()}/design/${encodeURIComponent(slideId)}` : `/design/${encodeURIComponent(slideId)}`);
  const cleanStr = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

  const findSlide = (slideId) => (getDesignSlide
    ? getDesignSlide(slideId)
    : listDesignSlides({ limit: 100 }).find((s) => s.id === slideId) || null);

  function resolveSlideIdOrDefault(userId, rawSlideId) {
    const explicit = cleanStr(rawSlideId);
    if (explicit) return explicit;
    return bridge.resolveDefaultSlideId(userId).slideId;
  }

  async function ingestSingleAsset(slideId, userId, spec) {
    let rawBytes;
    let mimeHint = "";
    let sourceUrl = null;
    let fallbackName = "asset";

    if (typeof spec.svg === "string" && spec.svg.trim()) {
      rawBytes = new TextEncoder().encode(spec.svg);
      mimeHint = "image/svg+xml";
      fallbackName = "vector.svg";
    } else if (typeof spec.base64 === "string" && spec.base64.trim()) {
      const decoded = decodeAssetBase64(spec.base64);
      if (decoded.error) {
        throw new McpStructuredError(MCP_ERROR_CODES.INVALID_PAYLOAD, decoded.error, { retryable: false });
      }
      rawBytes = decoded.bytes;
      mimeHint = decoded.mimeHint;
      fallbackName = mimeHint.includes("svg") ? "inline.svg" : "inline-image";
    } else if (typeof spec.url === "string" && spec.url.trim()) {
      sourceUrl = spec.url.trim();
      let fetched;
      try {
        fetched = await fetchImpl(sourceUrl, { maxBytes: MAX_RASTER_BYTES, timeoutMs: 10_000, maxRedirects: 3 });
      } catch (error) {
        throw new McpStructuredError(
          MCP_ERROR_CODES.ASSET_FETCH_FAILED,
          error?.message || "Failed to fetch external asset",
          { retryable: true, details: { url: sourceUrl } },
        );
      }
      if (fetched.status < 200 || fetched.status >= 300) {
        throw new McpStructuredError(
          MCP_ERROR_CODES.ASSET_FETCH_FAILED,
          `Could not fetch asset: HTTP ${fetched.status}`,
          { retryable: fetched.status >= 500, details: { url: sourceUrl, status: fetched.status } },
        );
      }
      rawBytes = fetched.bytes;
      mimeHint = String(fetched.contentType || "").toLowerCase();
      try {
        const seg = new URL(fetched.url || sourceUrl).pathname.split("/").pop();
        if (seg) fallbackName = decodeURIComponent(seg).slice(0, 80);
      } catch {}
    } else {
      throw new McpStructuredError(
        MCP_ERROR_CODES.INVALID_PAYLOAD,
        "One of url, base64, or svg is required",
        { retryable: false },
      );
    }

    const inspected = inspectAssetBytes(rawBytes, { mimeHint, allowSvg: true });
    if (inspected.error) {
      throw new McpStructuredError(MCP_ERROR_CODES.INVALID_PAYLOAD, inspected.error, { retryable: false });
    }

    const name = (typeof spec.name === "string" && spec.name.trim() ? spec.name.trim() : fallbackName).slice(0, 100);
    return { ...inspected, name, sourceUrl };
  }

  return {
    listDefinitions() {
      return TOOL_DEFINITIONS;
    },

    async call(name, args, user, meta = {}) {
      const input = args && typeof args === "object" ? args : {};
      const correlationId = meta.correlationId || undefined;
      const fail = (err, fallbackCode = MCP_ERROR_CODES.INTERNAL_ERROR, extra = {}) =>
        toolErrorResult(err, { fallbackCode, correlationId, ...extra });

      try {
        switch (name) {
          case "list_designs": {
            const limit = Math.min(100, Math.max(1, Number.isInteger(input.limit) ? input.limit : 30));
            const categoryId = cleanStr(input.categoryId) || undefined;
            const query = cleanStr(input.query) || undefined;
            const categories = listCategories().map((c) => ({ id: c.id, name: c.name }));
            const designs = listDesignSlides({ categoryId, query, limit }).map((s) => ({
              slideId: s.id,
              title: s.title,
              categoryId: s.categoryId,
              categoryName: s.categoryName,
              currentVersion: s.currentVersion,
              updatedAt: s.updatedAt,
              url: designUrl(s.id),
            }));
            return okJson({ categories, designs });
          }

          case "create_design": {
            const title = cleanStr(input.title);
            const categoryId = cleanStr(input.categoryId);
            if (!title) return fail("title is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            if (!categoryId) return fail("categoryId is required (call list_designs to see available categories)", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const created = await createDesign({ title, categoryId, user });
            if (created?.error) return fail(created.error, MCP_ERROR_CODES.INVALID_PAYLOAD);
            return okJson({
              slideId: created.id,
              title: created.title,
              categoryId: created.categoryId,
              url: designUrl(created.id),
              note: "Call open_design with this slideId to open it automatically in the user's browser, or ask the user to open the URL.",
            });
          }

          case "open_design":
          case "switch_design": {
            const slideId = cleanStr(input.slideId);
            if (!slideId) return fail("slideId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const design = findSlide(slideId);
            if (!design) {
              return fail(
                `Design "${slideId}" was not found (or has been deleted). Call list_designs to see valid slideIds.`,
                MCP_ERROR_CODES.DESIGN_NOT_OPEN,
                { recommendedAction: "list_designs" },
              );
            }
            const waitForReadyMs = input.waitForReady === false ? 0 : 25_000;
            const opened = await bridge.openDesign(user.id, {
              slideId: design.id,
              title: design.title,
              activate: input.activate !== false,
              autoConnect: input.autoConnect !== false,
              waitForReadyMs,
              canNavigateTab: (activeSlideId) => !hasOpenPreview(activeSlideId),
            });
            return okJson(opened);
          }

          case "focus_design": {
            const slideId = cleanStr(input.slideId);
            if (!slideId) return fail("slideId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            return okJson(bridge.focusDesign(user.id, { slideId }));
          }

          case "get_active_design": {
            return okJson(bridge.getActiveDesign(user.id));
          }

          case "close_design": {
            const slideId = cleanStr(input.slideId);
            if (!slideId) return fail("slideId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const closedRes = await bridge.closeDesign(user.id, { slideId });
            auditLog.record({ userId: user.id, tool: name, slideId, correlationId, outcome: closedRes.closed ? "ok" : "blocked_by_browser" });
            return okJson(closedRes);
          }

          case "list_active_tabs": {
            const tabs = bridge.listTabs(user.id);
            const hubTabs = typeof bridge.listHubTabCount === "function" ? bridge.listHubTabCount(user.id) : 0;
            return okJson({ tabs, hubTabs });
          }

          case "get_connection_status": {
            const slideId = cleanStr(input.slideId);
            return okJson(bridge.getConnectionStatus(user.id, slideId));
          }

          case "health_check": {
            const slideId = cleanStr(input.slideId);
            const timeoutMs = Number.isInteger(input.timeoutMs) ? input.timeoutMs : 8_000;
            return okJson(await bridge.healthCheck(user.id, { slideId, timeoutMs, correlationId }));
          }

          case "reconnect_design": {
            const slideId = cleanStr(input.slideId);
            const waitForReadyMs = Number.isInteger(input.waitForReadyMs) ? input.waitForReadyMs : 15_000;
            metrics.recordReconnect();
            return okJson(await bridge.reconnectDesign(user.id, { slideId, waitForReadyMs }));
          }

          case "save_design_version": {
            const description = cleanStr(input.description);
            if (!description) return fail("description is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            if (hasOpenPreview(slideId)) {
              return fail(
                "Cannot save version while an AI Chat preview is open on this design. Ask the user to Apply or Discard the preview first.",
                MCP_ERROR_CODES.DESIGN_BUSY,
              );
            }
            const saved = await saveDesignVersion({ slideId, description: description.slice(0, 300), user });
            if (saved?.error) return fail(saved.error, MCP_ERROR_CODES.INVALID_PAYLOAD);
            return okJson({ slideId, version: saved.version, url: designUrl(slideId) });
          }

          case "compare_design_versions":
          case "compare_versions": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const design = findSlide(slideId);
            if (!design) return fail(`Design "${slideId}" was not found`, MCP_ERROR_CODES.DESIGN_NOT_OPEN);
            const versions = typeof listDesignVersions === "function" ? listDesignVersions(slideId) : [];
            if (!versions.length) {
              return okJson({ slideId, title: design.title, versionsCount: 0, note: "No saved versions found for this design." });
            }
            const sorted = [...versions].sort((a, b) => a.version - b.version);
            const toVer = Number.isInteger(input.toVersion)
              ? sorted.find((v) => v.version === input.toVersion)
              : sorted[sorted.length - 1];
            const fromVer = Number.isInteger(input.fromVersion)
              ? sorted.find((v) => v.version === input.fromVersion)
              : sorted[Math.max(0, sorted.indexOf(toVer) - 1)];
            if (!fromVer || !toVer) {
              return fail("Requested version number was not found", MCP_ERROR_CODES.INVALID_PAYLOAD, {
                details: { availableVersions: sorted.map((v) => v.version) },
              });
            }
            return okJson({
              slideId,
              title: design.title,
              from: {
                version: fromVer.version,
                description: fromVer.description,
                createdAt: fromVer.createdAt,
                fileSize: fromVer.fileSize,
                sha256: fromVer.sha256,
                penpotRevn: fromVer.penpotRevn,
              },
              to: {
                version: toVer.version,
                description: toVer.description,
                createdAt: toVer.createdAt,
                fileSize: toVer.fileSize,
                sha256: toVer.sha256,
                penpotRevn: toVer.penpotRevn,
              },
              changed: fromVer.sha256 !== toVer.sha256 || fromVer.penpotRevn !== toVer.penpotRevn,
              sizeDeltaBytes: (toVer.fileSize || 0) - (fromVer.fileSize || 0),
              revnDelta: (toVer.penpotRevn != null && fromVer.penpotRevn != null) ? toVer.penpotRevn - fromVer.penpotRevn : null,
            });
          }

          // ---- Context & Query tools ----
          case "get_design_context": {
            const slideId = cleanStr(input.slideId);
            const pageId = cleanStr(input.pageId) || undefined;
            const limit = Number.isInteger(input.limit) ? input.limit : (Number.isInteger(input.maxShapes) ? input.maxShapes : 500);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-context",
              payload: {
                pageId,
                boardId: cleanStr(input.boardId) || undefined,
                types: Array.isArray(input.types) ? input.types : undefined,
                depth: Number.isInteger(input.depth) ? input.depth : undefined,
                offset: Number.isInteger(input.offset) ? input.offset : 0,
                limit,
                maxShapes: limit,
                rich: input.includeRichMetadata !== false,
              },
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "get_shape": {
            const slideId = cleanStr(input.slideId);
            const shapeId = cleanStr(input.shapeId);
            if (!shapeId) return fail("shapeId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-shape",
              payload: { pageId: cleanStr(input.pageId) || undefined, shapeId, includeChildren: Boolean(input.includeChildren) },
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "get_shape_tree": {
            const slideId = cleanStr(input.slideId);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-shape-tree",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                rootId: cleanStr(input.rootId) || undefined,
                maxDepth: Number.isInteger(input.maxDepth) ? input.maxDepth : 10,
              },
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "get_board_context": {
            const slideId = cleanStr(input.slideId);
            const boardId = cleanStr(input.boardId);
            if (!boardId) return fail("boardId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-context",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                boardId,
                depth: Number.isInteger(input.depth) ? input.depth : undefined,
                limit: Number.isInteger(input.limit) ? input.limit : 500,
                rich: true,
              },
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, boardId, ...res.data });
          }

          case "get_design_summary": {
            const slideId = cleanStr(input.slideId);
            const pageId = cleanStr(input.pageId) || undefined;
            const ctx = await bridge.request(user.id, {
              slideId,
              action: "mcp-context",
              payload: { pageId, limit: 2000, rich: true },
              correlationId,
            });
            const shapes = Array.isArray(ctx.data?.shapes) ? ctx.data.shapes : [];
            const countsByType = {};
            let imageCount = 0;
            const childCounts = new Map();
            for (const s of shapes) {
              countsByType[s.type] = (countsByType[s.type] || 0) + 1;
              if (s.hasImageFill) imageCount += 1;
              if (s.parentId) childCounts.set(s.parentId, (childCounts.get(s.parentId) || 0) + 1);
            }
            const boards = shapes
              .filter((s) => s.type === "board" && !s.parentId)
              .map((b) => ({
                id: b.id,
                name: b.name || "",
                x: b.x,
                y: b.y,
                width: b.width,
                height: b.height,
                childCount: childCounts.get(b.id) || 0,
              }));
            return okJson({
              slideId: ctx.slideId,
              title: ctx.title,
              activePage: ctx.data?.activePage || null,
              pages: ctx.data?.pages || [],
              revision: ctx.data?.revision || 0,
              totalShapes: ctx.data?.totalShapes ?? shapes.length,
              countsByType,
              imageCount,
              boards,
              storedAssetCount: listSlideImages(ctx.slideId).length,
            });
          }

          case "search_shapes": {
            const slideId = cleanStr(input.slideId);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-search",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                query: cleanStr(input.query) || undefined,
                types: Array.isArray(input.types) ? input.types : undefined,
                boardId: cleanStr(input.boardId) || undefined,
                hasImage: input.hasImage === true ? true : undefined,
                limit: Number.isInteger(input.limit) ? input.limit : 50,
              },
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "get_context_diff": {
            const slideId = cleanStr(input.slideId);
            const sinceRevision = input.sinceRevision;
            if (!Number.isInteger(sinceRevision) || sinceRevision < 1) {
              return fail("sinceRevision must be a positive integer", MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-context-diff",
              payload: { pageId: cleanStr(input.pageId) || undefined, sinceRevision },
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "get_selection": {
            const slideId = cleanStr(input.slideId);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-selection",
              payload: { pageId: cleanStr(input.pageId) || undefined },
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "get_canvas_bounds": {
            const slideId = cleanStr(input.slideId);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-canvas-bounds",
              payload: { pageId: cleanStr(input.pageId) || undefined },
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          // ---- Screenshot & Visual Export tools ----
          case "export_design_screenshot":
          case "export_board":
          case "export_page":
          case "export_selection":
          case "get_design_preview": {
            const slideId = cleanStr(input.slideId);
            const pageId = cleanStr(input.pageId) || undefined;
            const shapeId = name === "export_board"
              ? cleanStr(input.boardId)
              : cleanStr(input.shapeId) || undefined;
            if (name === "export_board" && !shapeId) {
              return fail("boardId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            const defaultScale = name === "get_design_preview" ? 0.5 : 1;
            const scale = typeof input.scale === "number" && Number.isFinite(input.scale) ? input.scale : defaultScale;
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-export-png",
              payload: {
                pageId,
                shapeId,
                selectionOnly: name === "export_selection" ? true : undefined,
                region: name === "export_page" && input.region ? input.region : undefined,
                format: input.format === "jpeg" ? "jpeg" : "png",
                scale,
                width: typeof input.width === "number" ? input.width : undefined,
                height: typeof input.height === "number" ? input.height : undefined,
                maxBytes: Number.isInteger(input.maxBytes) ? input.maxBytes : undefined,
                background: cleanStr(input.background) || undefined,
              },
              timeoutMs: EXPORT_TIMEOUT_MS,
              correlationId,
            });
            return formatImageResponse(res);
          }

          case "export_multiple_boards": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const pageId = cleanStr(input.pageId) || null;
            const boardIds = Array.isArray(input.boardIds) ? input.boardIds.filter((x) => typeof x === "string" && x.trim()) : null;
            const format = input.format === "jpeg" ? "jpeg" : "png";
            const scale = typeof input.scale === "number" && Number.isFinite(input.scale) ? input.scale : 1;
            const background = cleanStr(input.background) || undefined;
            const executionMode = input.executionMode || "auto";
            const waitMs = executionMode === "async"
              ? 0
              : (Number.isInteger(input.waitMs) ? input.waitMs : DEFAULT_WAIT_MS);

            const { reused, operation } = operations.createOrReuse({
              userId: user.id,
              slideId,
              pageId,
              action: "export_multiple_boards",
              totalActions: boardIds ? boardIds.length : 1,
              idempotencyKey: input.idempotencyKey,
              payloadForHash: { slideId, pageId, boardIds, format, scale, background },
              correlationId,
            });

            if (reused) {
              if (TERMINAL_OPERATION_STATES.has(operation.status)) {
                return formatBatchExportOperationResponse(operation, { includeImages: true });
              }
              const latest = await operations.waitFor(user.id, operation.operationId, waitMs);
              if (latest && TERMINAL_OPERATION_STATES.has(latest.status)) {
                return formatBatchExportOperationResponse(latest, { includeImages: true });
              }
              return okJson({
                operationId: operation.operationId,
                status: latest?.status || operation.status,
                completedActions: latest?.completedActions ?? 0,
                totalActions: latest?.totalActions ?? 0,
                progress: latest?.progress ?? 0,
                recommendedAction: "get_operation_status",
              });
            }

            const opId = operation.operationId;
            const unsubCancel = operations.onCancel(opId, () => {
              bridge.sendCancel(user.id, slideId, opId, { rollback: false });
            });

            const work = (async () => {
              try {
                if (operations.isCancelled(opId)) return;
                operations.markRunning(opId, "exporting");
                const res = await bridge.request(user.id, {
                  slideId,
                  action: "mcp-export-batch",
                  payload: { pageId, boardIds, format, scale, background, operationId: opId },
                  timeoutMs: BATCH_OP_TIMEOUT_MS,
                  operationId: opId,
                  correlationId,
                  onProgress: (p) => {
                    operations.updateProgress(opId, {
                      completedActions: p.completedActions,
                      totalActions: p.totalActions,
                      phase: p.phase || "exporting",
                    });
                  },
                });
                const data = res.data || {};
                const exportsArr = Array.isArray(data.exports) ? data.exports : [];
                const failedArr = Array.isArray(data.failed) ? data.failed : [];
                const status = data.cancelled
                  ? "CANCELLED"
                  : (failedArr.length && exportsArr.length ? "PARTIALLY_SUCCEEDED" : (failedArr.length && !exportsArr.length ? "FAILED" : "SUCCEEDED"));
                operations.complete(opId, {
                  status,
                  completedActions: data.completedActions ?? exportsArr.length,
                  totalActions: data.totalActions ?? (exportsArr.length + failedArr.length),
                  result: { slideId: res.slideId, title: res.title, ...data },
                });
              } catch (error) {
                const structured = toStructuredError(error, MCP_ERROR_CODES.SCREENSHOT_RENDER_FAILED, { operationId: opId, correlationId });
                operations.fail(opId, structured.toPayload());
              } finally {
                unsubCancel();
              }
            })();

            operations.attachPromise(opId, work);

            if (executionMode === "async" || waitMs === 0) {
              return okJson({
                operationId: opId,
                status: "QUEUED",
                totalActions: operation.totalActions,
                slideId,
                recommendedAction: "get_operation_status",
              });
            }

            const settled = await operations.waitFor(user.id, opId, executionMode === "sync" ? BATCH_OP_TIMEOUT_MS : waitMs);
            if (settled && TERMINAL_OPERATION_STATES.has(settled.status)) {
              if (settled.status === "FAILED") {
                return fail(settled.error?.message || "Batch export failed", settled.error?.code || MCP_ERROR_CODES.SCREENSHOT_RENDER_FAILED, { operationId: opId, operationState: "FAILED" });
              }
              return formatBatchExportOperationResponse(settled, { includeImages: true });
            }
            return okJson({
              operationId: opId,
              status: settled?.status || "RUNNING",
              completedActions: settled?.completedActions ?? 0,
              totalActions: settled?.totalActions ?? 0,
              progress: settled?.progress ?? 0,
              slideId,
              recommendedAction: "get_operation_status",
            });
          }

          // ---- Layout Validation ----
          case "validate_layout": {
            const slideId = cleanStr(input.slideId);
            const pageId = cleanStr(input.pageId) || undefined;
            const boardId = cleanStr(input.boardId) || undefined;
            const ctx = await bridge.request(user.id, {
              slideId,
              action: "mcp-context",
              payload: { pageId, boardId, limit: 2000, rich: true },
              correlationId,
            });
            const shapes = Array.isArray(ctx.data?.shapes) ? ctx.data.shapes : [];
            const knownAssets = listSlideImages(ctx.slideId).map((img) => img.id);
            const report = validateLayout(shapes, {
              boardId,
              knownAssetIds: knownAssets,
              maxIssues: Number.isInteger(input.maxIssues) ? input.maxIssues : 100,
              severities: Array.isArray(input.severities) ? input.severities : undefined,
            });
            return okJson({
              slideId: ctx.slideId,
              title: ctx.title,
              activePage: ctx.data?.activePage || null,
              revision: ctx.data?.revision || 0,
              ...report,
            });
          }

          // ---- Tracked Operations: apply_design_changes + status/list/cancel ----
          case "apply_design_changes": {
            const requestedSlideId = cleanStr(input.slideId);
            const pageId = cleanStr(input.pageId) || null;
            const executionMode = input.executionMode || "auto";
            const waitMs = executionMode === "async"
              ? 0
              : (Number.isInteger(input.waitMs) ? input.waitMs : DEFAULT_WAIT_MS);
            const batchSize = Number.isInteger(input.batchSize) ? input.batchSize : 25;
            const rollbackOnError = Boolean(input.rollbackOnError);
            const resumeOperationId = cleanStr(input.resumeOperationId);

            // Resolve resume map if resuming a prior partial/failed operation.
            let resumeTempIdMap = {};
            if (resumeOperationId) {
              const prevOp = operations.get(user.id, resumeOperationId);
              if (!prevOp) {
                return fail(`Operation "${resumeOperationId}" was not found`, MCP_ERROR_CODES.INVALID_PAYLOAD);
              }
              resumeTempIdMap = prevOp.tempIdMap || {};
            }

            // Read live summary first (validates tab connection and resolves default slideId).
            const ctx = await bridge.request(user.id, {
              slideId: requestedSlideId,
              action: "mcp-context",
              payload: { pageId, maxShapes: 2000, limit: 2000, rich: false },
              serialize: true,
              correlationId,
            });
            const targetSlideId = ctx.slideId;
            if (hasOpenPreview(targetSlideId)) {
              return fail(
                `Design "${ctx.title}" (${targetSlideId}) has an unapplied AI Chat preview open. Ask the user to Apply or Discard it before making MCP edits.`,
                MCP_ERROR_CODES.DESIGN_BUSY,
              );
            }

            const preSummary = Array.isArray(ctx.data?.shapes) ? ctx.data.shapes : [];
            const knownImages = listSlideImages(targetSlideId);
            const rawProposal = {
              add: Array.isArray(input.add) ? input.add : [],
              update: Array.isArray(input.update) ? input.update : [],
              delete: Array.isArray(input.delete) ? input.delete : [],
              message: "MCP edit",
              followUp: { question: "", options: [] },
            };
            const validated = validateDesignChanges(rawProposal, preSummary, {
              ...validationLimits,
              extendedPrimitives: true,
              imageIds: knownImages.map((img) => img.id),
            });
            if (validated.error) {
              return fail(
                `Invalid design changes: ${validated.error}${validated.dropped?.length ? ` (${validated.dropped.join("; ")})` : ""}`,
                MCP_ERROR_CODES.INVALID_PAYLOAD,
                { details: { dropped: validated.dropped || [] } },
              );
            }

            const changes = { add: validated.add, update: validated.update, delete: validated.delete };
            const totalActions = changes.add.length + changes.update.length + changes.delete.length;

            // Check/create tracked operation with idempotency protection BEFORE dispatching.
            const { reused, operation } = operations.createOrReuse({
              userId: user.id,
              slideId: targetSlideId,
              pageId,
              action: "apply_design_changes",
              totalActions,
              idempotencyKey: input.idempotencyKey,
              payloadForHash: { slideId: targetSlideId, pageId, changes },
              correlationId,
            });

            if (reused) {
              if (TERMINAL_OPERATION_STATES.has(operation.status)) {
                if (operation.status === "FAILED") {
                  return fail(operation.error?.message || "Original operation failed", operation.error?.code || MCP_ERROR_CODES.INTERNAL_ERROR, {
                    operationId: operation.operationId,
                    operationState: "FAILED",
                    details: { idempotentReplay: true },
                  });
                }
                return okJson({
                  ...(operation.result || {}),
                  operationId: operation.operationId,
                  status: operation.status,
                  idempotentReplay: true,
                });
              }
              const latest = await operations.waitFor(user.id, operation.operationId, waitMs);
              if (latest && TERMINAL_OPERATION_STATES.has(latest.status) && latest.result) {
                return okJson({ ...latest.result, operationId: latest.operationId, status: latest.status, idempotentReplay: true });
              }
              return okJson({
                operationId: operation.operationId,
                status: latest?.status || operation.status,
                completedActions: latest?.completedActions ?? 0,
                totalActions: latest?.totalActions ?? totalActions,
                progress: latest?.progress ?? 0,
                slideId: targetSlideId,
                idempotentReplay: true,
                recommendedAction: "get_operation_status",
              });
            }

            const opId = operation.operationId;

            if (totalActions === 0) {
              const emptyResult = {
                operationId: opId,
                status: "SUCCEEDED",
                slideId: targetSlideId,
                title: ctx.title,
                addedIds: {},
                updatedIds: [],
                deletedIds: [],
                succeeded: [],
                failed: [],
                skipped: [],
                warnings: validated.dropped || [],
                note: "No valid changes to apply.",
              };
              operations.complete(opId, { status: "SUCCEEDED", completedActions: 0, totalActions: 0, result: emptyResult });
              return okJson(emptyResult);
            }

            // Load referenced images (raster base64 or SVG markup) & metadata for BUG-08 tracking.
            const media = {};
            const imageMeta = {};
            const imageIndex = new Map(knownImages.map((img) => [img.id, img]));
            for (const entry of changes.add) {
              if (entry.type === "image" && entry.imageId && !media[entry.imageId]) {
                const pic = readSlideImageBase64(targetSlideId, entry.imageId);
                if (!pic) {
                  const err = new McpStructuredError(
                    MCP_ERROR_CODES.ASSET_NOT_FOUND,
                    `Image "${entry.imageId}" was not found for this design. Import it first with import_image_from_url.`,
                    { recommendedAction: "import_image_from_url", operationId: opId },
                  );
                  operations.fail(opId, err.toPayload());
                  return fail(err);
                }
                media[entry.imageId] = pic;
                const imgRow = imageIndex.get(entry.imageId);
                imageMeta[entry.imageId] = {
                  imageId: entry.imageId,
                  sourceUrl: pic.sourceUrl || imgRow?.sourceUrl || undefined,
                  width: pic.width || imgRow?.width || undefined,
                  height: pic.height || imgRow?.height || undefined,
                  mime: pic.mime || imgRow?.mime || undefined,
                };
              }
            }

            const warnings = reviewDesignProposal(preSummary, changes, validated.dropped || []);

            const expectedRevision = Number.isInteger(input.expectedRevision) ? input.expectedRevision : undefined;
            if (expectedRevision !== undefined && Number.isInteger(ctx.data?.revision) && ctx.data.revision !== expectedRevision) {
              return fail(
                `Revision conflict: expected revision ${expectedRevision}, but canvas is at revision ${ctx.data.revision} (modified concurrently)`,
                MCP_ERROR_CODES.REVISION_CONFLICT,
                {
                  retryable: false,
                  recommendedAction: "get_context_diff",
                  details: { expectedRevision, actualRevision: ctx.data.revision },
                },
              );
            }

            let checkpointVersion = null;
            if (input.createCheckpointBefore === true) {
              const cpDesc = (cleanStr(input.checkpointDescription) || `Checkpoint before MCP op ${opId}`).slice(0, 300);
              const cp = await saveDesignVersion({ slideId: targetSlideId, description: cpDesc, user, operationId: opId, isCheckpoint: true });
              if (cp && !cp.error && cp.version) checkpointVersion = cp.version;
            }

            const unsubCancel = operations.onCancel(opId, () => {
              bridge.sendCancel(user.id, targetSlideId, opId, { rollback: true });
            });

            const opStarted = Date.now();
            const work = (async () => {
              try {
                if (operations.isCancelled(opId)) return;
                operations.markRunning(opId, "applying");
                const applied = await bridge.request(user.id, {
                  slideId: targetSlideId,
                  action: "mcp-apply",
                  payload: {
                    pageId,
                    changes,
                    media,
                    imageMeta,
                    batchSize,
                    rollbackOnError,
                    resumeTempIdMap,
                    expectedRevision,
                    operationId: opId,
                  },
                  timeoutMs: BATCH_OP_TIMEOUT_MS,
                  serialize: true,
                  operationId: opId,
                  correlationId,
                  onProgress: (p) => {
                    operations.updateProgress(opId, {
                      completedActions: p.completedActions,
                      totalActions: p.totalActions ?? totalActions,
                      phase: p.phase || "applying",
                      tempIdMap: p.tempIdMap,
                    });
                  },
                });
                const resultData = applied.data || {};
                const skipped = Array.isArray(resultData.skipped) ? resultData.skipped : [];
                const unmoved = Array.isArray(resultData.unmoved) ? resultData.unmoved : [];
                const failedActions = Array.isArray(resultData.failed) ? resultData.failed : [];
                const succeededActions = Array.isArray(resultData.succeeded) ? resultData.succeeded : [];
                const createdMap = resultData.created || {};
                const allWarnings = [
                  ...warnings,
                  ...skipped.map((id) => `Skipped stale shape "${id}" (changed on canvas before apply)`),
                  ...unmoved.map((id) => `Penpot could not move "${id}" out of its board to the page root`),
                ];

                let finalStatus = "SUCCEEDED";
                if (resultData.cancelled) finalStatus = "CANCELLED";
                else if (failedActions.length > 0) {
                  finalStatus = (Object.keys(createdMap).length > 0 || succeededActions.length > 0) ? "PARTIALLY_SUCCEEDED" : "FAILED";
                }

                const finalResult = {
                  operationId: opId,
                  status: finalStatus,
                  slideId: targetSlideId,
                  title: ctx.title,
                  ...(checkpointVersion ? { checkpointVersion } : {}),
                  addedIds: createdMap,
                  updatedIds: changes.update.map((u) => u.id).filter((id) => !skipped.includes(id)),
                  deletedIds: changes.delete.filter((id) => !skipped.includes(id)),
                  succeeded: succeededActions,
                  failed: failedActions,
                  skipped,
                  unmoved,
                  rolledBack: Boolean(resultData.rolledBack),
                  revision: resultData.revision,
                  totalActions,
                  completedActions: resultData.completedActions ?? totalActions,
                  warnings: allWarnings,
                };

                operations.complete(opId, {
                  status: finalStatus,
                  completedActions: finalResult.completedActions,
                  totalActions,
                  tempIdMap: createdMap,
                  result: finalResult,
                });
                metrics.recordOperation({ status: finalStatus, durationMs: Date.now() - opStarted });
                if (changes.delete.length > 0 || checkpointVersion) {
                  auditLog.record({
                    userId: user.id,
                    tool: name,
                    slideId: targetSlideId,
                    operationId: opId,
                    correlationId,
                    outcome: finalStatus,
                    summary: { added: Object.keys(createdMap).length, updated: finalResult.updatedIds.length, deleted: finalResult.deletedIds.length, checkpointVersion },
                  });
                }
              } catch (error) {
                const structured = toStructuredError(error, MCP_ERROR_CODES.INTERNAL_ERROR, { operationId: opId, correlationId });
                operations.fail(opId, structured.toPayload());
                metrics.recordOperation({ status: "FAILED", durationMs: Date.now() - opStarted });
              } finally {
                unsubCancel();
              }
            })();

            operations.attachPromise(opId, work);

            if (executionMode === "async" || waitMs === 0) {
              return okJson({
                operationId: opId,
                status: "QUEUED",
                totalActions,
                slideId: targetSlideId,
                recommendedAction: "get_operation_status",
              });
            }

            const settled = await operations.waitFor(user.id, opId, executionMode === "sync" ? BATCH_OP_TIMEOUT_MS : waitMs);
            if (settled && TERMINAL_OPERATION_STATES.has(settled.status)) {
              if (settled.status === "FAILED") {
                return fail(settled.error?.message || "Design operation failed", settled.error?.code || MCP_ERROR_CODES.INTERNAL_ERROR, {
                  operationId: opId,
                  operationState: "FAILED",
                  details: settled.error?.details,
                });
              }
              return okJson(settled.result || { operationId: opId, status: settled.status });
            }

            return okJson({
              operationId: opId,
              status: settled?.status || "RUNNING",
              completedActions: settled?.completedActions ?? 0,
              totalActions: settled?.totalActions ?? totalActions,
              progress: settled?.progress ?? 0,
              phase: settled?.phase || "applying",
              slideId: targetSlideId,
              recommendedAction: "get_operation_status",
            });
          }

          case "get_operation_status": {
            const operationId = cleanStr(input.operationId);
            if (!operationId) return fail("operationId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const op = operations.get(user.id, operationId);
            if (!op) {
              return fail(`Operation "${operationId}" was not found`, MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            if (op.action === "export_multiple_boards" && TERMINAL_OPERATION_STATES.has(op.status) && op.result) {
              return formatBatchExportOperationResponse(op, { includeImages: input.includeImages !== false });
            }
            return okJson(op);
          }

          case "list_operations": {
            const ops = operations.list(user.id, {
              slideId: cleanStr(input.slideId),
              status: cleanStr(input.status),
              limit: Number.isInteger(input.limit) ? input.limit : 20,
            });
            // Strip large inline base64 payloads from list summaries.
            const compact = ops.map((op) => {
              const { result: _res, ...rest } = op;
              return rest;
            });
            return okJson({ operations: compact });
          }

          case "cancel_operation": {
            const operationId = cleanStr(input.operationId);
            if (!operationId) return fail("operationId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const res = operations.cancel(user.id, operationId);
            if (!res) return fail(`Operation "${operationId}" was not found`, MCP_ERROR_CODES.INVALID_PAYLOAD);
            if (!res.alreadyTerminal && res.cancelling && res.operation?.slideId) {
              bridge.sendCancel(user.id, res.operation.slideId, operationId, { rollback: input.rollback !== false });
            }
            return okJson(res);
          }

          // ---- Asset Ingestion & Lifecycle ----
          case "import_image_from_url": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);

            // Batch mode
            if (Array.isArray(input.items) && input.items.length > 0) {
              const items = input.items.slice(0, MAX_BATCH_IMPORTS);
              const results = [];
              for (const item of items) {
                try {
                  const ingested = await ingestSingleAsset(slideId, user.id, item || {});
                  const stored = storeSlideImage(slideId, user.id, ingested.bytes, ingested.info, ingested.name, {
                    sha256: ingested.sha256,
                    sourceUrl: ingested.sourceUrl,
                  });
                  if (!stored) {
                    results.push({ ok: false, error: { code: MCP_ERROR_CODES.DESIGN_NOT_OPEN, message: `Could not store asset for design "${slideId}"` } });
                  } else {
                    results.push({
                      ok: true,
                      imageId: stored.id,
                      name: stored.name,
                      width: stored.width,
                      height: stored.height,
                      mime: ingested.info.mime,
                      sha256: stored.sha256 || ingested.sha256,
                      sourceUrl: ingested.sourceUrl || stored.sourceUrl || undefined,
                      deduplicated: Boolean(stored.deduplicated),
                    });
                  }
                } catch (err) {
                  results.push({ ok: false, error: toStructuredError(err, MCP_ERROR_CODES.ASSET_FETCH_FAILED, { correlationId }).toPayload() });
                }
              }
              return okJson({
                slideId,
                total: results.length,
                succeeded: results.filter((r) => r.ok).length,
                failed: results.filter((r) => !r.ok).length,
                results,
              });
            }

            // Single asset mode
            const ingested = await ingestSingleAsset(slideId, user.id, input);
            const stored = storeSlideImage(slideId, user.id, ingested.bytes, ingested.info, ingested.name, {
              sha256: ingested.sha256,
              sourceUrl: ingested.sourceUrl,
            });
            if (!stored) {
              return fail(`Could not store image for design "${slideId}" (design not found)`, MCP_ERROR_CODES.DESIGN_NOT_OPEN);
            }
            return okJson({
              slideId,
              imageId: stored.id,
              name: stored.name,
              width: stored.width,
              height: stored.height,
              mime: ingested.info.mime,
              sha256: stored.sha256 || ingested.sha256,
              sourceUrl: ingested.sourceUrl || stored.sourceUrl || undefined,
              deduplicated: Boolean(stored.deduplicated),
            });
          }

          case "list_assets": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const mimeFilter = cleanStr(input.mime)?.toLowerCase();
            const query = cleanStr(input.query)?.toLowerCase();
            const assets = listSlideImages(slideId)
              .filter((a) => (!mimeFilter || String(a.mime || "").toLowerCase() === mimeFilter))
              .filter((a) => (!query || String(a.name || "").toLowerCase().includes(query) || String(a.sourceUrl || "").toLowerCase().includes(query)))
              .map((a) => ({
                imageId: a.id,
                name: a.name,
                mime: a.mime,
                width: a.width,
                height: a.height,
                ...(a.sha256 ? { sha256: a.sha256 } : {}),
                ...(a.sourceUrl ? { sourceUrl: a.sourceUrl } : {}),
                ...(a.createdAt ? { createdAt: a.createdAt } : {}),
              }));
            return okJson({ slideId, total: assets.length, assets });
          }

          case "get_asset": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const imageId = cleanStr(input.imageId);
            if (!imageId) return fail("imageId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const metaRow = listSlideImages(slideId).find((a) => a.id === imageId);
            if (!metaRow) return fail(`Asset "${imageId}" was not found for design "${slideId}"`, MCP_ERROR_CODES.ASSET_NOT_FOUND);
            const out = {
              slideId,
              imageId: metaRow.id,
              name: metaRow.name,
              mime: metaRow.mime,
              width: metaRow.width,
              height: metaRow.height,
              ...(metaRow.sha256 ? { sha256: metaRow.sha256 } : {}),
              ...(metaRow.sourceUrl ? { sourceUrl: metaRow.sourceUrl } : {}),
            };
            if (input.includeBase64) {
              const raw = readSlideImageBase64(slideId, imageId);
              if (raw) {
                out.base64 = raw.data;
                if (raw.svg) out.svg = raw.svg;
              }
            }
            return okJson(out);
          }

          case "find_asset": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const query = cleanStr(input.query)?.toLowerCase();
            const sourceUrl = cleanStr(input.sourceUrl);
            const sha256 = cleanStr(input.sha256)?.toLowerCase();
            const matches = listSlideImages(slideId).filter((a) => {
              if (sha256 && String(a.sha256 || "").toLowerCase() !== sha256) return false;
              if (sourceUrl && a.sourceUrl !== sourceUrl) return false;
              if (query && !String(a.name || "").toLowerCase().includes(query) && !String(a.sourceUrl || "").toLowerCase().includes(query)) return false;
              return true;
            }).map((a) => ({
              imageId: a.id,
              name: a.name,
              mime: a.mime,
              width: a.width,
              height: a.height,
              ...(a.sha256 ? { sha256: a.sha256 } : {}),
              ...(a.sourceUrl ? { sourceUrl: a.sourceUrl } : {}),
            }));
            return okJson({ slideId, total: matches.length, assets: matches });
          }

          case "replace_asset": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const imageId = cleanStr(input.imageId);
            if (!imageId) return fail("imageId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const existing = listSlideImages(slideId).find((a) => a.id === imageId);
            if (!existing) return fail(`Asset "${imageId}" was not found`, MCP_ERROR_CODES.ASSET_NOT_FOUND);
            if (typeof replaceSlideImage !== "function") {
              return fail("Asset replacement is not supported in this server configuration", MCP_ERROR_CODES.INTERNAL_ERROR);
            }
            const ingested = await ingestSingleAsset(slideId, user.id, input);
            const updated = replaceSlideImage(slideId, imageId, ingested.bytes, ingested.info, cleanStr(input.name) || existing.name, {
              sha256: ingested.sha256,
              sourceUrl: ingested.sourceUrl,
            });
            if (!updated) return fail(`Could not replace asset "${imageId}"`, MCP_ERROR_CODES.ASSET_NOT_FOUND);
            return okJson({
              slideId,
              imageId: updated.id,
              name: updated.name,
              mime: ingested.info.mime,
              width: updated.width,
              height: updated.height,
              sha256: ingested.sha256,
            });
          }

          case "delete_unused_assets": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const usedRes = await bridge.request(user.id, {
              slideId,
              action: "mcp-assets-used",
              payload: { pageId: cleanStr(input.pageId) || undefined },
              correlationId,
            });
            const usedSet = new Set(Array.isArray(usedRes.data?.imageIds) ? usedRes.data.imageIds : []);
            const allAssets = listSlideImages(slideId);
            const unused = allAssets.filter((a) => !usedSet.has(a.id));
            const keptIds = allAssets.filter((a) => usedSet.has(a.id)).map((a) => a.id);
            const dryRun = Boolean(input.dryRun);
            const deletedIds = [];
            if (!dryRun && typeof deleteSlideImage === "function") {
              for (const asset of unused) {
                if (deleteSlideImage(slideId, asset.id)) deletedIds.push(asset.id);
              }
              if (deletedIds.length) {
                auditLog.record({ userId: user.id, tool: name, slideId, correlationId, outcome: "ok", summary: { deletedIds } });
              }
            }
            return okJson({
              slideId,
              dryRun,
              unusedIds: unused.map((a) => a.id),
              deletedIds,
              keptIds,
            });
          }

          case "switch_page": {
            const slideId = cleanStr(input.slideId);
            const pageId = cleanStr(input.pageId);
            if (!pageId) return fail("pageId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-switch-page",
              payload: { pageId },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          // ---- Phase 3: High-Level Canvas Creation & Layout Operations ----
          case "create_frame": {
            const slideId = cleanStr(input.slideId);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-create-frame",
              payload: { ...input, pageId: cleanStr(input.pageId) || undefined },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "create_auto_layout": {
            const slideId = cleanStr(input.slideId);
            if (!cleanStr(input.boardId) && !(Array.isArray(input.shapeIds) && input.shapeIds.length)) {
              return fail("Either boardId or shapeIds is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-auto-layout",
              payload: { ...input, pageId: cleanStr(input.pageId) || undefined },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "group_shapes": {
            const slideId = cleanStr(input.slideId);
            if (!Array.isArray(input.shapeIds) || !input.shapeIds.length) {
              return fail("shapeIds must be a non-empty array", MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-group",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                shapeIds: input.shapeIds,
                name: cleanStr(input.name) || undefined,
                masked: Boolean(input.masked),
              },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "ungroup_shapes": {
            const slideId = cleanStr(input.slideId);
            const groupId = cleanStr(input.groupId);
            if (!groupId) return fail("groupId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-ungroup",
              payload: { pageId: cleanStr(input.pageId) || undefined, groupId },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "duplicate_shape": {
            const slideId = cleanStr(input.slideId);
            const shapeId = cleanStr(input.shapeId);
            if (!shapeId) return fail("shapeId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-duplicate",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                shapeId,
                offsetX: input.offsetX,
                offsetY: input.offsetY,
                name: cleanStr(input.name) || undefined,
                parentId: cleanStr(input.parentId) || undefined,
              },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "reorder_layers": {
            const slideId = cleanStr(input.slideId);
            const shapeId = cleanStr(input.shapeId);
            if (!shapeId) return fail("shapeId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-reorder",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                shapeId,
                position: input.position,
                index: input.index,
              },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "align_shapes": {
            const slideId = cleanStr(input.slideId);
            if (!Array.isArray(input.shapeIds) || !input.shapeIds.length) {
              return fail("shapeIds is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-align",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                shapeIds: input.shapeIds,
                alignment: input.alignment,
                relativeToParent: Boolean(input.relativeToParent),
              },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "distribute_shapes": {
            const slideId = cleanStr(input.slideId);
            if (!Array.isArray(input.shapeIds) || input.shapeIds.length < 2) {
              return fail("distribute_shapes requires at least 2 shapeIds", MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-distribute",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                shapeIds: input.shapeIds,
                axis: input.axis,
                gap: input.gap,
              },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "resize_to_fit": {
            const slideId = cleanStr(input.slideId);
            const boardId = cleanStr(input.boardId);
            if (!boardId) return fail("boardId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-resize-to-fit",
              payload: { pageId: cleanStr(input.pageId) || undefined, boardId, padding: input.padding },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "set_prototype_interaction": {
            const slideId = cleanStr(input.slideId);
            const shapeId = cleanStr(input.shapeId);
            if (!shapeId) return fail("shapeId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-set-interaction",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                shapeId,
                trigger: input.trigger || "click",
                action: input.action,
                destinationBoardId: cleanStr(input.destinationBoardId) || undefined,
                url: cleanStr(input.url) || undefined,
                animation: input.animation,
                preserveScroll: Boolean(input.preserveScroll),
              },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          // ---- Phase 3: Design System & Native Components ----
          case "get_design_tokens": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const stored = designSystem.getTokens(slideId, {
              theme: cleanStr(input.theme),
              category: cleanStr(input.category),
            });
            let penpotLibrary = null;
            try {
              const live = await bridge.request(user.id, { slideId, action: "mcp-tokens-read", payload: {}, timeoutMs: 5_000, correlationId });
              penpotLibrary = live.data || null;
            } catch {}
            return okJson({ ...stored, ...(penpotLibrary ? { penpotLibrary } : {}) });
          }

          case "create_design_tokens":
          case "update_design_tokens": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            if (!Array.isArray(input.tokens) || !input.tokens.length) {
              return fail("tokens must be a non-empty array", MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            const res = designSystem.upsertTokens(slideId, user.id, input.tokens, {
              theme: cleanStr(input.theme) || "default",
              mode: name === "update_design_tokens" ? "update_only" : "create",
            });
            let syncedToPenpot = [];
            if (input.syncToPenpot !== false) {
              const toSync = [...res.created, ...res.updated].filter((t) => t.category === "color" || t.category === "typography");
              if (toSync.length) {
                try {
                  const synced = await bridge.request(user.id, {
                    slideId,
                    action: "mcp-tokens-sync",
                    payload: { tokens: toSync },
                    serialize: true,
                    timeoutMs: 10_000,
                    correlationId,
                  });
                  syncedToPenpot = Array.isArray(synced.data?.synced) ? synced.data.synced : [];
                  for (const item of syncedToPenpot) {
                    if (item.tokenId && item.penpotId) designSystem.setPenpotId(item.tokenId, item.penpotId);
                  }
                } catch {}
              }
            }
            return okJson({ slideId, ...res, syncedToPenpot });
          }

          case "list_components": {
            const slideId = cleanStr(input.slideId);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-components-list",
              payload: { pageId: cleanStr(input.pageId) || undefined, query: cleanStr(input.query) || undefined },
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "get_component": {
            const slideId = cleanStr(input.slideId);
            const componentId = cleanStr(input.componentId);
            if (!componentId) return fail("componentId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-component-get",
              payload: { pageId: cleanStr(input.pageId) || undefined, componentId },
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "create_component": {
            const slideId = cleanStr(input.slideId);
            if (!Array.isArray(input.shapeIds) || !input.shapeIds.length) {
              return fail("shapeIds must be a non-empty array", MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-component-create",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                shapeIds: input.shapeIds,
                name: cleanStr(input.name) || undefined,
                path: typeof input.path === "string" ? input.path.trim() : undefined,
              },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "instantiate_component": {
            const slideId = cleanStr(input.slideId);
            const componentId = cleanStr(input.componentId);
            if (!componentId) return fail("componentId is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-component-instantiate",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                componentId,
                parentId: cleanStr(input.parentId) || undefined,
                x: input.x,
                y: input.y,
                width: input.width,
                height: input.height,
                name: cleanStr(input.name) || undefined,
                overrides: input.overrides,
              },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "create_component_variant": {
            const slideId = cleanStr(input.slideId);
            const variantName = cleanStr(input.variantName);
            if (!variantName) return fail("variantName is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            if (!Array.isArray(input.shapeIds) || !input.shapeIds.length) {
              return fail("shapeIds must be a non-empty array", MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            const res = await bridge.request(user.id, {
              slideId,
              action: "mcp-component-variant",
              payload: {
                pageId: cleanStr(input.pageId) || undefined,
                componentId: cleanStr(input.componentId) || undefined,
                componentName: cleanStr(input.componentName) || undefined,
                variantName,
                shapeIds: input.shapeIds,
              },
              serialize: true,
              correlationId,
            });
            return okJson({ slideId: res.slideId, title: res.title, ...res.data });
          }

          case "publish_library": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const design = findSlide(slideId);
            const tokens = designSystem.getTokens(slideId);
            let components = [];
            try {
              const liveComps = await bridge.request(user.id, { slideId, action: "mcp-components-list", payload: {}, timeoutMs: 5_000, correlationId });
              components = Array.isArray(liveComps.data?.components) ? liveComps.data.components : [];
            } catch {}
            const published = designSystem.publishLibrary(slideId, user.id, {
              name: cleanStr(input.name) || design?.title || slideId,
              description: cleanStr(input.description) || "",
              snapshot: { tokens: tokens.tokens, themes: tokens.themes, components },
            });
            auditLog.record({ userId: user.id, tool: name, slideId, correlationId, outcome: "ok", summary: { libraryId: published.libraryId, version: published.version } });
            return okJson(published);
          }

          // ---- Phase 3: Version Control & Checkpoints ----
          case "list_design_versions": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const limit = Math.min(100, Math.max(1, Number.isInteger(input.limit) ? input.limit : 50));
            const versions = typeof listDesignVersions === "function" ? listDesignVersions(slideId) : [];
            const sorted = [...versions].sort((a, b) => b.version - a.version).slice(0, limit);
            return okJson({ slideId, total: versions.length, versions: sorted });
          }

          case "get_design_version": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const version = input.version;
            if (!Number.isInteger(version) || version < 1) return fail("version must be a positive integer", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const versions = typeof listDesignVersions === "function" ? listDesignVersions(slideId) : [];
            const found = versions.find((v) => v.version === version);
            if (!found) return fail(`Version ${version} was not found for design "${slideId}"`, MCP_ERROR_CODES.INVALID_PAYLOAD);
            return okJson({ slideId, version: found });
          }

          case "create_checkpoint": {
            const description = cleanStr(input.description);
            if (!description) return fail("description is required", MCP_ERROR_CODES.INVALID_PAYLOAD);
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            if (hasOpenPreview(slideId)) {
              return fail("Cannot create checkpoint while an AI Chat preview is open.", MCP_ERROR_CODES.DESIGN_BUSY);
            }
            const opId = cleanStr(input.operationId) || undefined;
            const saved = await saveDesignVersion({
              slideId,
              description: `[Checkpoint] ${description}`.slice(0, 300),
              user,
              operationId: opId,
              isCheckpoint: true,
            });
            if (saved?.error) return fail(saved.error, MCP_ERROR_CODES.INVALID_PAYLOAD);
            auditLog.record({ userId: user.id, tool: name, slideId, operationId: opId, correlationId, outcome: "ok", summary: { version: saved.version } });
            return okJson({ slideId, version: saved.version, checkpoint: true, operationId: opId, url: designUrl(slideId) });
          }

          case "restore_design_version": {
            const slideId = resolveSlideIdOrDefault(user.id, input.slideId);
            const version = input.version;
            if (!Number.isInteger(version) || version < 1) {
              return fail("version must be a positive integer", MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            if (input.confirm !== true) {
              return fail(
                "Destructive operation requires explicit confirm: true authorization to restore an earlier design version.",
                MCP_ERROR_CODES.INVALID_PAYLOAD,
                { details: { reason: "confirmation_required", version } },
              );
            }
            if (hasOpenPreview(slideId)) {
              return fail("Cannot restore while an AI Chat preview is open. Apply or Discard it first.", MCP_ERROR_CODES.DESIGN_BUSY);
            }
            if (typeof restoreDesignVersion !== "function") {
              return fail("Version restore is not enabled on this server", MCP_ERROR_CODES.INTERNAL_ERROR);
            }
            const restored = await restoreDesignVersion({
              slideId,
              version,
              description: cleanStr(input.description) || `Restored v${version} via MCP`,
              user,
            });
            if (restored?.error) {
              auditLog.record({ userId: user.id, tool: name, slideId, correlationId, outcome: "error", summary: { version, error: restored.error } });
              return fail(restored.error, MCP_ERROR_CODES.INVALID_PAYLOAD);
            }
            auditLog.record({ userId: user.id, tool: name, slideId, correlationId, outcome: "ok", summary: { restoredFromVersion: version, newVersion: restored.version } });
            return okJson({
              slideId,
              restoredFromVersion: version,
              newVersion: restored.version,
              penpotFileId: restored.penpotFileId,
              url: designUrl(slideId),
              note: "Design restored cleanly (any unsaved edits were preserved as a version first). Reload the design tab to view the restored file.",
            });
          }

          // ---- Phase 4: Observability & Audit ----
          case "get_mcp_metrics": {
            const stats = typeof bridge.getStats === "function" ? bridge.getStats() : {};
            const snapshot = metrics.snapshot({
              queueSize: stats.queueSize || 0,
              activeTabs: stats.activeTabs || 0,
              connectedTabs: stats.connectedTabs || 0,
              bridgeReconnects: stats.reconnectCount || 0,
            });
            const includeAuditLogs = input.includeAuditLogs !== false;
            const auditLogs = includeAuditLogs ? auditLog.list(user.id, { limit: input.auditLimit || 20 }) : undefined;
            return okJson({
              metrics: snapshot,
              ...(includeAuditLogs ? { auditLogs } : {}),
            });
          }

          // ---- UI Design Skills ----
          case "list_ui_skills": {
            const items = skills.listAll({
              includeDisabled: Boolean(input.includeDisabled),
              category: cleanStr(input.category),
              query: cleanStr(input.query),
            });
            return okJson({
              total: items.length,
              skills: items.map((s) => ({
                slug: s.slug,
                name: s.name,
                description: s.description,
                category: s.category,
                tags: s.tags,
                alwaysApply: s.alwaysApply,
                enabled: s.enabled,
                source: s.source,
                uri: `hub://ui-skills/${s.slug}`,
                promptName: `ui-skill:${s.slug}`,
              })),
            });
          }

          case "get_ui_skill": {
            const requested = [];
            if (cleanStr(input.slug)) requested.push(cleanStr(input.slug));
            if (Array.isArray(input.slugs)) {
              for (const s of input.slugs) {
                const c = cleanStr(s);
                if (c && !requested.includes(c)) requested.push(c);
              }
            }
            if (!requested.length) {
              return fail(new McpStructuredError(
                MCP_ERROR_CODES.INVALID_PAYLOAD,
                "Provide `slug` or `slugs` (call `list_ui_skills` to discover available slugs)",
                { recommendedAction: "list_ui_skills" },
              ));
            }
            const found = [];
            const notFound = [];
            for (const slug of requested.slice(0, 5)) {
              const skill = skills.getBySlug(slug, { includeDisabled: false });
              if (skill) {
                found.push({
                  slug: skill.slug,
                  name: skill.name,
                  category: skill.category,
                  alwaysApply: skill.alwaysApply,
                  source: skill.source,
                  content: skill.content,
                });
              } else {
                notFound.push(slug);
              }
            }
            if (!found.length) {
              return fail(new McpStructuredError(
                MCP_ERROR_CODES.INVALID_PAYLOAD,
                `UI skill not found or disabled: ${notFound.join(", ")}`,
                { recommendedAction: "list_ui_skills" },
              ));
            }
            return okJson({
              skills: found,
              ...(notFound.length ? { notFound } : {}),
            });
          }

          default:
            return { unknownTool: true };
        }
      } catch (error) {
        return fail(error);
      }
    },
  };
}
