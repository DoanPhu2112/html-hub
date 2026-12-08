#!/usr/bin/env bun
// Runs the design AI on three sample prompts (login screen, dashboard card, landing hero) against an
// EMPTY page through the hub API and prints refine rounds, remaining layout issues and time per sample.
// Uses the real Claude CLI configured on the hub, so the hub needs CLAUDE_CODE_OAUTH_TOKEN and AI_ALLOWED_EMAILS.
//
//   bun scripts/ai-design-samples.js <hubUrl> <designSlideId> [--cookie "name=value"] [--model sonnet] [--effort low]
//
// Local dev (AUTH_DEV_EMAIL bypass) needs no auth: bun scripts/ai-design-samples.js http://localhost:4173 <id>
// Behind Cloudflare Access pass your session cookie with --cookie or the AI_SAMPLES_COOKIE env var (never commit it).
// Nothing is applied: only the proposal is requested; the design itself is not modified, but each run is stored
// as a chat message in the slide's AI history.

const args = process.argv.slice(2);
const positional = [];
const opts = {};
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith("--")) opts[args[i].slice(2)] = args[++i];
  else positional.push(args[i]);
}
const [hub, slideId] = positional;
if (!hub || !slideId) {
  console.error('usage: bun scripts/ai-design-samples.js <hubUrl> <designSlideId> [--cookie "name=value"] [--model m] [--effort e]');
  process.exit(2);
}
const cookie = opts.cookie || process.env.AI_SAMPLES_COOKIE || "";

const SAMPLES = [
  ["login screen", "Design a mobile login screen: app logo placeholder, title, email and password fields, a primary Sign in button, and a 'Forgot password?' link below it. Clean, centered layout."],
  ["dashboard card", "Design a dashboard stat card: small label, a large number, a green percentage change badge, and a simple sparkline-style bar row at the bottom. Rounded corners, light background."],
  ["landing hero", "Design a landing page hero section: headline, a one-line subheading, two buttons (primary and secondary) and a large image placeholder on the right. Navigation bar with logo and 4 links on top."],
];

const url = `${hub.replace(/\/+$/, "")}/api/slides/${encodeURIComponent(slideId)}/ai`;
const rows = [];
for (const [name, prompt] of SAMPLES) {
  const body = { prompt, elements: [] };
  if (opts.model) body.model = opts.model;
  if (opts.effort) body.effort = opts.effort;
  const started = Date.now();
  let status = 0;
  let data = {};
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", origin: new URL(url).origin, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    status = response.status;
    data = await response.json().catch(() => ({}));
  } catch (error) {
    data = { error: String(error?.message || error) };
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const row = status === 200
    ? { sample: name, rounds: data.refine?.rounds ?? "-", remaining: data.refine?.remainingIssues ?? "-", added: data.add?.length ?? 0, seconds }
    : { sample: name, rounds: "-", remaining: "-", added: 0, seconds, error: `${status} ${data.code || ""} ${data.error || ""}`.trim() };
  rows.push(row);
  console.log(`${name}: rounds=${row.rounds} remaining_issues=${row.remaining} shapes=${row.added} time=${seconds}s${row.error ? ` ERROR ${row.error}` : ""}`);
}
console.table(rows);
process.exit(rows.every((row) => !row.error && Number(row.remaining) <= 1) ? 0 : 1);
