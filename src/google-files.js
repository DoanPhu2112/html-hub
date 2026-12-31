// Google Sheets, Docs and Slides on the hub: the hub keeps only the link. People edit the file inside a hub page
// (an iframe with their own Google sign-in). What only Sheets can do (fetching as .xlsx) is in google-sheets.js.
import { escapeHtml } from "./document-preview.js";

export const GOOGLE_ORIGIN = "https://docs.google.com";

const param = (url, name, pattern) => {
  const value = new URLSearchParams(url.hash.slice(1)).get(name) ?? url.searchParams.get(name) ?? "";
  return pattern.test(value) ? value : null;
};

/**
 * fileType: slides.file_type. path: first part of Google's links. urlKey: the link's name in MCP answers.
 * place: the part of a link that points inside the file (a tab, heading or slide), rebuilt from checked values.
 */
export const GOOGLE_KINDS = [
  {
    fileType: "GSHEET", path: "spreadsheets", name: "Google Sheet", app: "Google Sheets", noun: "Sheet", extension: "xlsx",
    urlKey: "googleSheetUrl", tool: "add_google_sheet", connector: "Google Sheets",
    place(url) {
      const gid = param(url, "gid", /^\d{1,20}$/);
      return gid ? `#gid=${gid}` : "";
    },
  },
  {
    fileType: "GDOC", path: "document", name: "Google Doc", app: "Google Docs", noun: "Doc", extension: "docx",
    urlKey: "googleDocUrl", tool: "add_google_doc", connector: "Google Drive",
    place(url) {
      const tab = param(url, "tab", /^t\.[\w.-]{1,60}$/);
      const heading = param(url, "heading", /^h\.[\w.-]{1,60}$/);
      return `${tab ? `?tab=${tab}` : ""}${heading ? `#heading=${heading}` : ""}`;
    },
  },
  {
    fileType: "GSLIDES", path: "presentation", name: "Google Slides file", app: "Google Slides", noun: "presentation", extension: "pptx",
    urlKey: "googleSlidesUrl", tool: "add_google_slides", connector: "Google Drive",
    place(url) {
      const slide = param(url, "slide", /^id\.[\w.-]{1,80}$/);
      return slide ? `#slide=${slide}` : "";
    },
  },
];

export const googleKind = (fileType) => GOOGLE_KINDS.find((kind) => kind.fileType === fileType) ?? null;

export const exampleUrl = (kind) => `${GOOGLE_ORIGIN}/${kind.path}/d/...`;
export const notALink = (kinds = GOOGLE_KINDS) => `This is not a ${kinds.map((kind) => kind.app).join(", ").replace(/, ([^,]*)$/, " or $1")} link. Copy it from the browser's address bar; it looks like ${kinds.map(exampleUrl).join(" or ")}`;

/** { kind, url } with the clean link, keeping the place it points at, or null when it is no link to one of these kinds. */
export function parseGoogleUrl(value, kinds = GOOGLE_KINDS) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    return null;
  }
  // The length keeps out published copies (/d/e/2PACX-...), which nobody can edit.
  const match = /^\/([a-z]+)\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,120})(?:\/|$)/.exec(url.pathname);
  const kind = url.origin === GOOGLE_ORIGIN && match ? kinds.find((item) => item.path === match[1]) : null;
  return kind ? { kind, url: `${GOOGLE_ORIGIN}/${kind.path}/d/${match[2]}/edit${kind.place(url)}` } : null;
}

export const googleId = (url) => new URL(url).pathname.split("/")[3];
/** Google's own download link: a person's browser uses it with their own Google account. */
export const googleDownloadUrl = (kind, url) => `${GOOGLE_ORIGIN}/${kind.path}/d/${googleId(url)}/export?format=${kind.extension}`;

/** The Google tools an agent may have for this kind. */
export const googleTools = (kind) => `${kind.app} or Google Drive tools`;

/** How an agent changes the file: with its own Google connector, since the hub's tools cannot. */
export const googleEditHelp = (kind, url) => `This file is a ${kind.name}: ${url}. The hub's tools cannot change it, but your Google connector can. When the user asks for a change, use your ${googleTools(kind)} on that ${kind.noun} directly; do not ask the user to switch tools or do it by hand. Then tell the user what changed, that it was changed in ${kind.app} and is live for everyone at once, and give them the file's hub link. Only if you have no Google tools, or they refuse the change, tell the user: Claude needs the ${kind.connector} connector (Settings, Connectors), signed in with a Google account that may edit this ${kind.noun}, or they can edit it at the link above.`;

export const GOOGLE_PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  // File > Download inside the file moves its frame to Google's file server (googleusercontent.com).
  `frame-src ${GOOGLE_ORIGIN} https://accounts.google.com https://*.googleusercontent.com`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function renderGooglePage({ kind, title, url }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --fg: #1f2328; --muted: #59636e; --bg: #fff; --bar: #f6f8fa; --line: #d1d9e0; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --muted: #9198a1; --bg: #0d1117; --bar: #151b23; --line: #3d444d; } }
  html, body { height: 100%; }
  body { margin: 0; display: flex; flex-direction: column; background: var(--bg); color: var(--fg); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; }
  header { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding: 8px 16px; background: var(--bar); border-bottom: 1px solid var(--line); }
  .name { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hint { color: var(--muted); font-size: 13px; }
  a { color: var(--fg); text-decoration: none; border: 1px solid var(--line); border-radius: 6px; padding: 4px 12px; background: var(--bg); }
  a:hover { border-color: var(--muted); }
  iframe { flex: 1; width: 100%; border: 0; background: #fff; }
</style>
</head>
<body>
<header><div class="name">${escapeHtml(title)}</div><a href="${escapeHtml(googleDownloadUrl(kind, url))}" target="_blank" rel="noopener">Download .${kind.extension}</a><span class="hint">Cannot see or edit it here?</span><a href="${escapeHtml(url)}" target="_blank" rel="noopener">Open in ${kind.app}</a></header>
<iframe src="${escapeHtml(url)}" title="${escapeHtml(title)}" allow="clipboard-read; clipboard-write; fullscreen"></iframe>
</body>
</html>`;
}
