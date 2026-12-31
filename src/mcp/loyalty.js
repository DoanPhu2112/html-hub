// MCP tools for the MCP LOYALTY category (src/loyalty.js). Reading is for everyone; the tools that change
// something are only listed for BAs, and the store refuses everyone else whatever the client sends.
// Each file has its own read, edit and publish tool, so an agent never has to pick a file or know an ID.
// The HTML tools run on the normal file tools (src/mcp/files.js).
import { LOYALTY_FILES } from "../loyalty.js";
import { sheetEditHelp, SheetError } from "../google-sheets.js";
import { openWorkbook, XlsxError } from "../xlsx.js";
import { MCP_ERROR_CODES, McpStructuredError, toolErrorResult } from "./errors.js";
import { FILE_TOOL_DEFINITIONS } from "./files.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
const MAX_CHANGES = 500;
const DESIGNS = ["admin", "customer"];
/** How the history tools name the files. */
const FILE_NAMES = { admin: "admin", customer: "customer", excel: "xlsx" };
const FILE_SCHEMA = { type: "string", enum: Object.keys(FILE_NAMES), description: "admin: the admin design; customer: the customer app design; excel: the Excel file" };
const EDITS_SCHEMA = FILE_TOOL_DEFINITIONS.find((tool) => tool.name === "edit_file").inputSchema.properties.edits;

const publishDefinition = (tool, label) => ({
  name: `publish_loyalty_${tool}`,
  editorOnly: true,
  description: `Publish the latest draft of the MCP LOYALTY ${label}, so that other systems and its fixed link get it. Only call this when the user asks to publish.`,
  annotations: { ...WRITES, destructiveHint: true },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["version"],
    properties: {
      version: { type: "integer", minimum: 1, description: `The draft version to publish, from read_loyalty_${tool} or edit_loyalty_${tool}; must be the latest` },
      note: { type: "string", minLength: 1, maxLength: 300, description: "Optional: what changed since the last published version, for the people and agents that read it" },
    },
  },
});

const designDefinitions = ({ tool, what: label }) => [
  {
    name: `read_loyalty_${tool}`,
    description: `Read the HTML source of the MCP LOYALTY ${label}, or find text in it with query. The first content block is metadata (version, publishedVersion, nextOffset, url), the second is the source. Long files come in parts: call again with offset = nextOffset and the same version.`,
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1, maxLength: 500, description: "Find this text and return the offset of each match instead of the source" },
        offset: { type: "integer", minimum: 0, description: "Character to start at (default 0)" },
        limit: { type: "integer", minimum: 1000, maximum: 100000, description: "Max characters to return (default 40000)" },
        version: { type: "integer", minimum: 1, description: "Version to read (default: the published one; for BAs the latest draft)" },
      },
    },
  },
  {
    name: `edit_loyalty_${tool}`,
    editorOnly: true,
    description: `Change the MCP LOYALTY ${label} (HTML) and save it as a new draft: give edits (exact text replacements, all or nothing), or content for a full rewrite. The answer has a draftUrl where BAs can view it; readers see it only after publish_loyalty_${tool}.`,
    annotations: WRITES,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["baseVersion", "description"],
      properties: {
        baseVersion: { type: "integer", minimum: 1, description: `The version returned by read_loyalty_${tool} or by your last change` },
        edits: EDITS_SCHEMA,
        content: { type: "string", minLength: 1, description: "Instead of edits: the complete new source" },
        description: { type: "string", minLength: 1, maxLength: 300, description: "Short summary of what changed, shown in the version history" },
      },
    },
  },
  publishDefinition(tool, label),
];

