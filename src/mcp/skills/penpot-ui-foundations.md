---
slug: penpot-ui-foundations
name: Penpot UI Foundations
description: Core craft rules for drawing clean, accessible, high-precision UI in Penpot via HTML Hub MCP (8pt grid, typography, contrast, Auto Layout, and visual verification loop).
category: layout
tags: foundations, grid, typography, penpot, workflow
alwaysApply: true
---
# Penpot UI Foundations

Follow these rules whenever creating or editing UI screens in Penpot through HTML Hub MCP.

## 1. Workflow Order (Never Skip Visual Verification)
1. **Inspect first:** Call `get_design_summary` or `get_board_context` before drawing so you reuse existing pages, tokens, and components and avoid overlapping existing boards.
2. **Place boards cleanly:** Space sibling boards at least **80px** apart horizontally (e.g., `x = index * (boardWidth + 80)`). Never stack boards on top of each other.
3. **Use one batched `apply_design_changes` per logical screen/set** with a unique `idempotencyKey`. Create parent boards/frames before their children, and reference them via temporary IDs (`tempId`).
4. **Always inspect visually:** After mutating, call `validate_layout` and `export_board` on every new/edited screen. Fix every `TEXT_OVERFLOW`, `BOARD_OVERFLOW`, `LOW_CONTRAST`, and `UNINTENTIONAL_OVERLAP`, then re-export to verify.

## 2. Spacing & Alignment (8pt Grid)
- Use an **8px base scale** (`4, 8, 12, 16, 20, 24, 32, 40, 48, 64`). Use `4px` only for tight micro-gaps (icon-to-label, badge padding).
- Prefer **Flex Auto Layout** (`layout: { type: "flex", direction: "column" | "row", gap, padding }`) for cards, navbars, lists, button bars, and form stacks so children never collide.
- Keep consistent inner padding: cards `16–24px`, modals `24px`, page margins `16–20px` (mobile) or `24–32px` (desktop).
- Align labels, values, and icons on shared baselines/axes; avoid arbitrary off-grid coordinates like `x: 137, y: 243`.

## 3. Typography Hierarchy & Sizing
- Pick **1–2 crisp sans-serif families** available in Penpot/Google Fonts (e.g., `Inter`, `Be Vietnam Pro` for Vietnamese diacritics, `Plus Jakarta Sans`, `DM Sans`).
- Maintain clear scale separation:
  - Display / Hero: `28–36px` Bold (line-height `1.15–1.2`)
  - Page Title / H1: `22–26px` Bold (`1.25`)
  - Section Title / H2: `16–18px` SemiBold (`1.3`)
  - Body: `14–15px` Regular (`1.45–1.5`)
  - Caption / Meta / Table Header: `12px` Medium (`1.35`)
- **Prevent text clipping:** Give every text box generous width/height for its content (`width >= charCount * fontSize * 0.62` for single-line labels, or explicit multi-line height `lines * fontSize * 1.45`). Never leave default cramped bounding boxes.

## 4. Color, Contrast & Depth
- **60 / 30 / 10 rule:** 60% clean neutral canvas/background (`#F8FAFC` / `#FFFFFF`), 30% elevated surfaces & subtle borders (`#E2E8F0`), 10% purposeful brand accent.
- **WCAG AA contrast:** Body text ≥ `4.5:1` (e.g., `#0F172A` or `#1E293B` on white; `#475569` for secondary text — never light gray `#CBD5E1` for readable copy). Large text & interactive controls ≥ `3:1`.
- Use **subtle borders (`1px #E2E8F0`) + soft shadows** (`offsetY: 4–8, blur: 16–24, opacity: 0.06–0.10`) instead of heavy black drop shadows or harsh neon gradients.
- Consistent corner radii per tier: pills `999px`, buttons/inputs `8–10px`, cards `12–16px`, modals/sheets `16–20px`.

## 5. Content Realism & Anti-Slop Checklist
- Use realistic, domain-authentic copy (Vietnamese or English matching the user's request) — never "Lorem ipsum", "Title Here", or "Button 1".
- Never draw raw unstyled rectangles as placeholders when a real icon (`svg` / `path`), badge pill, avatar circle, or structured card is expected.
- Keep visual density balanced: at least 25–35% breathing whitespace per screen.
