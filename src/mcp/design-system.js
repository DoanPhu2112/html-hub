// SQLite-backed Design System store for Penpot MCP: design tokens (color, typography, spacing,
// borderRadius, shadow), themes, and published shared libraries, paired with native Penpot library sync.
import crypto from "node:crypto";

export const TOKEN_CATEGORIES = Object.freeze([
  "color",
  "typography",
  "spacing",
  "borderRadius",
  "shadow",
]);

export function initDesignSystemSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_design_tokens (
      id TEXT PRIMARY KEY,
      slide_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      theme TEXT NOT NULL DEFAULT 'default',
      category TEXT NOT NULL CHECK(category IN ('color','typography','spacing','borderRadius','shadow')),
      name TEXT NOT NULL,
      value_json TEXT NOT NULL,
      description TEXT,
      penpot_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_tokens_unique
      ON mcp_design_tokens(slide_id, theme, category, name);
    CREATE INDEX IF NOT EXISTS idx_mcp_tokens_slide
      ON mcp_design_tokens(slide_id, theme);

    CREATE TABLE IF NOT EXISTS mcp_shared_libraries (
      library_id TEXT PRIMARY KEY,
      slide_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      snapshot_json TEXT NOT NULL,
      published_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_libraries_slide
      ON mcp_shared_libraries(slide_id, published_at DESC);
  `);
}

function parseJson(raw, fallback = null) {
  if (!raw || typeof raw !== "string") return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function formatToken(row) {
  if (!row) return null;
  return {
    id: row.id,
    slideId: row.slide_id,
    theme: row.theme,
    category: row.category,
    name: row.name,
    value: parseJson(row.value_json, row.value_json),
    ...(row.description ? { description: row.description } : {}),
    ...(row.penpot_id ? { penpotId: row.penpot_id } : {}),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/**
 * @param {{ db: import("bun:sqlite").Database, now?: () => number }} options
 */
export function createDesignSystemStore({ db, now = Date.now }) {
  initDesignSystemSchema(db);

  return {
    getTokens(slideId, { theme = null, category = null } = {}) {
      const clauses = ["slide_id = $slideId"];
      const params = { $slideId: slideId };
      if (theme) {
        clauses.push("theme = $theme");
        params.$theme = theme;
      }
      if (category && TOKEN_CATEGORIES.includes(category)) {
        clauses.push("category = $category");
        params.$category = category;
      }
      const rows = db.query(`
        SELECT * FROM mcp_design_tokens
        WHERE ${clauses.join(" AND ")}
        ORDER BY theme ASC, category ASC, name ASC
      `).all(params);

      const tokens = rows.map(formatToken);
      const themes = [...new Set(
        db.query("SELECT DISTINCT theme FROM mcp_design_tokens WHERE slide_id = $slideId ORDER BY theme ASC")
          .all({ $slideId: slideId })
          .map((r) => r.theme),
      )];
      return { slideId, themes: themes.length ? themes : ["default"], tokens };
    },

    upsertTokens(slideId, userId, items, { theme: defaultTheme = "default", mode = "create" } = {}) {
      const ts = now();
      const created = [];
      const updated = [];
      const errors = [];

      for (const raw of Array.isArray(items) ? items : []) {
        const category = typeof raw?.category === "string" ? raw.category.trim() : "";
        const name = typeof raw?.name === "string" ? raw.name.trim().slice(0, 120) : "";
        const theme = (typeof raw?.theme === "string" && raw.theme.trim() ? raw.theme.trim() : defaultTheme).slice(0, 64);
        if (!TOKEN_CATEGORIES.includes(category)) {
          errors.push({ name: name || "(unnamed)", error: `Invalid category "${category}"; must be one of ${TOKEN_CATEGORIES.join(", ")}` });
          continue;
        }
        if (!name) {
          errors.push({ category, error: "Token name is required" });
          continue;
        }
        if (raw.value === undefined || raw.value === null) {
          errors.push({ name, error: "Token value is required" });
          continue;
        }

        const valueJson = JSON.stringify(raw.value);
        const description = typeof raw.description === "string" ? raw.description.trim().slice(0, 300) : null;
        const penpotId = typeof raw.penpotId === "string" && raw.penpotId.trim() ? raw.penpotId.trim() : null;

        const existing = db.query(`
          SELECT * FROM mcp_design_tokens
          WHERE slide_id = $slideId AND theme = $theme AND category = $category AND name = $name
        `).get({ $slideId: slideId, $theme: theme, $category: category, $name: name });

        if (existing) {
          db.query(`
            UPDATE mcp_design_tokens
            SET value_json = $valueJson,
                description = COALESCE($description, description),
                penpot_id = COALESCE($penpotId, penpot_id),
                updated_at = $ts
            WHERE id = $id
          `).run({ $id: existing.id, $valueJson: valueJson, $description: description, $penpotId: penpotId, $ts: ts });
          updated.push(formatToken(db.query("SELECT * FROM mcp_design_tokens WHERE id = $id").get({ $id: existing.id })));
        } else {
          if (mode === "update_only") {
            errors.push({ name, error: `Token "${name}" (${category}, theme "${theme}") was not found` });
            continue;
          }
          const id = `tok_${crypto.randomBytes(8).toString("base64url")}`;
          db.query(`
            INSERT INTO mcp_design_tokens (id, slide_id, user_id, theme, category, name, value_json, description, penpot_id, created_at, updated_at)
            VALUES ($id, $slideId, $userId, $theme, $category, $name, $valueJson, $description, $penpotId, $ts, $ts)
          `).run({
            $id: id,
            $slideId: slideId,
            $userId: String(userId),
            $theme: theme,
            $category: category,
            $name: name,
            $valueJson: valueJson,
            $description: description,
            $penpotId: penpotId,
            $ts: ts,
          });
          created.push(formatToken(db.query("SELECT * FROM mcp_design_tokens WHERE id = $id").get({ $id: id })));
        }
      }

      return { created, updated, errors };
    },

    setPenpotId(tokenId, penpotId) {
      if (!tokenId || !penpotId) return;
      db.query("UPDATE mcp_design_tokens SET penpot_id = $pid, updated_at = $ts WHERE id = $id")
        .run({ $id: tokenId, $pid: penpotId, $ts: now() });
    },

    publishLibrary(slideId, userId, { name, description = "", snapshot = {} }) {
      const ts = now();
      const latest = db.query(`
        SELECT MAX(version) AS maxVer FROM mcp_shared_libraries WHERE slide_id = $slideId
      `).get({ $slideId: slideId });
      const version = (Number(latest?.maxVer) || 0) + 1;
      const libraryId = `lib_${crypto.randomBytes(8).toString("base64url")}`;
      db.query(`
        INSERT INTO mcp_shared_libraries (library_id, slide_id, user_id, name, description, version, snapshot_json, published_at)
        VALUES ($libraryId, $slideId, $userId, $name, $description, $version, $snapshotJson, $ts)
      `).run({
        $libraryId: libraryId,
        $slideId: slideId,
        $userId: String(userId),
        $name: String(name || slideId).slice(0, 120),
        $description: String(description || "").slice(0, 400),
        $version: version,
        $snapshotJson: JSON.stringify(snapshot),
        $ts: ts,
      });
      return {
        libraryId,
        slideId,
        name: String(name || slideId).slice(0, 120),
        description: String(description || "").slice(0, 400),
        version,
        publishedAt: new Date(ts).toISOString(),
        componentCount: Array.isArray(snapshot.components) ? snapshot.components.length : 0,
        tokenCount: Array.isArray(snapshot.tokens) ? snapshot.tokens.length : 0,
      };
    },

    listPublishedLibraries(slideId = null) {
      const rows = slideId
        ? db.query("SELECT * FROM mcp_shared_libraries WHERE slide_id = $slideId ORDER BY published_at DESC LIMIT 20").all({ $slideId: slideId })
        : db.query("SELECT * FROM mcp_shared_libraries ORDER BY published_at DESC LIMIT 50").all();
      return rows.map((r) => {
        const snap = parseJson(r.snapshot_json, {});
        return {
          libraryId: r.library_id,
          slideId: r.slide_id,
          name: r.name,
          description: r.description || "",
          version: r.version,
          componentCount: Array.isArray(snap.components) ? snap.components.length : 0,
          tokenCount: Array.isArray(snap.tokens) ? snap.tokens.length : 0,
          publishedAt: new Date(r.published_at).toISOString(),
        };
      });
    },
  };
}