const DEFINITIONS = [
  ...designDefinitions({ tool: LOYALTY_FILES.admin.tool, what: "admin design" }),
  ...designDefinitions({ tool: LOYALTY_FILES.customer.tool, what: "customer app design" }),
  {
    name: "read_loyalty_excel",
    description: "Read the MCP LOYALTY Excel file: the list of sheets and the rows of one sheet (values by column letter, plus formulas and merged cells), or search all sheets with query. Long sheets come in parts: call again with startRow = nextRow and the same version, so every part belongs to one version. When the answer has googleSheetUrl, the BAs keep the file in Google Sheets: you get the Sheet as it is now, without versions.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        sheet: { type: "string", description: "Sheet name (default: the first visible sheet, or all sheets with query)" },
        range: { type: "string", description: "Optional range such as A1:F40" },
        startRow: { type: "integer", minimum: 1, description: "Row to start at (default 1)" },
        maxRows: { type: "integer", minimum: 1, maximum: 1000, description: "Max rows to return (default 200)" },
        query: { type: "string", minLength: 1, maxLength: 500, description: "Find cells containing this text instead of reading rows" },
        version: { type: "integer", minimum: 1, description: "Version to read (default: the published one; for BAs the latest draft)" },
      },
    },
  },
  {
    name: "edit_loyalty_excel",
    editorOnly: true,
    description: "Set cells in the MCP LOYALTY Excel file and save them as a new draft, all or nothing. Formatting is kept. Does not work while the file is a Google Sheet (read_loyalty_excel then returns howToEdit). The answer has a draftUrl where BAs can view it; readers see it only after publish_loyalty_excel. Adding or deleting sheets, rows and columns must be done in Excel and uploaded on the website.",
    annotations: WRITES,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["baseVersion", "changes", "description"],
      properties: {
        baseVersion: { type: "integer", minimum: 1, description: "The version returned by read_loyalty_excel or by your last change" },
        changes: {
          type: "array",
          minItems: 1,
          maxItems: MAX_CHANGES,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["sheet", "cell"],
            properties: {
              sheet: { type: "string" },
              cell: { type: "string", description: "Cell address such as B12; empty rows below the data can be filled the same way" },
              value: { type: ["string", "number", "boolean", "null"], description: "New value; null empties the cell. In a date cell, write YYYY-MM-DD" },
              formula: { type: "string", description: "Instead of value: a formula such as =SUM(B2:B9)" },
              styleFrom: { type: "string", description: "Optional: copy the formatting of this cell of the same sheet, for example the row above" },
            },
          },
        },
        description: { type: "string", minLength: 1, maxLength: 300, description: "Short summary of what changed, shown in the version history" },
      },
    },
  },
  publishDefinition("excel", "Excel file"),
  {
    name: "list_loyalty_versions",
    description: "The version history of one MCP LOYALTY file, newest first: who saved each version, when (UTC), what changed, and whether it was ever published. Works for the designs and the Excel file. Readers only get published versions.",
    annotations: READ_ONLY,
    inputSchema: { type: "object", additionalProperties: false, required: ["file"], properties: { file: FILE_SCHEMA } },
  },
  {
    name: "restore_loyalty_version",
    editorOnly: true,
    description: "Bring an old version of one MCP LOYALTY file back, exactly as it was, as a new draft. Always use this instead of rewriting the old content yourself. It does not publish; no version is lost.",
    annotations: WRITES,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["file", "version", "baseVersion"],
      properties: {
        file: FILE_SCHEMA,
        version: { type: "integer", minimum: 1, description: "The old version to bring back" },
        baseVersion: { type: "integer", minimum: 1, description: "The latest version, from list_loyalty_versions or a read tool" },
      },
    },
  },
];

export const LOYALTY_INSTRUCTIONS = [
  "MCP LOYALTY is three files that other systems read: the design of the admin site (`read_loyalty_admin_html`), the design of the customer app (`read_loyalty_customer_html`) and an Excel file (`read_loyalty_excel`). They are independent; use these tools directly, without looking for the files first.",
  "- Only BAs can change them. For everyone else they are read-only and always the published version.",
  "- For BAs, the matching `edit_loyalty_...` tool saves a draft that nobody else sees until `publish_loyalty_...`. After an edit, give the user the draftUrl to check it. Publish only when the user asks.",
  "- The Excel file can be a Google Sheet (`read_loyalty_excel` then returns googleSheetUrl). Reading works the same, but `edit_loyalty_excel` cannot change it: when a BA asks for a change, make it with your Google Sheets or Google Drive tools, as howToEdit says.",
  "- `list_loyalty_versions` shows the history of a file; `restore_loyalty_version` (BAs) brings an old version back as a new draft.",
].join("\n");

const invalid = (message, meta) => new McpStructuredError(MCP_ERROR_CODES.INVALID_PAYLOAD, message, meta);

