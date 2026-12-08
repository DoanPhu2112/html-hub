# Site-wide Claude-style theme — design

Date: 2026-12-08. Status: approved in chat (light theme only, no dark mode).

## Intent
The whole hub uses the look of the redesigned AI chat: warm cream background, dark warm-grey text, thin warm borders, terracotta accent, softer radii.

## Goals
- One token file `public/theme.css` (colors, radii, font) used by the hub page (`public/index.html`), the graph page (`public/graph.html`) and the editor/design pages (`src/editor/styles.css`, which imports it into its bundle).
- Primary buttons (Save version, Upload, New…) and links/active states use the terracotta accent; green and red only for status (live, applied, errors).
- Top bars, category sidebar, file table, dialogs, History and Save panels: cream surfaces, thin borders, rounder corners, no grey GitHub panels.

## Non-goals / anti-goals
- No dark theme. No layout or behaviour change.
- Penpot's own UI, the Excalidraw canvas and uploaded slides are not restyled.

## Approach
Tokens as CSS custom properties on `:root`; each stylesheet's hard-coded GitHub palette is replaced by the tokens (blue accent → terracotta, green primary → terracotta, grey surfaces → cream). Chosen over rewriting each page's CSS: smallest change, one place to tune later.

## Verification
Screenshots of the hub, graph, a drawing and a design page; full test suite stays green.
