---
slug: ui-audit-and-refine
name: UI Visual Audit & Auto-Refine Loop
description: Systematic quality gate combining deterministic layout checks (validate_layout) and multimodal screenshot inspection (export_board) to polish UI screens.
category: review
tags: review, audit, visual-qa, refine, accessibility, contrast
alwaysApply: false
---
# UI Visual Audit & Auto-Refine Loop Skill

Run this skill after generating or heavily editing UI screens — or whenever the user asks to critique, polish, or fix a design.

## 1. Deterministic Check First
1. Run `validate_layout` on the target board(s) or page.
2. Triage issues by severity:
   - **Errors (must fix):** `ZERO_SIZE`, `BOARD_OVERFLOW`, `MISSING_ASSET`, `BROKEN_COMPONENT`.
   - **Warnings (fix unless intentional):** `TEXT_OVERFLOW`, `UNINTENTIONAL_OVERLAP`, `LOW_CONTRAST`, `MISALIGNED`.

## 2. Visual Screenshot Inspection
1. Export each target board via `export_board` (or `export_multiple_boards` for up to 10 screens).
2. Inspect the rendered image carefully for issues deterministic rules can miss:
   - Cramped margins or uneven whitespace between cards/sections.
   - Clipped Vietnamese diacritics or wrapped single-line buttons/pills.
   - Weak visual hierarchy (everything looks the same weight/size).
   - Clashing colors, harsh borders, or low-contrast muted labels.
   - Misaligned icons, inconsistent corner radii, or unbalanced empty gaps at the bottom of a board.

## 3. Targeted Refinement & Re-Verification
1. Apply surgical updates via `apply_design_changes` (`update` operations on existing shape IDs — never duplicate the entire board).
2. Re-run `validate_layout` and `export_board` to confirm the fix visually.
3. Stop once `validate_layout` reports 0 errors and the exported screenshot looks clean, balanced, and production-ready.
4. Optionally call `create_checkpoint` with a clear summary of the refinements applied.
