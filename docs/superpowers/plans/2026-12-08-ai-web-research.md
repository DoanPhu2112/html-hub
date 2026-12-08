# AI web research Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** "🌐 Web" in the design chat runs a cheap Haiku research phase (WebSearch + hub-web MCP) before the unchanged Sonnet design phase. **Spec:** `docs/superpowers/specs/2026-12-08-ai-web-research-design.md`
**Tech:** Bun, `@modelcontextprotocol/sdk` only if already installable without touching the user's unrelated bun.lock changes — otherwise a minimal hand-written stdio JSON-RPC MCP server (preferred: no dependency), Claude CLI (`AI_CLAUDE_BIN`).

## Global Constraints
- Toggle off ⇒ byte-identical CLI args/input to today (regression test).
- Research CLI args: `--model haiku`, `--strict-mcp-config`, `--mcp-config <json for hub-web only>`, `--allowedTools WebSearch,mcp__hub-web__find_logo,mcp__hub-web__fetch_page,mcp__hub-web__import_image`, built-in tools limited to WebSearch (`--tools WebSearch`), `--max-turns 4`, own system prompt; no Bash/Read/WebFetch.
- SSRF guard exactly as the spec lists, applied per hop; unit-tested with a fake resolver.
- Default model "auto" → Sonnet for designs and drawings.
- No new env vars except optional `AI_WEB_RESEARCH=0` to disable the feature.

## Tasks (each: TDD, focused tests, commit)
1. `src/ai-web/net.js`: `isBlockedAddress(ip)`, `safeFetch(url, {resolve, maxBytes, timeoutMs, maxRedirects})` + tests (`tests/ai-web-net.test.js`). Commit `feat: SSRF-safe fetch for AI web research`.
2. `src/ai-web/extract.js`: `findLogoCandidates(html, baseUrl)`, `pageSummary(html, baseUrl)` (title, headings, text ≤ 6 KB, colors) + tests with fixture HTML (agribank-like header). Commit `feat: logo and page extraction`.
3. `src/ai-web/mcp-server.js`: stdio MCP (initialize, tools/list, tools/call) exposing find_logo/fetch_page/import_image using 1–2; temp dir + limits from env; cache. Tests spawn it and speak JSON-RPC. Commit `feat: hub-web MCP server`.
4. Server: `webResearch` phase in `src/server.js` (args above, fake CLI mode in tests), brief validation/size cap, ingest temp images into `ai_images` (via `imageInfo`), add `<research>` + images to the design input, progress events, `body.web === true` only for designs; "auto" → Sonnet. Tests in `tests/ai-edit.test.js` (fake CLI `FAKE:research` + `FAKE:designimage`, toggle-off regression, args assertions). Commit `feat: web research phase for the design AI`.
5. UI: composer "🌐 Web" toggle (design page only, via a prop like onAttachImage), message markers/sources, progress label; build; real run against the local stack with the real CLI on the Agribank prompt, report time and modelUsage cost. Commit `feat: web toggle in the design chat`.
