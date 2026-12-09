// Penpot RPC client: the only code that knows Penpot's command names and payloads.
// Penpot 2.19.5: POST <base>/api/rpc/command/<name> with JSON (camelCase keys), authenticated by a
// personal access token ("Authorization: Token <token>", needs the `enable-access-tokens` flag).
// export-binfile and import-binfile answer with Server-Sent Events whose `end` event carries the
// result, Transit-encoded even when JSON is asked for ("~#uri", "~:file-ids", "~u<uuid>").
// Shapes checked against a real 2.19.5 (docs/superpowers/specs/2026-12-07-penpot-spike-results.md). The token is only ever sent as that header: never in a URL, a message or a log line.

export class PenpotError extends Error {
  /**
   * @param {string} message never contains the token
   * @param {{ status?: number, code: "penpot_unavailable" | "penpot_rejected" }} details
   */
  constructor(message, { status = 0, code }) {
    super(message);
    this.name = "PenpotError";
    this.status = status;
    this.code = code;
  }
}

const unavailable = (message, status = 0) => new PenpotError(message, { status, code: "penpot_unavailable" });
const rejected = (message, status = 0) => new PenpotError(message, { status, code: "penpot_rejected" });

/** "~:io-exception" → "io-exception", "~u<uuid>" → "<uuid>" (Transit keywords and UUIDs). */
function transitName(value) {
  return typeof value === "string" ? value.replace(/^~[:u]/, "") : value;
}

/** Parses a text/event-stream body into [{ event, data }] (data JSON-decoded when possible). */
function parseEvents(text) {
  const events = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let event = "message";
    const data = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (!data.length) continue;
    const raw = data.join("\n");
    let value = raw;
    try {
      value = JSON.parse(raw);
    } catch {}
    events.push({ event, data: value });
  }
  return events;
}

/**
 * @param {{ baseUrl: string, token: string, timeoutMs: number, fetch?: typeof fetch }} options
 */
export function createPenpotClient({ baseUrl, token, timeoutMs, fetch: fetchImpl = fetch }) {
  const base = String(baseUrl).replace(/\/+$/, "");

  async function send(url, init, what, overrideTimeoutMs = null) {
    const effectiveTimeout = overrideTimeoutMs ?? timeoutMs;
    let response;
    try {
      response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(effectiveTimeout) });
    } catch (error) {
      const reason = error?.name === "TimeoutError" || error?.name === "AbortError" ? `timed out after ${effectiveTimeout} ms` : "not reachable";
      throw unavailable(`Penpot ${what}: ${reason}`);
    }
    if (response.status >= 500) throw unavailable(`Penpot ${what}: HTTP ${response.status}`, response.status);
    if (response.status >= 400) {
      const body = await response.json().catch(() => null);
      throw rejected(`Penpot ${what}: HTTP ${response.status}${body?.code ? ` (${body.code})` : ""}`, response.status);
    }
    return response;
  }

  async function rpc(name, params, { multipart = null, timeoutMs: overrideTimeoutMs = null } = {}) {
    const headers = { authorization: `Token ${token}`, accept: "application/json" };
    let body;
    if (multipart) {
      body = multipart;
    } else {
      headers["content-type"] = "application/json";
      body = JSON.stringify(params);
    }
    return await send(`${base}/api/rpc/command/${name}`, { method: "POST", headers, body }, name, overrideTimeoutMs);
  }

  async function rpcJson(name, params) {
    const response = await rpc(name, params);
    if (response.status === 204) return null;
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw unavailable(`Penpot ${name}: unreadable answer`, response.status);
    }
  }

  /** Reads an SSE answer to its `end` event; an `error` event is a rejection. */
  async function rpcStream(name, params, options) {
    const response = await rpc(name, params, options);
    let text;
    try {
      text = await response.text();
    } catch {
      throw unavailable(`Penpot ${name}: stream interrupted`);
    }
    const events = parseEvents(text);
    const failure = events.find((event) => event.event === "error");
    if (failure) throw rejected(`Penpot ${name}: ${transitName(failure.data?.["~:code"] ?? failure.data?.code) || "failed"}`);
    const end = events.find((event) => event.event === "end");
    if (!end) throw unavailable(`Penpot ${name}: stream ended without a result`);
    return end.data;
  }

  return {
    async createProject(teamId, name) {
      const project = await rpcJson("create-project", { teamId, name });
      return { id: project.id };
    },

    async createFile(projectId, name) {
      const file = await rpcJson("create-file", { projectId, name });
      return { id: file.id };
    },

    async getRevision(fileId) {
      const stats = await rpcJson("get-file-stats", { id: fileId });
      if (!Number.isInteger(stats?.revn)) throw unavailable("Penpot get-file-stats: no revision in the answer");
      return stats.revn;
    },

    async exportFile(fileId) {
      const result = await rpcStream("export-binfile", { fileId });
      const assetUrl = typeof result === "string" ? result : result?.["~#uri"];
      if (typeof assetUrl !== "string") throw unavailable("Penpot export-binfile: no download link in the answer");
      // The link uses Penpot's public URI; fetch it through the internal base we were given.
      const { pathname } = new URL(assetUrl, base);
      const response = await send(`${base}${pathname}`, { headers: { authorization: `Token ${token}` } }, "export download");
      return new Uint8Array(await response.arrayBuffer());
    },

    async importFile(projectId, name, bytes, { timeoutMs: overrideTimeoutMs = null } = {}) {
      const form = new FormData();
      form.set("name", name);
      form.set("project-id", projectId);
      form.set("file", new File([bytes], "design.penpot", { type: "application/zip" }));
      const result = await rpcStream("import-binfile", null, {
        multipart: form,
        timeoutMs: overrideTimeoutMs ?? Math.max(timeoutMs, 90_000),
      });
      const id = transitName(result?.["~:file-ids"]?.[0]);
      if (typeof id !== "string" || !id) throw unavailable("Penpot import-binfile: no file id in the answer");
      // Penpot keeps the exported name and ignores `name`; renaming does not change the revision.
      await rpcJson("rename-file", { id, name });
      return { id };
    },

    async moveFile(fileId, projectId) {
      await rpcJson("move-files", { ids: [fileId], projectId });
    },

    async listMembers(teamId) {
      const members = await rpcJson("get-team-members", { teamId });
      return (members || []).map((member) => ({
        profileId: member.id,
        email: String(member.email || "").toLowerCase(),
        role: member.isOwner ? "owner" : member.isAdmin ? "admin" : member.canEdit ? "editor" : "viewer",
      }));
    },

    /**
     * Penpot has no "add member" command: an invitation adds an existing profile at once when email
     * verification is off. A person who never signed in to Penpot has no profile yet → added: false.
     */
    async addMember(teamId, email, role = "editor") {
      const normalized = String(email).toLowerCase();
      await rpcJson("create-team-invitations", { teamId, emails: [normalized], role });
      const members = await this.listMembers(teamId);
      return { added: members.some((member) => member.email === normalized) };
    },

    async removeMember(teamId, profileId) {
      await rpcJson("delete-team-member", { teamId, memberId: profileId });
    },
  };
}
