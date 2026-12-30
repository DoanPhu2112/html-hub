// Read-only HTML previews of Markdown, Word (.docx), PowerPoint (.pptx) and Excel (.xlsx) files, so they open in the browser
// instead of downloading. The page carries no scripts; the server serves it with PREVIEW_CSP.

/** Sandboxed, script-free: inline styles and images (data: from .docx/.pptx, https: from Markdown) only. */
export const PREVIEW_CSP = [
  "sandbox allow-popups allow-popups-to-escape-sandbox allow-downloads",
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data: https:",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

export class PreviewError extends Error {}

const KIND_LABELS = { markdown: "Markdown", docx: "Word document", pptx: "PowerPoint", xlsx: "Excel" };

export async function renderPreview(kind, buffer, { title, downloadUrl }) {
  if (kind === "pptx") {
    const { renderPptx } = await import("./pptx-preview.js");
    return previewPage({ title, downloadUrl, kind, ...await renderPptx(buffer) });
  }
  if (kind === "xlsx") {
    const { renderXlsx } = await import("./xlsx-preview.js");
    return previewPage({ title, downloadUrl, kind, ...await renderXlsx(buffer) });
  }
  const body = kind === "markdown" ? renderMarkdown(buffer) : await renderDocx(buffer);
  return previewPage({ title, downloadUrl, body, kind });
}

/** Shown instead of a preview when the file cannot be read; the original can still be downloaded. */
export function renderPreviewError(kind, message, { title, downloadUrl }) {
  return previewPage({ title, downloadUrl, kind, body: `<p>${escapeHtml(message)}</p><p>You can still download the original file.</p>` });
}

function renderMarkdown(buffer) {
  let source = new TextDecoder("utf-8").decode(buffer);
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  return Bun.markdown.html(source, {
    tables: true,
    strikethrough: true,
    tasklists: true,
    autolinks: true,
    headings: { ids: true },
    // Drops <script>, <iframe>, <style> and the like; the CSP blocks them anyway.
    tagFilter: true,
  });
}

async function renderDocx(buffer) {
  const mammoth = await import("mammoth");
  try {
    const result = await mammoth.convertToHtml({ buffer: Buffer.from(buffer) });
    return result.value || "<p><em>This document is empty.</em></p>";
  } catch (error) {
    throw new PreviewError(`Could not read the Word document: ${error.message}`);
  }
}

function previewPage({ title, downloadUrl, body, kind, css = "" }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --fg: #1f2328; --muted: #59636e; --bg: #fff; --bar: #f6f8fa; --line: #d1d9e0; --code: #f6f8fa; --link: #0969da; }
  @media (prefers-color-scheme: dark) {
    :root { --fg: #e6edf3; --muted: #9198a1; --bg: #0d1117; --bar: #151b23; --line: #3d444d; --code: #151b23; --link: #4493f8; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
  header { position: sticky; top: 0; z-index: 1; display: flex; gap: 12px; align-items: center; justify-content: space-between; padding: 10px 20px; background: var(--bar); border-bottom: 1px solid var(--line); font-size: 14px; }
  header .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  header .kind { color: var(--muted); font-weight: 400; margin-left: 8px; }
  header a.download { flex: none; color: var(--fg); text-decoration: none; border: 1px solid var(--line); border-radius: 6px; padding: 4px 12px; background: var(--bg); }
  header a.download:hover { border-color: var(--muted); }
  main { max-width: 860px; margin: 0 auto; padding: 32px 24px 80px; overflow-wrap: break-word; }
  a { color: var(--link); }
  h1, h2 { padding-bottom: .3em; border-bottom: 1px solid var(--line); }
  h1, h2, h3, h4, h5, h6 { margin: 1.5em 0 .6em; line-height: 1.25; }
  main > :first-child { margin-top: 0; }
  img { max-width: 100%; height: auto; }
  table { border-collapse: collapse; display: block; max-width: 100%; overflow: auto; margin: 1em 0; }
  th, td { border: 1px solid var(--line); padding: 6px 12px; vertical-align: top; }
  th { background: var(--bar); }
  td p, th p { margin: 0; }
  code { font: 85% ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--code); padding: .2em .4em; border-radius: 6px; }
  pre { background: var(--code); padding: 16px; overflow: auto; border-radius: 6px; line-height: 1.45; }
  pre code { padding: 0; background: none; font-size: 85%; }
  blockquote { margin: 1em 0; padding: 0 1em; color: var(--muted); border-left: 4px solid var(--line); }
  hr { border: 0; border-top: 1px solid var(--line); margin: 2em 0; }
  li.task-list-item { list-style: none; }
  li.task-list-item input { margin: 0 .4em 0 -1.4em; }
${css}</style>
</head>
<body>
<header><div class="name">${escapeHtml(title)}<span class="kind">${KIND_LABELS[kind]} preview</span></div><a class="download" href="${escapeHtml(downloadUrl)}" download>Download original</a></header>
<main class="${kind}">
${body}
</main>
</body>
</html>
`;
}

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}
