// MCP UI Design Skills registry:
// - Loads curated built-in Markdown skills from src/mcp/skills/*.md
// - Persists team custom skills & built-in overrides in SQLite (`mcp_ui_skills`)
// - Feeds MCP initialize.instructions, prompts/list, prompts/get, resources/list, resources/read,
//   and the `list_ui_skills` / `get_ui_skill` tools for full Claude + ChatGPT + Cursor compatibility.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const BUILTIN_DIR = path.join(import.meta.dir, "skills");
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const ALLOWED_CATEGORIES = new Set(["brand", "domain", "layout", "system", "review"]);
export const MAX_SKILL_CONTENT_BYTES = 100 * 1024;

export function normalizeSkillSlug(input) {
  return String(input || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
}

/** Parses simple YAML-like frontmatter (`--- ... ---`) from a Markdown skill file. */
export function parseSkillMarkdown(raw, fallbackSlug = "") {
  const text = String(raw || "").replace(/^\uFEFF/, "");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const meta = {};
  let body = text.trim();
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      meta[key] = val;
    }
    body = match[2].trim();
  }
  const slug = normalizeSkillSlug(meta.slug || fallbackSlug);
  const name = (meta.name || slug || "UI Skill").trim();
  const description = (meta.description || "").trim();
  const category = ALLOWED_CATEGORIES.has(String(meta.category || "").toLowerCase())
    ? String(meta.category).toLowerCase()
    : "brand";
  const tags = meta.tags
    ? String(meta.tags).split(",").map((t) => t.trim().toLowerCase()).filter(Boolean)
    : [];
  const alwaysApply = ["1", "true", "yes"].includes(String(meta.alwaysApply || "").toLowerCase());
  return { slug, name, description, category, tags, alwaysApply, content: body };
}

let cachedBuiltins = null;

export function loadBuiltinSkills(dir = BUILTIN_DIR) {
  if (dir === BUILTIN_DIR && cachedBuiltins) return cachedBuiltins;
  const list = [];
  if (existsSync(dir)) {
    const files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    for (const file of files) {
      const raw = readFileSync(path.join(dir, file), "utf8");
      const fallbackSlug = file.replace(/\.md$/i, "");
      const parsed = parseSkillMarkdown(raw, fallbackSlug);
      if (!parsed.slug || !parsed.content) continue;
      list.push({
        ...parsed,
        enabled: true,
        isBuiltin: true,
        isOverridden: false,
        source: "builtin",
      });
    }
  }
  if (dir === BUILTIN_DIR) cachedBuiltins = list;
  return list;
}

