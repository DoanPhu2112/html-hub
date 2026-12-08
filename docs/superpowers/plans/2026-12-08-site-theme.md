# Site-wide theme Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hub, graph, drawing and design pages share the Claude-style light theme from one token file.
**Architecture:** `public/theme.css` defines tokens; `public/index.html` and `public/graph.html` link it; `src/editor/styles.css` imports it; hard-coded palette colors become `var(--…)`.
**Tech Stack:** CSS custom properties, Bun build, Playwright screenshots.
**Spec:** `docs/superpowers/specs/2026-12-08-site-theme-design.md`

## Global Constraints
- Tokens: `--bg #faf9f5`, `--surface #fff`, `--surface-2 #f0eee6`, `--border #e8e4da`, `--border-strong #d6d1c4`, `--text #3d3929`, `--muted #83807a`, `--accent #c96442`, `--accent-hover #b4583a`, `--accent-soft #f7e9e3`, `--success #2f7d32`, `--danger #b42318`, `--radius 10px`, `--radius-lg 16px`, `--font ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`.
- Light only. No layout/behaviour change. Status colors stay green/red/amber.
- `public/theme.css` must be served by the hub's static route like other `public/` files; editor/design pages get it through the CSS bundle (their CSP allows only bundled styles).

## Review Focus
1. Text on accent buttons stays readable (white on terracotta).
2. Focus outlines still visible (accent ring) for keyboard users.
3. Selected/active rows and categories still distinguishable from hover.
4. Error and warning banners still read as errors/warnings.
5. Dialogs over the page still have a visible edge (border + shadow) on the cream background.

### Task 1: Tokens and the editor/design pages
- [ ] Create `public/theme.css` (tokens + `body` font/background/color); `@import` it from `src/editor/styles.css`; the chat block uses the shared tokens; replace the palette in `src/editor/styles.css` (topbar, buttons, panels, dialogs, banners). Build; screenshot a drawing and a design page. Commit `feat: shared theme tokens; Claude-style editor and design pages`.

### Task 2: Hub and graph pages
- [ ] Link `/theme.css` in `public/index.html` and `public/graph.html`; replace their palette with tokens. Check the static route serves `/theme.css` (test in `tests/` next to the other static-file tests). Screenshot both pages, including a dialog. Full `bun test`. Commit `feat: Claude-style theme for the hub and graph pages`.