/** @param {{ loyalty: any, fileTools: { call: Function }, readBytes: (version: number) => Uint8Array | null, fetchSheet: (sheetUrl: string) => Promise<Uint8Array>, absoluteUrl: (url: string) => string, auditLog?: any }} deps */
export function createLoyaltyTools({ loyalty, fileTools, readBytes, fetchSheet, absoluteUrl, auditLog = null }) {
  const names = new Map(DEFINITIONS.map((tool) => [tool.name, tool]));
  const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

  function fail(result, readTool) {
    if (result.status === 403) throw new McpStructuredError(MCP_ERROR_CODES.READ_ONLY, result.error);
    if (result.code === "conflict") throw new McpStructuredError(MCP_ERROR_CODES.REVISION_CONFLICT, result.error, { recommendedAction: readTool, details: { currentVersion: result.currentVersion } });
    throw invalid(result.error);
  }

  async function open(version, user) {
    const bytes = version && loyalty.canRead("xlsx", version, user) ? readBytes(version) : null;
    if (!bytes) throw new McpStructuredError(MCP_ERROR_CODES.FILE_NOT_FOUND, version ? `Version ${version} of the Excel file was not found or is not published` : "The Excel file has not been published yet");
    return await openWorkbook(bytes);
  }

  async function openSheet(sheet) {
    try {
      return await openWorkbook(await fetchSheet(sheet.url));
    } catch (error) {
      if (!(error instanceof SheetError)) throw error;
      throw new McpStructuredError(MCP_ERROR_CODES.ASSET_FETCH_FAILED, `${error.message} The Sheet: ${sheet.url}`, { retryable: true });
    }
  }

  /** Runs a normal file tool on one of the designs; its answers then name the tools of this file. */
  async function html(kind, tool, args, user, meta) {
    const result = await fileTools.call(tool, { ...args, fileId: LOYALTY_FILES[kind].id }, user, meta);
    const [head, ...rest] = result.content;
    const data = JSON.parse(head.text);
    if (data.error?.recommendedAction) data.error.recommendedAction = `read_loyalty_${LOYALTY_FILES[kind].tool}`;
    return { ...result, content: [{ ...head, text: JSON.stringify(data) }, ...rest] };
  }

  function kindNamed(name) {
    if (!Object.hasOwn(FILE_NAMES, name ?? "")) throw invalid(`file must be one of: ${Object.keys(FILE_NAMES).join(", ")}`);
    return FILE_NAMES[name];
  }
  /** Where a BA can look at a version in the browser. */
  const viewUrl = (kind, version, user) => `${absoluteUrl(loyalty.state(user).files[kind].url)}?version=${version}${kind === "xlsx" ? "&view=1" : ""}`;

  function publish(kind, input, user) {
    const result = loyalty.publish(kind, { version: input.version, note: input.note, user });
    if (result.error) fail(result, `read_loyalty_${LOYALTY_FILES[kind].tool}`);
    return result;
  }

  const designHandlers = (kind) => ({
    async [`read_loyalty_${LOYALTY_FILES[kind].tool}`](input, user, meta) {
      if (!loyalty.defaultVersion(kind, user)) throw new McpStructuredError(MCP_ERROR_CODES.FILE_NOT_FOUND, `The ${LOYALTY_FILES[kind].label} has not been published yet`);
      return input.query === undefined
        ? await html(kind, "read_file", { offset: input.offset, limit: input.limit, version: input.version }, user, meta)
        : await html(kind, "search_file", { query: input.query }, user, meta);
    },

    async [`edit_loyalty_${LOYALTY_FILES[kind].tool}`](input, user, meta) {
      if (!loyalty.defaultVersion(kind, user)) throw invalid(`There is no ${LOYALTY_FILES[kind].label} yet. A BA uploads the first one on the website.`);
      if ((input.edits === undefined) === (input.content === undefined)) throw invalid("Give either edits or content");
      const { baseVersion, description } = input;
      return input.edits
        ? await html(kind, "edit_file", { baseVersion, description, edits: input.edits }, user, meta)
        : await html(kind, "replace_file", { baseVersion, description, content: input.content }, user, meta);
    },
  });

  const handlers = {
    ...Object.assign({}, ...DESIGNS.map(designHandlers)),

    async read_loyalty_excel(input, user) {
      for (const [name, max] of [["version", Infinity], ["startRow", Infinity], ["maxRows", 1000]]) {
        if (input[name] !== undefined && (!Number.isInteger(input[name]) || input[name] < 1 || input[name] > max)) throw invalid(`${name} is not valid`);
      }
      const sheet = input.version === undefined ? loyalty.googleSheet("xlsx") : null;
      const version = input.version ?? loyalty.defaultVersion("xlsx", user);
      const workbook = sheet ? await openSheet(sheet) : await open(version, user);
      const head = {
        ...(sheet ? { googleSheetUrl: sheet.url, ...(loyalty.isEditor(user) ? { howToEdit: sheetEditHelp(sheet.url) } : {}) } : { version, publishedVersion: loyalty.publishedVersion("xlsx") }),
        url: absoluteUrl(loyalty.state(user).files.xlsx.url), sheets: workbook.sheets(),
      };
      if (input.query !== undefined) {
        if (typeof input.query !== "string" || !input.query.trim() || input.query.length > 500) throw invalid("query must be 1 to 500 characters");
        return { ...head, ...workbook.search(input.query.trim(), input.sheet) };
      }
      return { ...head, ...workbook.read({ sheet: input.sheet, range: input.range, startRow: input.startRow, maxRows: input.maxRows }) };
    },

    async edit_loyalty_excel(input, user) {
      if (!Array.isArray(input.changes) || !input.changes.length || input.changes.length > MAX_CHANGES) throw invalid(`changes must list 1 to ${MAX_CHANGES} cells`);
      if (input.changes.some((change) => typeof change?.sheet !== "string" || !change.sheet)) throw invalid("every change needs a sheet name");
      const sheet = loyalty.googleSheet("xlsx");
      if (sheet) throw new McpStructuredError(MCP_ERROR_CODES.READ_ONLY, `Nothing was changed. ${sheetEditHelp(sheet.url)}`);
      const latest = loyalty.defaultVersion("xlsx", user);
      if (!latest) throw invalid("There is no Excel file yet. A BA uploads the first one on the website.");
      if (!Number.isInteger(input.baseVersion) || input.baseVersion < 1) throw invalid("baseVersion is required (the version returned by read_loyalty_excel)");
      // An outdated base is refused by save(); editing it first would only hide the conflict behind other errors.
      const workbook = input.baseVersion === latest ? await open(latest, user) : null;
      const { pendingFormulas } = workbook ? await workbook.edit(input.changes) : { pendingFormulas: 0 };
      const bytes = workbook ? await workbook.toBytes() : readBytes(latest);
      const result = await loyalty.save("xlsx", { bytes, baseVersion: input.baseVersion, description: input.description, user });
      if (result.error) fail(result, "read_loyalty_excel");
      return {
        ...result, draft: true, draftUrl: viewUrl("xlsx", result.version, user), next: "Readers still see the published version. Use publish_loyalty_excel when the user asks to publish.",
        ...(pendingFormulas ? { warning: `The results of ${pendingFormulas} formula cell(s) are empty until the file is opened and saved in Excel, then uploaded. Excel itself recalculates them when it opens the file.` } : {}),
      };
    },

    list_loyalty_versions(input, user) {
      const kind = kindNamed(input.file);
      return {
        file: input.file, publishedVersion: loyalty.publishedVersion(kind),
        versions: loyalty.versions(kind, user).map(({ version, description, authorName, createdAt, published }) => ({ version, description, authorName, createdAt, published })),
      };
    },

    async restore_loyalty_version(input, user) {
      const kind = kindNamed(input.file);
      const result = await loyalty.restore(kind, { version: input.version, baseVersion: input.baseVersion, user });
      if (result.error) fail(result, "list_loyalty_versions");
      return {
        ...result, draft: true, draftUrl: viewUrl(kind, result.version, user),
        next: `Readers still see the published version. Use publish_loyalty_${LOYALTY_FILES[kind].tool} when the user asks to publish.`,
      };
    },

    ...Object.fromEntries(Object.entries(LOYALTY_FILES).map(([kind, { tool }]) => [`publish_loyalty_${tool}`, (input, user) => publish(kind, input, user)])),
  };

  return {
    listDefinitions(user) {
      const editor = loyalty.isEditor(user);
      return DEFINITIONS.filter((tool) => editor || !tool.editorOnly).map(({ editorOnly, ...tool }) => tool);
    },
    has: (name) => names.has(name),
    async call(name, args, user, meta = {}) {
      const input = args && typeof args === "object" ? args : {};
      const audit = (outcome, summary) => {
        if (names.get(name).editorOnly) auditLog?.record({ userId: user.id, tool: name, slideId: "mcp-loyalty", correlationId: meta.correlationId, outcome, summary });
      };
      try {
        if (names.get(name).editorOnly && !loyalty.isEditor(user)) throw new McpStructuredError(MCP_ERROR_CODES.READ_ONLY, "Only BAs can change the MCP LOYALTY files. You can read them.");
        const data = await handlers[name](input, user, meta);
        if (data.content) return data; // from the file tools, which keep their own audit log
        audit("ok", { fileId: data.fileId, version: data.version ?? data.published?.version });
        return ok(data);
      } catch (error) {
        const known = error instanceof XlsxError ? invalid(error.message) : error;
        audit("error", { code: known?.code || "INTERNAL_ERROR" });
        if (known instanceof McpStructuredError) return toolErrorResult(known, { correlationId: meta.correlationId });
        console.error(error);
        return toolErrorResult(new McpStructuredError(MCP_ERROR_CODES.INTERNAL_ERROR, "The hub could not complete this operation"), { correlationId: meta.correlationId });
      }
    },
  };
}