export function initMcpSkillsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_ui_skills (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'brand',
      tags TEXT NOT NULL DEFAULT '[]',
      content TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      always_apply INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      updated_by TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

function normalizeTags(tags) {
  if (Array.isArray(tags)) {
    return [...new Set(tags.map((t) => String(t || "").trim().toLowerCase()).filter(Boolean))].slice(0, 20);
  }
  if (typeof tags === "string") {
    return [...new Set(tags.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 20);
  }
  return [];
}

function rowToCustom(row) {
  let tags = [];
  try { tags = JSON.parse(row.tags || "[]"); } catch {}
  return {
    slug: row.slug,
    name: row.name,
    description: row.description || "",
    category: ALLOWED_CATEGORIES.has(row.category) ? row.category : "brand",
    tags: Array.isArray(tags) ? tags : [],
    content: row.content || "",
    enabled: Boolean(row.enabled),
    alwaysApply: Boolean(row.always_apply),
    createdBy: row.created_by || null,
    updatedBy: row.updated_by || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

/**
 * Creates the MCP UI Skills store backed by built-in Markdown files + SQLite custom skills.
 * @param {{ db?: import("bun:sqlite").Database | null, builtinDir?: string }} options
 */
export function createMcpSkillsStore({ db = null, builtinDir = BUILTIN_DIR } = {}) {
  if (db) initMcpSkillsSchema(db);
  const builtins = loadBuiltinSkills(builtinDir);
  const builtinBySlug = new Map(builtins.map((s) => [s.slug, s]));

  function readDbRows() {
    if (!db) return new Map();
    const rows = db.query("SELECT * FROM mcp_ui_skills ORDER BY slug ASC").all();
    return new Map(rows.map((r) => [r.slug, rowToCustom(r)]));
  }

  function listAll({ includeDisabled = true, category = null, query = null } = {}) {
    const dbMap = readDbRows();
    const merged = [];

    // 1) Built-in skills (with any DB overrides merged)
    for (const base of builtins) {
      const ov = dbMap.get(base.slug);
      if (ov) {
        merged.push({
          ...base,
          ...ov,
          isBuiltin: true,
          isOverridden: true,
          source: "builtin-override",
        });
      } else {
        merged.push({
          ...base,
          createdBy: null,
          updatedBy: null,
          createdAt: null,
          updatedAt: null,
        });
      }
    }

    // 2) Pure custom skills
    for (const [slug, custom] of dbMap.entries()) {
      if (builtinBySlug.has(slug)) continue;
      merged.push({
        ...custom,
        isBuiltin: false,
        isOverridden: false,
        source: "custom",
      });
    }

    // Sort: alwaysApply first, then custom brand skills, then built-in order
    merged.sort((a, b) => {
      if (a.alwaysApply !== b.alwaysApply) return a.alwaysApply ? -1 : 1;
      if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

    const cat = category ? String(category).trim().toLowerCase() : null;
    const q = query ? String(query).trim().toLowerCase() : null;
    return merged.filter((s) => {
      if (!includeDisabled && !s.enabled) return false;
      if (cat && s.category !== cat) return false;
      if (q) {
        const hay = `${s.slug} ${s.name} ${s.description} ${(s.tags || []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function getBySlug(slug, { includeDisabled = false } = {}) {
    const clean = normalizeSkillSlug(slug);
    if (!clean) return null;
    const all = listAll({ includeDisabled });
    return all.find((s) => s.slug === clean) || null;
  }

  function upsert(input, actorName = null) {
    if (!db) throw new Error("Skills database is not available");
    const slug = normalizeSkillSlug(input?.slug || input?.name);
    if (!slug || !SLUG_RE.test(slug)) {
      throw new Error("Invalid skill slug (use 2-64 lowercase letters, digits, and hyphens)");
    }
    const existingBuiltin = builtinBySlug.get(slug) || null;
    const existingRow = db.query("SELECT * FROM mcp_ui_skills WHERE slug = $slug").get({ $slug: slug });

    const name = String(input?.name ?? existingRow?.name ?? existingBuiltin?.name ?? "").trim();
    if (!name || name.length > 120) throw new Error("Skill name is required (max 120 characters)");
    const description = String(input?.description ?? existingRow?.description ?? existingBuiltin?.description ?? "").trim().slice(0, 500);
    const rawCat = String(input?.category ?? existingRow?.category ?? existingBuiltin?.category ?? "brand").trim().toLowerCase();
    const category = ALLOWED_CATEGORIES.has(rawCat) ? rawCat : "brand";
    const tags = input?.tags !== undefined
      ? normalizeTags(input.tags)
      : (existingRow ? rowToCustom(existingRow).tags : (existingBuiltin?.tags || []));
    const content = String(input?.content ?? existingRow?.content ?? existingBuiltin?.content ?? "").trim();
    if (!content) throw new Error("Skill Markdown content is required");
    if (Buffer.byteLength(content, "utf8") > MAX_SKILL_CONTENT_BYTES) {
      throw new Error(`Skill content exceeds ${Math.round(MAX_SKILL_CONTENT_BYTES / 1024)} KB limit`);
    }
    const enabled = input?.enabled !== undefined
      ? (input.enabled ? 1 : 0)
      : (existingRow ? existingRow.enabled : 1);
    const alwaysApply = input?.alwaysApply !== undefined
      ? (input.alwaysApply ? 1 : 0)
      : (existingRow ? existingRow.always_apply : (existingBuiltin?.alwaysApply ? 1 : 0));

    const nowIso = new Date().toISOString();
    if (existingRow) {
      db.query(`
        UPDATE mcp_ui_skills
        SET name = $name, description = $description, category = $category, tags = $tags,
            content = $content, enabled = $enabled, always_apply = $alwaysApply,
            updated_by = $actor, updated_at = $now
        WHERE slug = $slug
      `).run({
        $slug: slug, $name: name, $description: description, $category: category,
        $tags: JSON.stringify(tags), $content: content, $enabled: enabled,
        $alwaysApply: alwaysApply, $actor: actorName, $now: nowIso,
      });
    } else {
      db.query(`
        INSERT INTO mcp_ui_skills (slug, name, description, category, tags, content, enabled, always_apply, created_by, updated_by, created_at, updated_at)
        VALUES ($slug, $name, $description, $category, $tags, $content, $enabled, $alwaysApply, $actor, $actor, $now, $now)
      `).run({
        $slug: slug, $name: name, $description: description, $category: category,
        $tags: JSON.stringify(tags), $content: content, $enabled: enabled,
        $alwaysApply: alwaysApply, $actor: actorName, $now: nowIso,
      });
    }
    return getBySlug(slug, { includeDisabled: true });
  }

  function remove(slug) {
    if (!db) throw new Error("Skills database is not available");
    const clean = normalizeSkillSlug(slug);
    if (!clean) return { deleted: false, reset: false };
    const existingRow = db.query("SELECT slug FROM mcp_ui_skills WHERE slug = $slug").get({ $slug: clean });
    if (!existingRow) {
      return { deleted: false, reset: false, isBuiltin: builtinBySlug.has(clean) };
    }
    db.query("DELETE FROM mcp_ui_skills WHERE slug = $slug").run({ $slug: clean });
    const isBuiltin = builtinBySlug.has(clean);
    return {
      deleted: !isBuiltin,
      reset: isBuiltin,
      skill: isBuiltin ? getBySlug(clean, { includeDisabled: true }) : null,
    };
  }

  /** Builds dynamic MCP `initialize.instructions` guiding every AI client (Claude, ChatGPT, Cursor). */
  function buildServerInstructions() {
    const active = listAll({ includeDisabled: false });
    const mandatory = active.filter((s) => s.alwaysApply);
    const catalog = active
      .map((s) => `- \`${s.slug}\` (${s.category}${s.alwaysApply ? ", always-apply" : ""}): ${s.description || s.name}`)
      .join("\n");

    const lines = [
      "You are connected to HTML Hub's Penpot Design MCP server.",
      "BEFORE creating or significantly editing any UI screen:",
      "1. Load relevant UI design skills using `get_ui_skill` (or read `hub://ui-skills/<slug>` / prompt `ui-skill:<slug>`).",
    ];
    if (mandatory.length) {
      lines.push(`2. ALWAYS apply these required team/foundation skills first: ${mandatory.map((s) => `\`${s.slug}\``).join(", ")}.`);
    }
    lines.push(
      "3. Inspect existing context (`get_design_summary` / `get_board_context`) before mutating; use batched `apply_design_changes` with an `idempotencyKey` and Flex Auto Layout.",
      "4. After creating or editing screens, ALWAYS run `validate_layout` and `export_board` to visually inspect and fix clipping, overlap, or contrast issues.",
    );
    if (catalog) {
      lines.push("", "Available UI skills:", catalog);
    }
    return lines.join("\n");
  }

  /** MCP `prompts/list` items. */
  function listMcpPrompts() {
    return listAll({ includeDisabled: false }).map((s) => ({
      name: `ui-skill:${s.slug}`,
      description: `${s.name} — ${s.description || "Penpot UI design skill"}`,
      arguments: [
        { name: "brief", description: "Optional design brief or screen requirements to apply this skill to", required: false },
        { name: "slideId", description: "Optional target HTML Hub design ID", required: false },
      ],
    }));
  }

  /** MCP `prompts/get` handler. */
  function getMcpPrompt(name, args = {}) {
    const rawName = String(name || "");
    const slug = rawName.startsWith("ui-skill:") ? rawName.slice("ui-skill:".length) : rawName;
    const skill = getBySlug(slug, { includeDisabled: false });
    if (!skill) return null;
    const parts = [
      `Apply the following UI Design Skill (**${skill.name}**, slug \`${skill.slug}\`) when designing in Penpot via HTML Hub MCP:`,
      "",
      skill.content,
    ];
    if (args?.slideId) parts.push("", `Target design slideId: \`${args.slideId}\``);
    if (args?.brief) parts.push("", "User Design Brief:", String(args.brief));
    return {
      description: skill.description || skill.name,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: parts.join("\n"),
          },
        },
      ],
    };
  }

  /** MCP `resources/list` items. */
  function listMcpResources() {
    const active = listAll({ includeDisabled: false });
    return [
      {
        uri: "hub://ui-skills/index",
        name: "UI Skills Index",
        description: "Catalog of all active built-in and custom UI design skills on HTML Hub",
        mimeType: "application/json",
      },
      ...active.map((s) => ({
        uri: `hub://ui-skills/${s.slug}`,
        name: s.name,
        description: s.description || `UI design skill (${s.category})`,
        mimeType: "text/markdown",
      })),
    ];
  }

  /** MCP `resources/read` handler. */
  function readMcpResource(uri) {
    const rawUri = String(uri || "");
    if (rawUri === "hub://ui-skills/index") {
      const items = listAll({ includeDisabled: false }).map((s) => ({
        slug: s.slug,
        name: s.name,
        description: s.description,
        category: s.category,
        tags: s.tags,
        alwaysApply: s.alwaysApply,
        source: s.source,
        uri: `hub://ui-skills/${s.slug}`,
      }));
      return {
        contents: [
          {
            uri: rawUri,
            mimeType: "application/json",
            text: JSON.stringify({ skills: items }, null, 2),
          },
        ],
      };
    }
    if (rawUri.startsWith("hub://ui-skills/")) {
      const slug = rawUri.slice("hub://ui-skills/".length);
      const skill = getBySlug(slug, { includeDisabled: false });
      if (!skill) return null;
      return {
        contents: [
          {
            uri: `hub://ui-skills/${skill.slug}`,
            mimeType: "text/markdown",
            text: skill.content,
          },
        ],
      };
    }
    return null;
  }

  return {
    listAll,
    getBySlug,
    upsert,
    remove,
    buildServerInstructions,
    listMcpPrompts,
    getMcpPrompt,
    listMcpResources,
    readMcpResource,
  };
}
