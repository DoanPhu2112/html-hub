// The MCP LOYALTY category: two HTML designs (admin, customer app) and one .xlsx file that other systems read
// through MCP or a fixed link.
// BAs (users.json: "loyaltyEditor": true) save drafts; everyone else only ever sees what was published.
// The files are independent: each has its own drafts, versions and publishing.
// The Excel file can instead be a Google Sheet: then the same fixed link and MCP tool give the Sheet as it is now,
// without drafts, until a BA disconnects it.
import { openWorkbook, XlsxError } from "./xlsx.js";

export const LOYALTY_CATEGORY = Object.freeze({
  id: "mcp-loyalty",
  name: "MCP LOYALTY",
  description: "The admin design, the customer app design and one Excel file that other systems read through MCP. BAs edit a draft, then publish.",
});
const OLD_DESCRIPTION = "One HTML and one Excel file that other systems read through MCP. BAs edit a draft, then publish.";
/** File ids are fixed, and links are built from them: neither ever changes. */
export const LOYALTY_FILES = Object.freeze({
  admin: { id: "mcp-loyalty-admin", extension: ".html", label: "Admin design", title: "MCP Loyalty - Admin design", baseName: "mcp-loyalty-admin", tool: "admin_html" },
  customer: { id: "mcp-loyalty-customer", extension: ".html", label: "Customer app design", title: "MCP Loyalty - Customer app design", baseName: "mcp-loyalty-customer", tool: "customer_html" },
  xlsx: { id: "mcp-loyalty-xlsx", extension: ".xlsx", label: "Excel", title: "MCP Loyalty - Excel", baseName: "mcp-loyalty", tool: "excel" },
});
/** The single HTML file from before there were two designs. Its link keeps working; it takes no more changes. */
const RETIRED = Object.freeze({ html: { id: "mcp-loyalty-html" } });
const ALL_FILES = { ...LOYALTY_FILES, ...RETIRED };
const NOTE_MAX = 300;
const KINDS = Object.keys(LOYALTY_FILES);
const kindOf = (fileId) => Object.keys(ALL_FILES).find((kind) => ALL_FILES[kind].id === fileId) ?? null;

export const isLoyaltyFile = (fileId) => kindOf(fileId) !== null;
export const isRetiredLoyaltyFile = (fileId) => kindOf(fileId) in RETIRED;

/** The label of the other file that a name such as "mcp-loyalty-admin-v3.html" belongs to, or null. */
export function otherLoyaltyFile(kind, fileName) {
  const name = String(fileName || "").toLowerCase();
  const other = KINDS.find((item) => item !== kind && LOYALTY_FILES[item].extension === LOYALTY_FILES[kind].extension && name.startsWith(LOYALTY_FILES[item].baseName));
  return other ? LOYALTY_FILES[other].label : null;
}

export function initLoyaltySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS loyalty_publications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slide_id TEXT NOT NULL REFERENCES slides(id),
      version INTEGER NOT NULL,
      note TEXT NOT NULL,
      author_user_id INTEGER NOT NULL REFERENCES users(id),
      published_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    -- The Google Sheet used instead of the uploaded Excel file. The newest row counts; NULL: disconnected.
    CREATE TABLE IF NOT EXISTS loyalty_sheets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT,
      author_user_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

/** The category always exists; its files' links must keep working. */
export function ensureLoyaltyCategory(db) {
  db.query(`
    INSERT INTO categories (id, name, description, sort_order, active, updated_at)
    VALUES ($id, $name, $description, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM categories), 1, CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET active = 1, description = CASE WHEN description = $old THEN excluded.description ELSE description END
  `).run({ $id: LOYALTY_CATEGORY.id, $name: LOYALTY_CATEGORY.name, $description: LOYALTY_CATEGORY.description, $old: OLD_DESCRIPTION });
}

/**
 * Results are { ...data } or { error, status, ...details }.
 * @param {{ db: any, fileUrl: (id: string) => string, createFile: Function, saveVersion: Function,
 *   readVersion: Function, listVersions: Function, maxBytes: number }} deps
 */
