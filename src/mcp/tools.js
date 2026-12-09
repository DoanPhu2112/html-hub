// The 10 MCP tools for HTML Hub Penpot designs (Hub tools + Canvas read + Canvas write/assets).
// Reuses existing validation (src/ai-design.js), layout review (src/ai-review-design.js),
// SSRF-safe fetch (src/ai-web/net.js), and image magic-byte validation (src/ai-web/image-info.js).
import { DESIGN_AI_SCHEMA, validateDesignChanges } from "../ai-design.js";
import { reviewDesignProposal } from "../ai-review-design.js";
import { imageInfo } from "../ai-web/image-info.js";
import { safeFetch } from "../ai-web/net.js";

const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const EXPORT_TIMEOUT_MS = 30_000;

const DEFAULT_LIMITS = {
  maxList: 300,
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
    description: "Automatically open (or switch to) a Penpot design in the user's open HTML Hub browser tab without requiring the user to click, and wait until the Penpot plugin connects so canvas tools can run immediately.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slideId"],
      properties: {
        slideId: { type: "string", minLength: 1, description: "Target design slideId (from list_designs or create_design)" },
        waitForReady: { type: "boolean", description: "Wait up to 25s for the Penpot plugin to connect before returning (default true)" },
      },
    },
  },
  {
    name: "list_active_tabs",
    description: "List the user's open HTML Hub design browser tabs connected to the MCP bridge (and whether a Hub home tab is available for open_design).",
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
    description: "Read the active page structure of an open Penpot design: pages list, active page, currently selected shape IDs, and normalized shapes (boards, flex layouts, rects, ellipses, text, groups, geometry, colors, typography).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Design slideId (omit to use the user's active open tab)" },
        maxShapes: { type: "integer", minimum: 1, maximum: 2000, description: "Max shapes to return (default 500)" },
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
        slideId: { type: "string", description: "Design slideId (omit to use the user's active open tab)" },
      },
    },
  },
  {
    name: "export_design_screenshot",
    description: "Render a PNG screenshot of a board/shape (or the current selection / top-level board) from the live Penpot canvas so you can visually inspect layout, spacing, and typography.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Design slideId (omit to use the user's active open tab)" },
        shapeId: { type: "string", description: "Optional shape or board ID to export (defaults to first selected shape, else first top-level board)" },
        scale: { type: "number", minimum: 0.5, maximum: 2, description: "Export scale factor 0.5–2 (default 1)" },
      },
    },
  },
  {
    name: "apply_design_changes",
    description: "Apply live structured edits (add, update, delete) to the open Penpot page inside a single undo block (Ctrl/Cmd+Z undoes the whole call). Coordinates are absolute page pixels; colors are hex (#rrggbb) or 'transparent'. Returns created IDs and automatic geometric layout warnings.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slideId: { type: "string", description: "Design slideId (omit to use the user's active open tab)" },
        add: ADD_SCHEMA,
        update: UPDATE_SCHEMA,
        delete: DELETE_SCHEMA,
      },
    },
  },
  {
    name: "import_image_from_url",
    description: "Download a public PNG, JPEG, WebP, or GIF image (e.g. a brand logo or photo found via web search) through HTML Hub's SSRF-safe fetcher and attach it to the design. Returns an imageId that can be placed with apply_design_changes (type: 'image').",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["url"],
      properties: {
        slideId: { type: "string", description: "Design slideId (omit to use the user's active open tab)" },
        url: { type: "string", description: "Public http(s) URL of a PNG, JPEG, WebP, or GIF image (SVG is not supported)" },
        name: { type: "string", maxLength: 100, description: "Optional friendly image name" },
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
        slideId: { type: "string", description: "Design slideId (omit to use the user's active open tab)" },
        pageId: { type: "string", minLength: 1, description: "Target Penpot page ID" },
      },
    },
  },
];

