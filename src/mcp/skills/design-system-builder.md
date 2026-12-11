---
slug: design-system-builder
name: Design System & Component Library Builder
description: Structured workflow for creating reusable Penpot design tokens, color/typography foundations, and native component libraries before composing multi-screen flows.
category: system
tags: design-system, tokens, components, variants, library
alwaysApply: false
---
# Design System & Component Library Builder Skill

Use this skill when building a new product design system or preparing reusable foundations for multi-screen generation.

## 1. Tokens First (Single Source of Truth)
Call `create_design_tokens` with `syncToPenpot: true` before drawing screens:
- **Color tokens:** `brand/primary`, `brand/primary-hover`, `brand/soft`, `surface/canvas`, `surface/card`, `border/subtle`, `text/primary`, `text/secondary`, `text/muted`, `status/success`, `status/warning`, `status/danger`, `status/info`.
- **Spacing tokens:** `space/xs` (`4px`), `space/sm` (`8px`), `space/md` (`16px`), `space/lg` (`24px`), `space/xl` (`32px`).
- **Radius tokens:** `radius/sm` (`6px`), `radius/md` (`10px`), `radius/lg` (`16px`), `radius/pill` (`999px`).
- **Typography tokens:** `type/h1`, `type/h2`, `type/body`, `type/caption`.

## 2. Foundation & Component Sheet Organization
Create a dedicated page (e.g., `00 — Design System` or `Components`) containing clean specimen boards:
1. **Color Swatches Board:** Grid of `120×96` swatch tiles with hex code + token name below each tile.
2. **Typography Scale Board:** Vertical flex stack displaying Display, H1, H2, H3, Body, Small, Caption with font size/weight metadata.
3. **Core Native Components** (created via `create_component` + `create_component_variant`):
   - `Button` (`Primary`, `Secondary`, `Ghost`, `Destructive`)
   - `Input Field` (`Default`, `Focused`, `Error`)
   - `Badge / Status Pill` (`Success`, `Warning`, `Danger`, `Neutral`)
   - `Card` (`Standard`, `Metric KPI`)
   - `Navigation` (`Mobile Tab Bar` or `Desktop Sidebar Item`)

## 3. Reuse Across Screens
- Call `list_components` to inspect available component IDs, then place them across screens using `instantiate_component` instead of redrawing buttons/navbars as raw rectangles on every screen.
- When finalizing a shared foundation, call `publish_library` to bump the library snapshot version and `create_checkpoint` before generating full product screens.