export function createLoyaltyStore({ db, fileUrl, createFile, saveVersion, readVersion, listVersions, maxBytes }) {
  const isEditor = (user) => Boolean(user && db.query("SELECT 1 FROM users WHERE id = $id AND active = 1 AND loyalty_editor = 1").get({ $id: user.id }));
  const published = (kind) => db.query(`
    SELECT p.version, p.note, p.published_at AS publishedAt, u.name AS authorName
    FROM loyalty_publications p JOIN users u ON u.id = p.author_user_id WHERE p.slide_id = $id ORDER BY p.id DESC LIMIT 1
  `).get({ $id: ALL_FILES[kind].id }) ?? null;

  /** The connected Google Sheet: { url, authorName, connectedAt }, or null. Only the Excel file can have one. */
  function googleSheet(kind) {
    if (kind !== "xlsx") return null;
    const row = db.query(`
      SELECT s.url, u.name AS authorName, s.created_at AS connectedAt
      FROM loyalty_sheets s JOIN users u ON u.id = s.author_user_id ORDER BY s.id DESC LIMIT 1
    `).get();
    return row?.url ? row : null;
  }
  const sheetInUse = (sheet) => ({ error: `The Excel file is a Google Sheet now, so change it there: ${sheet.url}. To upload or publish versions again, a BA disconnects the Sheet on the hub first.`, status: 409, code: "google_sheet" });

  /** The newest saved version, or 0 when the file was never uploaded. */
  function draftVersion(kind) {
    const row = db.query("SELECT COALESCE(current_version, 1) AS version FROM slides WHERE id = $id AND deleted_at IS NULL").get({ $id: ALL_FILES[kind].id });
    return row?.version ?? 0;
  }
  const publishedVersion = (kind) => published(kind)?.version ?? null;
  const wasPublished = (kind, version) => Boolean(db.query("SELECT 1 FROM loyalty_publications WHERE slide_id = $id AND version = $version LIMIT 1").get({ $id: ALL_FILES[kind].id, $version: version }));
  const refused = { error: "Only BAs can change the MCP LOYALTY files. You can read them.", status: 403 };

  function conflict(kind, baseVersion) {
    const current = draftVersion(kind);
    const latest = current ? listVersions(ALL_FILES[kind].id)[0] : null;
    return {
      error: latest
        ? `Nothing was saved: v${current} is newer than the version your change is based on (v${baseVersion}). ${latest.authorName} saved it: "${latest.description}". Get v${current}, redo your change on it, then save again.`
        : "Nothing was saved: this file has not been uploaded yet",
      status: 409, code: "conflict", currentVersion: current,
    };
  }

  /** Notes are optional: people are not asked for one, agents may give one. */
  function checkNote(value, what, fallback) {
    const note = (typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "") || fallback;
    if (note.length > NOTE_MAX) return { error: `${what} must be at most ${NOTE_MAX} characters`, status: 400 };
    return { note };
  }

  async function checkContent(kind, bytes) {
    if (!bytes.byteLength) return "The file is empty";
    if (bytes.byteLength > maxBytes) return `The file is too large (limit ${Math.floor(maxBytes / 1024 / 1024)} MB)`;
    if (kind !== "xlsx") {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim() ? null : "The file is empty";
      } catch {
        return "The HTML file must be saved as UTF-8";
      }
    }
    try {
      await openWorkbook(bytes);
      return null;
    } catch (error) {
      if (error instanceof XlsxError) return error.message;
      throw error;
    }
  }

  /** Saves a draft based on baseVersion (0: first upload). */
  async function save(kind, { bytes, baseVersion, description, user, eventType = "version_saved" }) {
    if (!isEditor(user)) return refused;
    if (googleSheet(kind)) return sheetInUse(googleSheet(kind));
    if (!Number.isInteger(baseVersion) || baseVersion < 0) return { error: "baseVersion is required", status: 400 };
    const { note, ...invalid } = checkNote(description, "A description of the change", "New version");
    if (invalid.error) return invalid;
    const problem = await checkContent(kind, bytes);
    if (problem) return { error: problem, status: 400 };
    // Synchronous from here: nothing else can save between this check and the write.
    if (googleSheet(kind)) return sheetInUse(googleSheet(kind));
    if (baseVersion !== draftVersion(kind)) return conflict(kind, baseVersion);
    const file = LOYALTY_FILES[kind];
    if (baseVersion === 0) {
      createFile({ slideId: file.id, title: file.title, categoryId: LOYALTY_CATEGORY.id, content: bytes, fileName: `${file.baseName}${file.extension}`, extension: file.extension, tags: [], user });
      return { fileId: file.id, version: 1 };
    }
    const result = saveVersion({ fileId: file.id, content: bytes, baseVersion, description: note, user, eventType });
    if (result.conflict) return conflict(kind, baseVersion);
    if (result.error) return { error: result.error, status: 500 };
    return { fileId: file.id, ...result };
  }

  return {
    isEditor,
    kindOf,
    save,
    googleSheet,

    /** Uses this Google Sheet (a clean link from parseSheetUrl) as the Excel file; null goes back to the published version. */
    connectSheet(url, user) {
      if (!isEditor(user)) return refused;
      if ((googleSheet("xlsx")?.url ?? null) !== url) db.query("INSERT INTO loyalty_sheets (url, author_user_id) VALUES ($url, $author)").run({ $url: url, $author: user.id });
      return { googleSheet: googleSheet("xlsx") };
    },

    async restore(kind, { version, baseVersion, user }) {
      if (!isEditor(user)) return refused;
      const bytes = Number.isInteger(version) && version > 0 ? readVersion(ALL_FILES[kind].id, version) : null;
      if (!bytes) return { error: "Version not found", status: 404 };
      return await save(kind, { bytes, baseVersion, description: `Restored v${version}`, user, eventType: "version_restored" });
    },

    /** The version is named so that nobody publishes a draft that someone else saved a moment ago. */
    publish(kind, { version, note: rawNote, user }) {
      if (!isEditor(user)) return refused;
      if (googleSheet(kind)) return sheetInUse(googleSheet(kind));
      const { note, ...invalid } = checkNote(rawNote, "A note about what changed", "");
      if (invalid.error) return invalid;
      return db.transaction(() => {
        const current = draftVersion(kind);
        if (!current) return { error: "There is nothing to publish yet", status: 409 };
        if (version !== current) return { error: `Nothing was published: the latest draft is v${current}. Check it, then publish again.`, status: 409, code: "conflict", currentVersion: current };
        if (publishedVersion(kind) === current) return { error: `v${current} is already published`, status: 409, code: "no_changes" };
        db.query("INSERT INTO loyalty_publications (slide_id, version, note, author_user_id) VALUES ($id, $version, $note, $author)")
          .run({ $id: ALL_FILES[kind].id, $version: current, $note: note, $author: user.id });
        return { fileId: ALL_FILES[kind].id, published: published(kind) };
      })();
    },

    /** What this user gets when no version is asked for: a BA the draft, others the published one (null: none). */
    defaultVersion: (kind, user) => (isEditor(user) ? draftVersion(kind) || null : publishedVersion(kind)),
    publishedVersion,
    canRead: (kind, version, user) => isEditor(user) || wasPublished(kind, version),
    versions(kind, user) {
      if (!draftVersion(kind)) return [];
      const editor = isEditor(user);
      return listVersions(ALL_FILES[kind].id).map((item) => ({ ...item, published: wasPublished(kind, item.version) })).filter((item) => editor || item.published);
    },

    state(user) {
      const canEdit = isEditor(user);
      return {
        canEdit,
        hasEditors: Boolean(db.query("SELECT 1 FROM users WHERE loyalty_editor = 1 AND active = 1 LIMIT 1").get()),
        files: Object.fromEntries(KINDS.map((kind) => {
          const { id, title, label, extension } = LOYALTY_FILES[kind];
          const draft = canEdit ? draftVersion(kind) : 0;
          return [kind, {
            fileId: id, title, label, extension, url: fileUrl(id), publishedVersion: publishedVersion(kind), published: published(kind),
            googleSheet: googleSheet(kind),
            ...(canEdit ? { draftVersion: draft || null, draft: draft ? listVersions(id)[0] : null } : {}),
          }];
        })),
      };
    },
  };
}
