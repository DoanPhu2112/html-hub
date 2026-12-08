# AI chat redesign (Claude Desktop style) — design

Date: 2026-12-08. Status: approved in chat.

## Intent
The AI chat (`src/editor/AiChat.jsx`, shared by the drawing editor and the Penpot design page) should look and feel like Claude Desktop instead of blue/grey chat bubbles.

## Goals
- User messages: a rounded block on a light warm background, right-aligned. Assistant messages: plain text, no bubble, full width.
- "Thinking" as a small grey collapsible row; change counts, Applied/Discarded tags, Apply/Discard and suggestion chips kept, restyled quieter (thin-bordered chips).
- Composer as one large rounded card with a soft shadow: the textarea on top; below it a "+" button (attach images, design page only), the Model/Effort picker inside the card, and a round send button (arrow) on the right; Stop replaces Send while the AI works.
- Warm cream background, dark grey text, terracotta accent for the send button and focus ring. No Anthropic logo or name in the UI.
- Usage and the privacy/undo note move to one small caption line under the composer.

## Non-goals / anti-goals
- No behaviour change: preview, Apply, Discard, images, chat history, suggestions, Stop, shortcuts, model/effort choice all stay as they are.
- Nothing outside the chat panel changes.

## Approaches
1. Restyle the existing component in place: same structure and props, new CSS, the composer markup regrouped (chosen: lowest risk, both pages get it at once).
2. A new chat component for the design page only: rejected, the user wants both pages consistent.

## Builder notes
- Keep existing class names where they carry state (`.hh-msg.user`, `.assistant`, `.error`, `.stopped`) and keep every `aria-label` used by tests and the E2E (`AI chat`, `Message AI`, `Attach images`, `Reconnect`).
- Verify by building and by screenshots of both pages (drawing and design) in Playwright.
