# Design Spec: MCP UI Design Skills (Built-in + Team Custom Skills)

- **Date:** 2026-12-11
- **Branch:** `AI-Integration`
- **Protocol:** MCP Streamable HTTP (`2025-06-18` / `2025-03-26` / `2024-11-05`)

## 1. Objective
Equip HTML Hub's Remote Penpot MCP server with reusable, high-craft **UI Design Skills** — combining curated built-in playbooks with team-managed custom brand/domain skills stored in SQLite — so Claude Desktop, Claude.ai, ChatGPT Custom Connectors, and Cursor consistently produce clean, well-aligned, accessible Penpot UI designs.

## 2. Architecture

### 2.1 Built-in UI Skills (`src/mcp/skills/*.md`)
7 Markdown skills bundled with the server (readable, zero external dependencies):
1. `penpot-ui-foundations` (`layout`, default recommended): 8pt spacing system, typography hierarchy, WCAG AA contrast, anti-generic-AI aesthetics, and exact Penpot MCP workflow (`idempotencyKey`, Auto Layout, `validate_layout`, `export_board`).
2. `mobile-app-ui` (`layout`): 390×844 viewport, safe areas (44px status bar / 34px home indicator), bottom tab bar, ≥44px touch targets, card/list density.
3. `web-dashboard-admin` (`layout`): 1440×900 desktop grid, 240px sidebar + 64px topbar, KPI strip, filter toolbar, data tables, status pills, modals/drawers.
4. `fintech-banking-ui` (`domain`): balances/currency alignment, tier/loyalty cards, transaction lists, trust/security cues, semantic status colors.
5. `landing-page-marketing` (`layout`): hero section, value proposition grid, social proof, pricing tiers, CTA cadence.
6. `design-system-builder` (`system`): tokens-first workflow (`create_design_tokens` → native components `create_component` / `create_component_variant` → reuse via `instantiate_component`).
7. `ui-audit-and-refine` (`review`): mandatory post-creation visual inspection loop (`validate_layout` + `export_board` → targeted fixes → re-export).

### 2.2 SQLite Custom Skills Store (`src/mcp/skills.js`)
Table `mcp_ui_skills` (created automatically via `CREATE TABLE IF NOT EXISTS` on startup):
- `slug TEXT PRIMARY KEY` (lowercase `[a-z0-9][a-z0-9-]{1,63}`)
- `name TEXT NOT NULL`
- `description TEXT NOT NULL DEFAULT ''`
- `category TEXT NOT NULL DEFAULT 'brand'` (`brand` | `domain` | `layout` | `system` | `review`)
- `tags TEXT NOT NULL DEFAULT '[]'` (JSON array)
- `content TEXT NOT NULL` (Markdown, max 100 KB)
- `enabled INTEGER NOT NULL DEFAULT 1`
- `always_apply INTEGER NOT NULL DEFAULT 0` (when `1`, highlighted in MCP `initialize.instructions` as mandatory brand/team guidance)
- `created_by TEXT`, `updated_by TEXT`, `created_at TEXT`, `updated_at TEXT`

**Override semantics:**
- Built-in skills appear automatically even with an empty table.
- Updating a built-in slug creates a row in `mcp_ui_skills` (`isBuiltin: true, isOverridden: true`).
- Deleting an overridden built-in slug removes the DB row and restores the built-in default (`reset: true`).
- Deleting a pure custom slug permanently deletes it.

### 2.3 MCP Protocol Surface (`src/mcp/protocol.js` & `src/mcp/tools.js`)
- **`initialize`**:
  - `capabilities`: `{ tools: { listChanged: false }, prompts: { listChanged: true }, resources: { listChanged: true, subscribe: false } }`
  - `instructions`: dynamically built string containing Penpot design craft rules, the active `alwaysApply` skills (e.g. team brand guidelines), and a compact catalog of enabled UI skills instructing the client to call `get_ui_skill` or read `hub://ui-skills/<slug>` before designing.
- **MCP Prompts (`prompts/list`, `prompts/get`)**:
  - One prompt per enabled skill named `ui-skill:<slug>`, accepting optional arguments `brief`, `platform`, `slideId`.
- **MCP Resources (`resources/list`, `resources/read`)**:
  - URI `hub://ui-skills/<slug>` (`mimeType: "text/markdown"`) for every enabled skill, plus `hub://ui-skills/index` returning the active skill catalog JSON.
- **MCP Tools (`list_ui_skills`, `get_ui_skill`)**:
  - Guarantees full compatibility with ChatGPT Custom Connectors and tool-only MCP clients.
  - `list_ui_skills({ category?, query?, includeDisabled? })`
  - `get_ui_skill({ slug?, slugs? })` (supports fetching 1 or up to 5 skills in a single call).

### 2.4 Hub REST API & UI (`src/server.js`, `public/index.html`, `src/design/McpModal.jsx`)
- **REST API** (authenticated + CSRF Origin protected on mutations):
  - `GET /api/mcp/skills` → `{ skills }`
  - `POST /api/mcp/skills` → create custom skill (JSON `{ slug?, name, description, category, tags, content, enabled, alwaysApply }`)
  - `PUT /api/mcp/skills/:slug` → create/update custom skill or override/toggle built-in skill
  - `DELETE /api/mcp/skills/:slug` → delete custom skill or reset built-in override
- **Hub Home UI (`public/index.html`)**:
  - Sidebar button **UI Skills** (shown when `mcpEnabled`) opens a management dialog with:
    - Filterable list of Built-in & Custom skills with Enable/Disable toggle and `Auto-remind AI` (`alwaysApply`) badge.
    - Inline editor (Name, Slug, Category, Description, Tags, Markdown content, **Import `.md` file** picker, Save, Reset to default / Delete).
- **Design Page (`src/design/McpModal.jsx`)**:
  - Displays active UI skills summary (e.g. `7 UI skills active · 1 brand auto-apply`) with a quick link to manage them on the Hub Home page (`/#ui-skills`).

## 3. Security & Verification
- Enforce auth + CSRF Origin checks on all `/api/mcp/skills` mutations; enforce slug validation and 100 KB Markdown cap; escape all HTML when rendering skill metadata in `public/index.html`.
- Unit & integration tests covering: built-in skill loading, SQLite CRUD + built-in override/reset, MCP `initialize.instructions`, `prompts/list`, `prompts/get`, `resources/list`, `resources/read`, `list_ui_skills`, `get_ui_skill`, and HTTP API auth/CSRF/CRUD.
