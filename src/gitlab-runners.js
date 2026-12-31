// Runner status for the Board page: turns the address of a GitLab runners page into a list of runners.
// GitLab pages cannot be framed (X-Frame-Options, sign-in), so the hub asks GitLab's GraphQL API with
// a read-only token. The token is only ever sent to GITLAB_URL, as a header: never in a URL, a
// response or a log line, and redirects are not followed.

const PATH = "([A-Za-z0-9_][\\w.-]*(?:/[A-Za-z0-9_][\\w.-]*)*)";
const GROUP_PAGE = new RegExp(`^/groups/${PATH}/-/runners/?$`);
const PROJECT_PAGE = new RegExp(`^/${PATH}/-/(?:runners|settings/ci_cd)/?$`);
const MAX_RUNNERS = 100;

const RUNNER_FIELDS = `
  count
  nodes {
    id shortSha description runnerType status paused jobExecutionStatus tagList contactedAt
    managers(first: 1) { nodes { version } }
  }`;
// DESCENDANTS is what the group's runners page shows by default: its own and its subgroups/projects'.
const QUERIES = {
  group: `query($path: ID!) { group(fullPath: $path) { name runners(first: ${MAX_RUNNERS}, membership: DESCENDANTS, sort: CREATED_DESC) {${RUNNER_FIELDS}} } }`,
  project: `query($path: ID!) { project(fullPath: $path) { name runners(first: ${MAX_RUNNERS}, sort: CREATED_DESC) {${RUNNER_FIELDS}} } }`,
};

export class GitlabError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "GitlabError";
    this.code = code;
  }
}

/** { type: "group" | "project", path } when the path is a GitLab runners page, otherwise null. */
export function parseRunnersPath(pathname) {
  const group = pathname.match(GROUP_PAGE);
  if (group) return { type: "group", path: group[1] };
  const project = pathname.match(PROJECT_PAGE);
  return project ? { type: "project", path: project[1] } : null;
}

/**
 * Answers are cached for `cacheMs` and shared by concurrent callers, so many open boards cost
 * GitLab one request. Returns null when the base URL or the token is missing or invalid.
 */
export function createGitlabRunners({ baseUrl, token, timeoutMs = 10_000, cacheMs = 10_000, fetch: fetchImpl = fetch }) {
  if (!baseUrl || !token) return null;
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") return null;
  const root = base.pathname.replace(/\/+$/, ""); // GitLab under a relative URL, e.g. /gitlab
  const cache = new Map();

  /** The group or project a page address of this GitLab stands for, otherwise null. */
  function match(raw) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.origin !== base.origin || !url.pathname.startsWith(`${root}/`)) return null;
    return parseRunnersPath(url.pathname.slice(root.length));
  }

  async function query({ type, path }) {
    let response;
    let body;
    try {
      response = await fetchImpl(`${base.origin}${root}/api/graphql`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ query: QUERIES[type], variables: { path } }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) body = await response.json();
    } catch {
      throw new GitlabError("The hub server cannot reach GitLab", "gitlab_unavailable");
    }
    if (response.status === 401 || response.status === 403) throw new GitlabError("GitLab rejected the hub's token (expired or revoked?)", "gitlab_token");
    if (!response.ok) throw new GitlabError(`GitLab answered with status ${response.status}`, "gitlab_unavailable");
    const owner = body?.data?.[type];
    if (!owner && body?.errors?.length) throw new GitlabError("GitLab refused the runners query", "gitlab_query");
    if (!owner) throw new GitlabError(`The hub's token cannot see the ${type} ${path}`, "gitlab_access");
    if (!owner.runners) throw new GitlabError(`The hub's token may not list the runners of ${path}`, "gitlab_access");
    const pageRoot = `${base.origin}${root}${type === "group" ? "/groups" : ""}/${path}/-/runners`;
    return {
      name: owner.name,
      total: owner.runners.count,
      runners: owner.runners.nodes.map((node) => toRunner(node, pageRoot)),
      fetchedAt: new Date().toISOString(),
    };
  }

  function list(target) {
    const key = `${target.type}:${target.path}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < cacheMs) return hit.result;
    for (const [old, entry] of cache) if (Date.now() - entry.at >= cacheMs) cache.delete(old);
    const entry = { at: Date.now(), result: query(target) };
    cache.set(key, entry);
    // A failure is not worth remembering: the next refresh should try again.
    entry.result.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
    return entry.result;
  }

  return { match, list };
}

function toRunner(node, pageRoot) {
  const id = String(node.id).split("/").pop();
  return {
    id,
    shortSha: node.shortSha || "",
    description: node.description || "",
    type: String(node.runnerType || "").replace(/_TYPE$/, "").toLowerCase(), // instance | group | project
    status: String(node.status || "").toLowerCase(), // online | offline | stale | never_contacted
    paused: node.paused === true,
    busy: node.jobExecutionStatus === "ACTIVE",
    tags: node.tagList || [],
    version: node.managers?.nodes?.[0]?.version || null,
    contactedAt: node.contactedAt || null,
    url: `${pageRoot}/${id}`,
  };
}
