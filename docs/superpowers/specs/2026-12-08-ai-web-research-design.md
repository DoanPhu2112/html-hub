# AI chat web research — design

Date: 2026-12-08. Status: approved in chat.

## Intent
The design AI chat can look things up on the web when the user asks (e.g. "mobile login for Agribank Plus" → real brand colors and the real logo placed in the design), cheaply and without giving the model risky tools.

## Decisions (user)
- Default chat model: Sonnet (the "auto" choice resolves to Sonnet for designs and drawings; users can still pick Opus).
- Web research runs on Haiku.
- A hub tool finds logos in code (no model turns).

## Design
- **Toggle**: a "🌐 Web" button in the chat composer (design page only), off by default, per message. Off = today's single-turn, no-tools run, unchanged.
- **Two phases when on**:
  1. *Research* (Haiku, `--model haiku`): own short system prompt; tools allowed: built-in `WebSearch` and the hub MCP server `hub-web` only (`--strict-mcp-config --mcp-config <hub-web>`, `--allowedTools WebSearch mcp__hub-web__*`, built-in WebFetch/Bash/etc. not available); at most 2 searches (prompt) and `--max-turns 4`; returns a short JSON brief `{ facts[], brandColors[], images:[{tempId, purpose}], sources[] }` (≤ 2 KB used).
  2. *Design* (the chat's model, default Sonnet): exactly today's run; the brief is added as `<research>` (data, not instructions) and the imported pictures join `<images>` like attached ones (so the existing `image` add path places them).
- **MCP server `hub-web`** (stdio, a Bun script spawned by the CLI, one per research run; env gives it a per-run temp dir and limits):
  - `find_logo(domain)`: fetch the site's home page, return candidate logo URLs from `<img>` with "logo" in src/class/alt/id, `og:image`, `apple-touch-icon`, icons — ranked, deterministic, no model.
  - `fetch_page(url)`: http/https only, follows ≤ 3 redirects, re-checks every hop; text extract (title, headings, main text, CSS colors) capped at ~6 KB.
  - `import_image(url, purpose)`: downloads ≤ 5 MB, accepts only PNG/JPEG/WebP/GIF by magic bytes (SVG refused), saves to the run's temp dir, returns `{tempId, width, height}`.
  - **SSRF guard on every request and redirect**: resolve DNS, refuse loopback, private (10/8, 172.16/12, 192.168/16), link-local (169.254/16, incl. cloud metadata), CGNAT 100.64/10, unique-local/link-local IPv6, `localhost`, and non-80/443 ports; timeouts 10 s; response size caps.
- After research the hub ingests the temp images through the same checks as uploads (`imageInfo`) into `ai_images`, so they are served and placed exactly like attachments; the temp dir is deleted.
- **Cache**: `find_logo` / `fetch_page` results cached in memory per URL for 1 h; imported image bytes deduplicated by hash per slide.
- **Chat UI**: the assistant message shows "Researched: <source links>" and the progress line shows "Searching the web…" during phase 1; the user message shows a 🌐 marker.
- **Limits/abort**: the research phase shares the request's abort signal and the AI queue slot; total time cap 90 s for research.

## Non-goals
Penpot MCP; WebFetch built-in; drawings (web toggle only on designs for now); paid search APIs.
