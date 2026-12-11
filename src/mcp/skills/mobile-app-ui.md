---
slug: mobile-app-ui
name: Mobile App UI (iOS / Android)
description: Ergonomic mobile UI layout rules (390x844 viewport, safe areas, navigation chrome, touch targets, cards, bottom sheets, and multi-screen flows).
category: layout
tags: mobile, ios, android, 390x844, navigation
alwaysApply: false
---
# Mobile App UI Skill (390×844)

Use this skill when designing mobile application screens, onboarding flows, or companion apps.

## 1. Frame & Safe Area Geometry
- Standard canvas: **`390 × 844`** (iPhone 14/15 logical viewport), clipped (`clipContent: true`), background `#F8FAFC` or `#FFFFFF`.
- **Top Status Bar:** `y: 0, height: 44px` — time (`09:41`) left at `x: 24`, signal/wifi/battery indicators right at `x: 312`.
- **App Header / Nav Bar:** `y: 44, height: 52–56px` — left back chevron or avatar (`44×44` hit target), centered/left title (`17–18px` SemiBold), right action icon(s).
- **Content Safe Zone:** Horizontal padding **`16px`** (`x: 16`, usable width **`358px`**).
- **Bottom Tab Bar (primary screens):** `y: 760, height: 84px` (50px tab icons+labels + 34px home indicator bar `134×5` rounded `999px` centered at `y: 830`). Keep **3 to 5 tabs** max, highlight exactly 1 active tab with brand accent.
- **Sticky Bottom CTA (checkout/detail/form screens):** `y: 744, height: 100px` with top hairline border `#E2E8F0`, `48–52px` primary full-width button (`358×50`, radius `12px`), plus home indicator at bottom.

## 2. Touch Ergonomics & Component Sizing
- Minimum tap target: **`44 × 44px`** (buttons `44–52px` tall, list rows `56–72px` tall, inputs `48px` tall).
- Card stack spacing: `12–16px` vertical gap between cards; `16px` internal card padding; `16px` border radius.
- Quick-action icon grid: 4 columns × `(80px width, 12px gap)` inside `358px`, each with a `44×44` rounded icon container (`12px` radius) and `12px` centered label underneath.
- Chips / filter pills: `32–36px` tall, `12–16px` horizontal padding, `999px` radius, `8px` gap.

## 3. Multi-Screen Flow Coherence
- When generating multiple screens (e.g. Home → Detail → Action → Confirmation), keep identical header height, bottom bar tabs, typography scale, and accent tokens across all boards.
- Space boards at `x = i * 450` (`390` width + `60px` gutter) with clear numbered board names (e.g., `01 Home`, `02 Transfer`, `03 Confirm`, `04 Success`).
- Connect main CTAs between screens with `set_prototype_interaction` (`click` → `navigate`) where helpful.
