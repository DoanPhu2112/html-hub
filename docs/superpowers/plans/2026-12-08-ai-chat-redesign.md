# AI chat redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The shared AI chat panel looks like Claude Desktop on both the drawing editor and the Penpot design page, with no behaviour change.

**Architecture:** Restyle `src/editor/AiChat.jsx` in place: regroup the composer into one card (textarea, then a toolbar with attach, model/effort and a round send/stop button) and move the footer's model label, usage and note into a caption line; new chat CSS in `src/editor/styles.css` scoped to `.hh-chat`.

**Tech Stack:** React, plain CSS, Bun build (`bun run build:editor`), Playwright screenshots via `PLAYWRIGHT_CORE`.

**Spec:** `docs/superpowers/specs/2026-12-08-ai-chat-redesign-design.md`

## Global Constraints

- No behaviour change: same props, handlers, state, shortcuts and API calls.
- Keep state classes `.hh-msg.user/.assistant/.error/.stopped`, `.hh-chat[hidden]`, `.hh-plugin-help`, and every `aria-label` (`AI chat`, `Message AI`, `Attach images`, `Close AI chat`); the send button keeps the accessible name "Send" and Stop keeps "Stop".
- Theme (chat only): background `#faf9f5`, panel border `#e8e4da`, text `#3d3929`, muted `#83807a`, user block `#f0eee6`, accent `#c96442` (send, focus ring), radii 12–20 px, system UI font. No Anthropic logo or name.
- The "+" attach button shows only when `onAttachImage` is passed (design page).

## Review Focus

1. **Narrow panel (min 320 px wide)** → toolbar wraps without hiding the send button.
2. **Long user text / long URLs** → wraps inside the block, no horizontal scroll.
3. **Busy state** → textarea disabled, Stop shown in place of the send button, attach and selects disabled.
4. **Error and stopped messages** → still visibly different (red text / dashed muted) without bubbles.
5. **Help panel on the design page (`.hh-plugin-help`)** → still matches the panel look.

---

### Task 1: Composer card and caption (markup)

**Files:**
- Modify: `src/editor/AiChat.jsx` (composer form ~`hh-chat-composer`, footer `hh-chat-footer`)

- [ ] **Step 1:** Wrap the textarea in `<div className="hh-composer-card">` inside the form; below it `<div className="hh-composer-tools">` holding, in order: the attach button (label "+", unchanged handlers/aria-label), the Model and Effort `<select>`s (moved from the footer, no visible "Model"/"Effort" words, `aria-label="Model"` / `aria-label="Effort"`, titles kept), a flexible spacer, then Stop (`hh-btn-stop`) or the send button (`className="hh-send"`, `aria-label="Send"`, content "↑", same disabled rule).
- [ ] **Step 2:** Replace the footer with `<div className="hh-chat-caption">` holding "Preview first" (drawing page), the last-model label, `UsageMeter`, and the existing privacy/undo note text; drop the separate `hh-chat-note` paragraph (its text moves here).
- [ ] **Step 3:** `bun run build:editor` → succeeds; `bun test tests/ai-attachments.test.js tests/design-bridge.test.js` → pass.
- [ ] **Step 4: Commit** `feat: chat composer as one card with tools and caption`.

### Task 2: Claude-style theme (CSS)

**Files:**
- Modify: `src/editor/styles.css` (chat rules ~lines 57–145)

- [ ] **Step 1:** Restyle per Global Constraints: panel background/border; header quieter (ghost buttons); `.hh-msg.assistant` no bubble (transparent, no border, full width, 15 px / 1.6); `.hh-msg.user` rounded block `#f0eee6`, max-width 85 %, right; error = red text with a thin red left rule; stopped = muted italic dashed left rule; thinking row small muted with a chevron; suggestion chips thin-bordered pills; meta/tags muted; composer card (white, 1 px border, radius 18 px, soft shadow, focus-within ring in accent); `.hh-send` 32 px round accent with white arrow, disabled greyed; caption 11 px muted; attachment chips match the card.
- [ ] **Step 2:** Build; take Playwright screenshots of the design page chat (`/design/<id>`) and the drawing editor chat at 1500×900 and at a 320 px wide panel, with a conversation that has a user message, an assistant message with thinking, changes, Apply/Discard and suggestions; check the five Review Focus items by eye.
- [ ] **Step 3: Commit** `feat: Claude-style look for the AI chat`.