function okJson(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function errText(message) {
  return { isError: true, content: [{ type: "text", text: String(message) }] };
}

/**
 * @param {{
 *   bridge: ReturnType<import("./bridge.js").createMcpBridge>,
 *   publicOrigin: string | (() => string),
 *   listCategories: () => Array<{ id: string, name: string }>,
 *   listDesignSlides: (options: { categoryId?: string, query?: string, limit: number }) => Array<any>,
 *   getDesignSlide?: (slideId: string) => { id: string, title: string } | null,
 *   createDesign: (options: { title: string, categoryId: string, user: any }) => Promise<any>,
 *   saveDesignVersion: (options: { slideId: string, description: string, user: any }) => Promise<any>,
 *   hasOpenPreview: (slideId: string) => boolean,
 *   listSlideImages: (slideId: string) => Array<{ id: string, name: string, mime: string, width: number, height: number }>,
 *   readSlideImageBase64: (slideId: string, imageId: string) => { name: string, mime: string, data: string } | null,
 *   storeSlideImage: (slideId: string, userId: string, bytes: Uint8Array, info: any, name: string) => { id: string, name: string, width: number, height: number } | null,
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
    createDesign,
    saveDesignVersion,
    hasOpenPreview,
    listSlideImages,
    readSlideImageBase64,
    storeSlideImage,
    fetchImpl = safeFetch,
    validationLimits = DEFAULT_LIMITS,
  } = deps;

  const origin = () => String(typeof publicOrigin === "function" ? publicOrigin() : publicOrigin).replace(/\/+$/, "");
  const designUrl = (slideId) => (origin() ? `${origin()}/design/${encodeURIComponent(slideId)}` : `/design/${encodeURIComponent(slideId)}`);
  const cleanSlideId = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

  return {
    listDefinitions() {
      return TOOL_DEFINITIONS;
    },

    async call(name, args, user) {
      const input = args && typeof args === "object" ? args : {};

      switch (name) {
        case "list_designs": {
          const limit = Math.min(100, Math.max(1, Number.isInteger(input.limit) ? input.limit : 30));
          const categoryId = typeof input.categoryId === "string" && input.categoryId.trim() ? input.categoryId.trim() : undefined;
          const query = typeof input.query === "string" && input.query.trim() ? input.query.trim() : undefined;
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
          const title = typeof input.title === "string" ? input.title.trim() : "";
          const categoryId = typeof input.categoryId === "string" ? input.categoryId.trim() : "";
          if (!title) return errText("title is required");
          if (!categoryId) return errText("categoryId is required (call list_designs to see available categories)");
          const created = await createDesign({ title, categoryId, user });
          if (created?.error) return errText(created.error);
          return okJson({
            slideId: created.id,
            title: created.title,
            categoryId: created.categoryId,
            url: designUrl(created.id),
            note: "Call open_design with this slideId to open it automatically in the user's browser, or ask the user to open the URL.",
          });
        }

        case "open_design": {
          const slideId = cleanSlideId(input.slideId);
          if (!slideId) return errText("slideId is required");
          const design = getDesignSlide
            ? getDesignSlide(slideId)
            : listDesignSlides({ limit: 100 }).find((s) => s.id === slideId);
          if (!design) return errText(`Design "${slideId}" was not found (or has been deleted). Call list_designs to see valid slideIds.`);
          const waitForReadyMs = input.waitForReady === false ? 0 : 25_000;
          const opened = await bridge.openDesign(user.id, {
            slideId: design.id,
            title: design.title,
            waitForReadyMs,
            canNavigateTab: (activeSlideId) => !hasOpenPreview(activeSlideId),
          });
          return okJson(opened);
        }

        case "list_active_tabs": {
          const tabs = bridge.listTabs(user.id);
          const hubTabs = typeof bridge.listHubTabCount === "function" ? bridge.listHubTabCount(user.id) : 0;
          return okJson({ tabs, hubTabs });
        }

        case "save_design_version": {
          const description = typeof input.description === "string" ? input.description.trim() : "";
          if (!description) return errText("description is required");
          let slideId = cleanSlideId(input.slideId);
          if (!slideId) {
            const def = bridge.resolveDefaultSlideId(user.id);
            slideId = def.slideId;
          }
          if (hasOpenPreview(slideId)) {
            return errText("Cannot save version while an AI Chat preview is open on this design. Ask the user to Apply or Discard the preview first.");
          }
          const saved = await saveDesignVersion({ slideId, description: description.slice(0, 300), user });
          if (saved?.error) return errText(saved.error);
          return okJson({ slideId, version: saved.version, url: designUrl(slideId) });
        }

        case "get_design_context": {
          const slideId = cleanSlideId(input.slideId);
          const maxShapes = Number.isInteger(input.maxShapes) ? input.maxShapes : 500;
          const res = await bridge.request(user.id, { slideId, action: "mcp-context", payload: { maxShapes } });
          return okJson({ slideId: res.slideId, title: res.title, ...res.data });
        }

        case "get_selection": {
          const slideId = cleanSlideId(input.slideId);
          const res = await bridge.request(user.id, { slideId, action: "mcp-selection", payload: {} });
          return okJson({ slideId: res.slideId, title: res.title, ...res.data });
        }

        case "export_design_screenshot": {
          const slideId = cleanSlideId(input.slideId);
          const shapeId = typeof input.shapeId === "string" && input.shapeId.trim() ? input.shapeId.trim() : undefined;
          const scale = typeof input.scale === "number" && Number.isFinite(input.scale) ? input.scale : 1;
          const res = await bridge.request(user.id, {
            slideId,
            action: "mcp-export-png",
            payload: { shapeId, scale },
            timeoutMs: EXPORT_TIMEOUT_MS,
          });
          const { base64, ...meta } = res.data || {};
          if (!base64) return errText("Screenshot export returned no image data");
          return {
            content: [
              { type: "image", data: base64, mimeType: "image/png" },
              { type: "text", text: JSON.stringify({ slideId: res.slideId, title: res.title, ...meta }) },
            ],
          };
        }

        case "apply_design_changes": {
          const requestedSlideId = cleanSlideId(input.slideId);
          // Read live summary first (also validates tab connection and resolves default slideId).
          const ctx = await bridge.request(user.id, {
            slideId: requestedSlideId,
            action: "mcp-context",
            payload: { maxShapes: 2000 },
            serialize: true,
          });
          const targetSlideId = ctx.slideId;
          if (hasOpenPreview(targetSlideId)) {
            return errText(`Design "${ctx.title}" (${targetSlideId}) has an unapplied AI Chat preview open. Ask the user to Apply or Discard it before making MCP edits.`);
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
            imageIds: knownImages.map((img) => img.id),
          });
          if (validated.error) {
            return errText(`Invalid design changes: ${validated.error}${validated.dropped?.length ? ` (${validated.dropped.join("; ")})` : ""}`);
          }

          const changes = { add: validated.add, update: validated.update, delete: validated.delete };
          if (!changes.add.length && !changes.update.length && !changes.delete.length) {
            return okJson({
              slideId: targetSlideId,
              title: ctx.title,
              addedIds: {},
              updatedIds: [],
              deletedIds: [],
              warnings: validated.dropped || [],
              note: "No valid changes to apply.",
            });
          }

          // Load any referenced images as base64 so the plugin can upload them into Penpot.
          const media = {};
          for (const entry of changes.add) {
            if (entry.type === "image" && entry.imageId && !media[entry.imageId]) {
              const pic = readSlideImageBase64(targetSlideId, entry.imageId);
              if (!pic) return errText(`Image "${entry.imageId}" was not found for this design. Import it first with import_image_from_url.`);
              media[entry.imageId] = pic;
            }
          }

          const warnings = reviewDesignProposal(preSummary, changes, validated.dropped || []);

          const applied = await bridge.request(user.id, {
            slideId: targetSlideId,
            action: "mcp-apply",
            payload: { changes, media },
            serialize: true,
          });
          const resultData = applied.data || {};
          const skipped = Array.isArray(resultData.skipped) ? resultData.skipped : [];
          const unmoved = Array.isArray(resultData.unmoved) ? resultData.unmoved : [];
          const allWarnings = [
            ...warnings,
            ...skipped.map((id) => `Skipped stale shape "${id}" (changed on canvas before apply)`),
            ...unmoved.map((id) => `Penpot could not move "${id}" out of its board to the page root`),
          ];
          return okJson({
            slideId: targetSlideId,
            title: ctx.title,
            addedIds: resultData.created || {},
            updatedIds: changes.update.map((u) => u.id).filter((id) => !skipped.includes(id)),
            deletedIds: changes.delete.filter((id) => !skipped.includes(id)),
            warnings: allWarnings,
          });
        }

        case "import_image_from_url": {
          const url = typeof input.url === "string" ? input.url.trim() : "";
          if (!url) return errText("url is required");
          let slideId = cleanSlideId(input.slideId);
          if (!slideId) {
            const def = bridge.resolveDefaultSlideId(user.id);
            slideId = def.slideId;
          }
          const fetched = await fetchImpl(url, { maxBytes: MAX_IMPORT_BYTES, timeoutMs: 10_000, maxRedirects: 3 });
          if (fetched.status < 200 || fetched.status >= 300) {
            return errText(`Could not fetch image: HTTP ${fetched.status}`);
          }
          const info = imageInfo(fetched.bytes);
          if (!info) {
            return errText("Unsupported image format: only PNG, JPEG, WebP, and GIF are supported (SVG cannot be imported).");
          }
          let fallbackName = "web-image";
          try {
            const seg = new URL(fetched.url).pathname.split("/").pop();
            if (seg) fallbackName = decodeURIComponent(seg).slice(0, 80);
          } catch {}
          const name = (typeof input.name === "string" && input.name.trim() ? input.name.trim() : fallbackName).slice(0, 100);
          const stored = storeSlideImage(slideId, user.id, fetched.bytes, info, name);
          if (!stored) return errText(`Could not store image for design "${slideId}" (design not found)`);
          return okJson({
            slideId,
            imageId: stored.id,
            name: stored.name,
            width: stored.width,
            height: stored.height,
            mime: info.mime,
          });
        }

        case "switch_page": {
          const slideId = cleanSlideId(input.slideId);
          const pageId = typeof input.pageId === "string" ? input.pageId.trim() : "";
          if (!pageId) return errText("pageId is required");
          const res = await bridge.request(user.id, {
            slideId,
            action: "mcp-switch-page",
            payload: { pageId },
            serialize: true,
          });
          return okJson({ slideId: res.slideId, title: res.title, ...res.data });
        }

        default:
          return { unknownTool: true };
      }
    },
  };
}
