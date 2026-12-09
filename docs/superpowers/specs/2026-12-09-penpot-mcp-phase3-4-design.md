# Penpot Remote MCP — Phase 3 & Phase 4 Design Spec

Date: 2026-12-09 · Status: Approved · Branch: `AI-Integration`
Builds on: `docs/superpowers/specs/2026-12-09-penpot-mcp-phase1-2-design.md`

---

## 1. Scope

Complete the HTML Hub Penpot MCP upgrade with:
- **Phase 3 — Advanced Design Functionality:**
  - Expanded native Penpot creation primitives (vector paths, SVG vectors, lines/arrows, polygons, groups, masks, gradients, shadows, blur, multiple fills, individual corner radii, rich text runs, flex & grid layouts, prototype interactions) and 10 high-level canvas manipulation tools.
  - Native Design System & Tokens support (`get_design_tokens`, `create_design_tokens`, `update_design_tokens`, `list_components`, `get_component`, `create_component`, `instantiate_component`, `create_component_variant`, `publish_library`) backed by Penpot's native `library.local` / `library.connected` APIs + SQLite token/library persistence.
  - Version Control, Checkpoints & Optimistic Concurrency (`list_design_versions`, `get_design_version`, `restore_design_version`, `compare_versions`, `create_checkpoint`, `expectedRevision` conflict detection, optional `createCheckpointBefore`).
- **Phase 4 — Production Readiness:**
  - Observability metrics (`src/mcp/observability.js`: latency percentiles, operation duration/status, queue size, uptime, timeout rate, reconnect count, batch & screenshot success rates) exposed via `get_mcp_metrics` and `GET /api/mcp/metrics`.
  - Security hardening: SQLite audit logs (`mcp_audit_logs`), explicit `confirm: true` authorization for destructive version restores, strict per-user isolation across tokens, libraries, checkpoints, and audit logs.
  - Full automated verification of all 17 scenarios from Section 15 (`tests/mcp-e2e-scenarios.test.js`), performance benchmark (`scripts/benchmark-mcp.js`), and tool schema validation + reference documentation (`docs/MCP_TOOLS_REFERENCE.md`).

---

## 2. Architecture & New Modules

| File | Responsibility |
|---|---|
| `src/mcp/design-system.js` *(new)* | SQLite schema (`mcp_design_tokens`, `mcp_shared_libraries`) and pure CRUD for color, typography, spacing, borderRadius, shadow tokens, themes, and published shared library snapshots. |
| `src/mcp/observability.js` *(new)* | In-memory rolling metrics collector (`createMcpMetrics`) + SQLite audit log store (`mcp_audit_logs`, `createMcpAuditLog`). |
| `src/penpot-plugin/shapes.js` *(upgraded)* | Extended creation primitives (`path`, `svg`, `line`, `arrow`, `polygon`), rich styling (multi-fills, gradients, shadows, blur, individual corner radii, text runs, grid layout, constraints), high-level operations (`mcp-create-frame`, `mcp-auto-layout`, `mcp-group`, `mcp-ungroup`, `mcp-duplicate`, `mcp-reorder`, `mcp-align`, `mcp-distribute`, `mcp-resize-to-fit`, `mcp-set-interaction`), native Penpot library/component operations (`mcp-components-list`, `mcp-component-get`, `mcp-component-create`, `mcp-component-instantiate`, `mcp-component-variant`, `mcp-tokens-sync`), and `expectedRevision` concurrency check inside `mcp-apply`. |
| `src/ai-design.js` *(upgraded)* | Extends `validateDesignChanges` (when `extendedPrimitives: true` for MCP) to validate `path`, `svg`, `line`, `arrow`, `polygon`, `fills[]`, `shadows[]`, `blur`, `cornerRadii`, `grid` layout, `constraints`, and rich typography while keeping AI Chat strict schema intact. |
| `src/mcp/tools.js` *(upgraded)* | Registers all Phase 3 & Phase 4 tools, integrates `designSystem`, `metrics`, `auditLog`, optimistic concurrency (`expectedRevision`), `createCheckpointBefore`, and destructive `confirm: true` guard. |
| `src/mcp/protocol.js` & `src/mcp/bridge.js` *(upgraded)* | Hooks request latency/error/timeout/reconnect/queue metrics into `createMcpMetrics`. |
| `src/server.js` *(upgraded)* | Idempotent migration for `slide_versions` (`operation_id`, `is_checkpoint`), `mcp_design_tokens`, `mcp_shared_libraries`, `mcp_audit_logs`; wires `restoreDesignVersion`, `designSystem`, `metrics`, `auditLog`, and `GET /api/mcp/metrics`. |

---

## 3. Feature Detection & Native Penpot Compatibility

Every Penpot 2.19 Plugin API call is feature-detected:
- `penpot.createPath()`, `penpot.createShapeFromSvg(svg)`, `penpot.group(shapes)`, `penpot.ungroup(group)`, `shape.clone()`, `board.addGridLayout()`, `shape.addInteraction(...)`, `penpot.library.local.createComponent(shapes)`, `component.instance()`, `penpot.library.local.createColor()`, `penpot.library.local.createTypography()`.
- When an API is present in the Penpot runtime, native editable Penpot objects are always created/mutated (never flattened to images).
- When a specific optional API (such as `addGridLayout` or `addInteraction`) is absent in an older Penpot build, the plugin either falls back cleanly (e.g., `setPluginData` metadata for interactions, flex fallback where requested) or returns a structured `INVALID_PAYLOAD` error describing the missing Penpot runtime capability.

---

## 4. Optimistic Concurrency & Version Checkpoints

- `mcp-apply` accepts `expectedRevision?: number`:
  - Before mutating, the plugin computes current page revision (detecting external user edits on the canvas by comparing the live shape signature against the last cached revision!).
  - If `expectedRevision !== currentRevision`, `mcp-apply` aborts without mutating and throws a `REVISION_CONFLICT` error containing `{ expectedRevision, actualRevision }`.
- `apply_design_changes` accepts `createCheckpointBefore?: boolean` and `checkpointDescription?: string`:
  - Saves a version snapshot tagged `is_checkpoint = 1` before applying mutations and links the `operationId` to the version row.
- `restore_design_version({ slideId, version, confirm: true, description? })`:
  - Refuses unless `confirm === true` (returns `INVALID_PAYLOAD` explaining explicit confirmation is required).
  - Delegates to `designs.restoreVersion` (which automatically preserves unsaved edits before restoring!) and records an audit log entry.
