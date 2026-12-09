// Thin wrapper over the hub API. Always resolves; callers branch on { ok, status, data }.
async function request(method, url, body) {
  let response;
  try {
    response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    return { ok: false, status: 0, data: { error: "Network error — check your connection and try again." } };
  }
  let data = {};
  try {
    data = await response.json();
  } catch {}
  return { ok: response.ok, status: response.status, data: data || {} };
}

/**
 * POST that asks for NDJSON progress events. Each event except the final { type: "done" } goes to
 * `onEvent`; resolves like request() with the done event's status and body. Falls back to a plain
 * JSON reply (errors such as 400/429 are never streamed).
 */
async function streamRequest(url, body, onEvent, signal) {
  // Aborting (the chat's Stop button) closes the connection; the server then stops the CLI.
  const stopped = { ok: false, status: 0, aborted: true, data: { code: "ai_cancelled", error: "Stopped" } };
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "application/x-ndjson" },
      body: JSON.stringify(body),
      signal,
    });
  } catch {
    if (signal?.aborted) return stopped;
    return { ok: false, status: 0, data: { error: "Network error — check your connection and try again." } };
  }
  if (!(response.headers.get("content-type") || "").includes("ndjson")) {
    let data = {};
    try {
      data = await response.json();
    } catch {}
    return { ok: response.ok, status: response.status, data: data || {} };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = null;
  const handle = (line) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === "done") done = event;
    else if (event.type !== "ping") onEvent(event);
  };
  try {
    for (;;) {
      const { value, done: finished } = await reader.read();
      if (finished) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        handle(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    handle(buffer);
  } catch {}
  if (signal?.aborted) return stopped;
  if (!done) return { ok: false, status: 0, data: { error: "The connection closed before the AI finished. Try again." } };
  return { ok: done.status >= 200 && done.status < 300, status: done.status, data: done.body || {} };
}

const slidePath = (slideId) => `/api/slides/${encodeURIComponent(slideId)}`;

export const hubApi = {
  me: () => request("GET", "/api/auth/me"),
  slide: (slideId) => request("GET", slidePath(slideId)),
  versions: (slideId) => request("GET", `${slidePath(slideId)}/versions`),
  version: (slideId, version) => request("GET", `${slidePath(slideId)}/versions/${version}`),
  versionDownloadUrl: (slideId, version) => `${slidePath(slideId)}/versions/${version}?download=1`,
  save: (slideId, body) => request("POST", `${slidePath(slideId)}/versions`, body),
  // "Save version": the server snapshots the shared live copy (no scene in the body).
  saveLive: (slideId, description) => request("POST", `${slidePath(slideId)}/versions`, { description }),
  // Images of the live copy. File ids are content hashes, so a file never changes.
  liveFile: (slideId, fileId) => request("GET", `${slidePath(slideId)}/live/files/${encodeURIComponent(fileId)}`),
  putLiveFile: (slideId, file) => request("PUT", `${slidePath(slideId)}/live/files/${encodeURIComponent(file.id)}`, {
    mimeType: file.mimeType, dataURL: file.dataURL, created: file.created,
  }),
  restore: (slideId, version, body = {}) => request("POST", `${slidePath(slideId)}/versions/${version}/restore`, body),
  // { prompt, elements: summary, conversationId? } -> { add, update, delete, message, conversation, messages }.
  // Stores the chat turn; never saves the drawing.
  aiEdit: (slideId, body) => request("POST", `${slidePath(slideId)}/ai`, body),
  // Same call with live progress (model, rounds, thinking) passed to onEvent while it runs.
  aiEditStream: (slideId, body, onEvent, signal) => streamRequest(`${slidePath(slideId)}/ai`, body, onEvent, signal),
  aiConversations: (slideId) => request("GET", `${slidePath(slideId)}/ai/conversations`),
  aiConversation: (slideId, id) => request("GET", `${slidePath(slideId)}/ai/conversations/${encodeURIComponent(id)}`),
  // Whether the user applied (true) or discarded (false) a previewed answer.
  aiSetApplied: (slideId, messageId, applied) => request("PATCH", `${slidePath(slideId)}/ai/messages/${encodeURIComponent(messageId)}`, { applied }),
  // Designs: a preview is open in the Penpot plugin, shown by page tab `tabId` (saves wait for it). The list has
  // `open` (live) and `abandoned` (their tab is gone) message ids; clearing an abandoned one unblocks saves.
  aiPreviewOpen: (slideId, messageId, groupId, tabId) => request("POST", `${slidePath(slideId)}/ai/previews`, { messageId, groupId, tabId }),
  aiPreviews: (slideId) => request("GET", `${slidePath(slideId)}/ai/previews`),
  aiPreviewClear: (slideId, messageId) => request("DELETE", `${slidePath(slideId)}/ai/previews/${encodeURIComponent(messageId)}`),
  aiDeleteConversation: (slideId, id) => request("DELETE", `${slidePath(slideId)}/ai/conversations/${encodeURIComponent(id)}`),
  // Designs: attach a picture to the AI chat -> { id, name, width, height, mime }.
  aiImageUpload: async (slideId, file) => {
    try {
      const response = await fetch(`${slidePath(slideId)}/ai/images`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": file.type || "application/octet-stream", "x-file-name": encodeURIComponent(file.name || "image") },
        body: file,
      });
      let data = {};
      try { data = await response.json(); } catch {}
      return { ok: response.ok, status: response.status, data: data || {} };
    } catch {
      return { ok: false, status: 0, data: { error: "Network error — check your connection and try again." } };
    }
  },
  // The attached picture: { bytes: Uint8Array, mime }, or null.
  aiImageBytes: async (slideId, imageId) => {
    try {
      const response = await fetch(`${slidePath(slideId)}/ai/images/${encodeURIComponent(imageId)}`, { credentials: "same-origin" });
      if (!response.ok) return null;
      return { bytes: new Uint8Array(await response.arrayBuffer()), mime: response.headers.get("content-type") || "image/png" };
    } catch {
      return null;
    }
  },
  // Remote MCP personal access tokens (for Claude Desktop / mcp-remote / local dev).
  mcpTokens: () => request("GET", "/api/mcp/tokens"),
  mcpCreateToken: (name) => request("POST", "/api/mcp/tokens", { name }),
  mcpRevokeToken: (id) => request("DELETE", `/api/mcp/tokens/${encodeURIComponent(id)}`),
};
