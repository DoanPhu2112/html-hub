---
slug: web-dashboard-admin
name: Web Dashboard & Admin Portal
description: Desktop SaaS & back-office UI blueprint (1440x900 shell, sidebar, topbar, KPI strip, filters, data tables, status pills, drawers, and forms).
category: layout
tags: web, dashboard, admin, saas, table, 1440x900
alwaysApply: false
---
# Web Dashboard & Admin Portal Skill (1440×900)

Use this skill when designing desktop web apps, CRM/ERP admin portals, analytics dashboards, or internal operations tools.

## 1. Shell & Grid Structure
- Standard viewport: **`1440 × 900`** (extend height to `1080–1400` if vertical content requires it; never clip the bottom card abruptly).
- **Left Sidebar:** `width: 240px`, full height, crisp `#FFFFFF` or deep slate `#0F172A` surface with `1px` right divider (`#E2E8F0`).
  - Brand lockup at top (`height: 64px`, `padding: 0 20px`).
  - Grouped nav items (`height: 40px`, radius `8px`, `12px` horizontal padding, `14px` Medium, icon + label, clear active pill).
  - User profile / workspace footer pinned near bottom.
- **Top Header Bar:** `x: 240, y: 0, width: 1200, height: 64px`, `#FFFFFF`, bottom border `1px #E2E8F0`.
  - Breadcrumb or page title left (`18–20px` SemiBold), global search (`280–340px`), notification icon, primary action button right (`height: 38–40px`).
- **Main Content Area:** `x: 240, y: 64, width: 1200`, canvas `#F8FAFC`, inner padding **`24–32px`** (usable content width **`1136–1152px`**).

## 2. Information Hierarchy Patterns
- **Page Header Row:** Title (`24px` Bold) + short 1-line subtitle (`14px #475569`) left; secondary button (`Export`) + primary button (`+ Create`) right.
- **KPI Metric Strip (4 cards):** 4 equal cards across `1136px` (`width: 272px`, `gap: 16px`, `height: 112–124px`, radius `12px`, `#FFFFFF`, `1px #E2E8F0`).
  - Label (`13px #64748B`), Primary Metric (`26–30px` Bold `#0F172A`), Delta badge (`+12.4%` in soft green `#DCFCE7` / `#15803D` or soft red `#FEE2E2` / `#B91C1C`).
- **Filter & Table Card:** White rounded container (`radius: 12px`, `1px #E2E8F0`).
  - Toolbar (`height: 56px`): search input + 2–3 filter dropdowns left, view/column actions right.
  - Table Header (`height: 44px`, bg `#F8FAFC`, `12px` SemiBold `#475569`, uppercase or clean sentence case).
  - Table Rows (`height: 52–56px`, hairline bottom divider `#F1F5F9`): left-align text, **right-align numbers/currency**, use compact status pills (`height: 24px`, radius `999px`) for states, and keep row actions crisp at far right.
  - Pagination footer (`height: 48px`): `"Showing 1–10 of 128"` left, page buttons right.

## 3. Drawers, Modals & Form Layouts
- Detail/Edit Slide-over Drawer: `width: 480–560px` anchored right with dimmed backdrop (`#0F172A` at `35%` opacity).
- Forms: 2-column grid for short fields (`gap: 16px`), labels `13px` Medium above `40px`-tall inputs (`radius: 8px`, border `#CBD5E1`), sticky footer with `Cancel` + primary `Save`.
