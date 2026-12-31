import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { allowsFraming, checkEmbed } from "../src/board-embed.js";
import { createGitlabRunners, parseRunnersPath } from "../src/gitlab-runners.js";
import { LINK_NODE_H, NODE_W, PANEL_H, PANEL_W, edgeGeometry, faviconUrl, graphBounds, isPanel, nodeSize } from "../public/board-view.js";
import { claimsFor, generateSigningKey, signToken, startApp, startCertsServer } from "./helpers.js";

const HUB = "https://hub.example.com";
const TOKEN = "glpat-secret-token";

describe("board nodes", () => {
  const website = { type: "link", url: "https://a.example/", display: "content", x: 0, y: 0 };

  test("only websites set to show content are panels; older links stay links", () => {
    expect(isPanel(website)).toBe(true);
    expect(isPanel({ ...website, display: "link" })).toBe(false);
    expect(isPanel({ ...website, display: undefined })).toBe(false);
    expect(isPanel({ ...website, url: "javascript:alert(1)" })).toBe(false);
    expect(nodeSize(website)).toEqual({ w: PANEL_W, h: PANEL_H });
    expect(nodeSize({ ...website, w: 300, h: 240 })).toEqual({ w: 300, h: 240 });
    expect(nodeSize({ ...website, display: "link" })).toEqual({ w: NODE_W, h: LINK_NODE_H });
  });

  test("bounds and connections use the panel's own size", () => {
    expect(graphBounds([{ ...website, w: 600, h: 400 }])).toEqual({ x: 0, y: 0, width: 600, height: 400 });
    const { path } = edgeGeometry({ ...website, w: 600, h: 400 }, { type: "note", x: 1000, y: 164 });
    expect(path.startsWith("M 600 200 ")).toBe(true);
  });

  test("internal hosts are not sent to the favicon service", () => {
    for (const url of ["http://100.121.1.1:8081/x", "http://gitlab/x", "http://[fd00::1]/", "http://nas.local/"]) expect(faviconUrl(url)).toBeNull();
    expect(faviconUrl("https://example.com/")).toContain("example.com");
  });
});

describe("allowsFraming", () => {
  const allowed = (headers) => allowsFraming(new Headers(headers), HUB);

  test("X-Frame-Options", () => {
    expect(allowed({})).toBe(true);
    expect(allowed({ "x-frame-options": "DENY" })).toBe(false);
    expect(allowed({ "x-frame-options": "SAMEORIGIN, SAMEORIGIN" })).toBe(false);
  });

  test("frame-ancestors replaces X-Frame-Options and every policy must agree", () => {
    const csp = (value, extra = {}) => allowed({ "content-security-policy": value, ...extra });
    expect(csp("default-src 'self'")).toBe(true);
    for (const value of ["'none'", "'self'", "https://other.example.com", "https://*.hub.example.com", "https://hub.example.com:8443", ""]) expect([value, csp(`frame-ancestors ${value}`)]).toEqual([value, false]);
    for (const value of ["*", "https:", "hub.example.com", "'self' https://hub.example.com", "https://*.example.com", "https://hub.example.com:*"]) expect([value, csp(`default-src 'self'; frame-ancestors ${value}`)]).toEqual([value, true]);
    expect(csp("frame-ancestors *", { "x-frame-options": "DENY" })).toBe(true);
    expect(csp("frame-ancestors *, frame-ancestors 'none'")).toBe(false);
  });
});

describe("checkEmbed", () => {
  const answer = (url, headers = {}) => async () => ({ url, headers: new Headers(headers) });
  const check = (url, fetchPage, gitlab = null) => checkEmbed(url, { gitlab, hubOrigin: HUB, fetchPage });

  test("frames what may be framed, following an upgrade to https", async () => {
    expect(await check("https://a.example/x", answer("https://a.example/y"))).toEqual({ kind: "frame", url: "https://a.example/x", checked: true });
    expect(await check("http://a.example/", answer("https://a.example/"))).toEqual({ kind: "frame", url: "https://a.example/", checked: true });
    expect(await check("https://a.example/", answer("https://a.example/", { "x-frame-options": "DENY" }))).toEqual({ kind: "blocked", reason: "headers" });
  });

  test("an address the hub may not fetch is left to the browser", async () => {
    expect(await checkEmbed("http://127.0.0.1/", { hubOrigin: HUB })).toEqual({ kind: "frame", url: "http://127.0.0.1/", checked: false });
  });

  test("refuses anything but http(s) and recognizes GitLab runners pages", async () => {
    const never = async () => { throw new Error("must not fetch"); };
    expect(await check("javascript:alert(1)", never)).toBeNull();
    expect(await check("nope", never)).toBeNull();
    const page = "http://git.example:8081/groups/team/-/runners";
    expect(await check(page, never)).toEqual({ kind: "blocked", reason: "gitlab_not_configured" });
    const gitlab = createGitlabRunners({ baseUrl: "http://git.example:8081", token: TOKEN });
    expect(await check(page, never, gitlab)).toEqual({ kind: "gitlab-runners" });
  });
});

describe("GitLab runners", () => {
  const node = {
    id: "gid://gitlab/Ci::Runner/7", shortSha: "abc", description: "build", runnerType: "GROUP_TYPE", status: "ONLINE", paused: false,
    jobExecutionStatus: "ACTIVE", tagList: ["docker"], contactedAt: "2026-12-31T00:00:00Z", managers: { nodes: [{ version: "18.1.0" }] },
  };
  const reply = (data, status = 200) => Response.json({ data }, { status });
  const client = (fetchImpl, extra = {}) => createGitlabRunners({ baseUrl: "http://git.example:8081/", token: TOKEN, fetch: fetchImpl, ...extra });
  const team = { type: "group", path: "team" };

  test("parses group and project pages only", () => {
    expect(parseRunnersPath("/groups/team/sub/-/runners")).toEqual({ type: "group", path: "team/sub" });
    expect(parseRunnersPath("/team/app/-/settings/ci_cd")).toEqual({ type: "project", path: "team/app" });
    for (const path of ["/groups/team", "/groups/team/-/runners/7", "/groups/a%2F..%2Fb/-/runners", "/groups/../-/runners"]) expect(parseRunnersPath(path)).toBeNull();
  });

  test("off without configuration; matches only its own origin and base path", () => {
    expect(createGitlabRunners({ baseUrl: "", token: TOKEN })).toBeNull();
    expect(createGitlabRunners({ baseUrl: "http://git.example", token: "" })).toBeNull();
    expect(client().match("http://git.example:8081/groups/team/-/runners?x=1")).toEqual(team);
    expect(client().match("http://evil.example:8081/groups/team/-/runners")).toBeNull();
    const nested = createGitlabRunners({ baseUrl: "http://git.example/gitlab", token: TOKEN });
    expect(nested.match("http://git.example/gitlab/groups/team/-/runners")).toEqual(team);
    expect(nested.match("http://git.example/groups/team/-/runners")).toBeNull();
  });

  test("lists runners, sends the token as a header only, and caches", async () => {
    const calls = [];
    const gitlab = client(async (url, init) => { calls.push([url, init]); return reply({ group: { name: "Team", runners: { count: 1, nodes: [node] } } }); });
    const [first] = await Promise.all([gitlab.list(team), gitlab.list(team)]);
    expect(first).toMatchObject({
      name: "Team", total: 1,
      runners: [{ id: "7", type: "group", status: "online", busy: true, paused: false, tags: ["docker"], version: "18.1.0", url: "http://git.example:8081/groups/team/-/runners/7" }],
    });
    expect(calls).toHaveLength(1);
    const [url, init] = calls[0];
    expect(url).toBe("http://git.example:8081/api/graphql");
    expect(init.redirect).toBe("manual");
    expect(init.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.body).not.toContain(TOKEN);
    expect(JSON.stringify(first)).not.toContain(TOKEN);
  });

  test("explains failures and does not cache them", async () => {
    const cases = [
      [() => reply(null, 401), "gitlab_token"],
      [() => new Response(null, { status: 302, headers: { location: "http://evil.example/" } }), "gitlab_unavailable"],
      [() => { throw new Error("down"); }, "gitlab_unavailable"],
      [() => new Response("<html>"), "gitlab_unavailable"],
      [() => reply({ group: null }), "gitlab_access"],
      [() => reply({ group: { name: "Team", runners: null } }), "gitlab_access"],
    ];
    for (const [answer, code] of cases) await expect(client(async () => answer()).list(team)).rejects.toMatchObject({ code });
    let up = false;
    const gitlab = client(async () => (up ? reply({ group: { name: "Team", runners: { count: 0, nodes: [] } } }) : reply(null, 500)));
    await expect(gitlab.list(team)).rejects.toMatchObject({ code: "gitlab_unavailable" });
    up = true;
    expect((await gitlab.list(team)).runners).toEqual([]);
  });
});

describe("board API", () => {
  let key;
  let certs;
  let app;
  beforeAll(async () => {
    key = await generateSigningKey("key-1");
    certs = startCertsServer([key]);
  });
  afterAll(() => certs.stop());
  afterEach(async () => { await app?.stop(); app = null; });

  test("needs sign-in, returns runners, and never the token", async () => {
    const gitlab = Bun.serve({
      port: 0,
      fetch: (request) => (request.headers.get("authorization") === `Bearer ${TOKEN}`
        ? Response.json({ data: { group: { name: "Team", runners: { count: 0, nodes: [] } } } })
        : new Response("no", { status: 401 })),
    });
    try {
      const base = `http://127.0.0.1:${gitlab.port}`;
      app = await startApp({ usersJson: [{ name: "Phu Doan", email: "phu@example.com" }], teamDomain: certs.teamDomain, env: { GITLAB_URL: base, GITLAB_TOKEN: TOKEN } });
      const token = await signToken(key, claimsFor("phu@example.com", certs.teamDomain));
      const page = encodeURIComponent(`${base}/groups/team/-/runners`);
      expect((await app.request(`/api/board/embed?url=${page}`)).status).toBe(401);
      expect((await app.request(`/api/board/gitlab-runners?url=${page}`)).status).toBe(401);
      expect(await (await app.request(`/api/board/embed?url=${page}`, { token })).json()).toEqual({ kind: "gitlab-runners" });
      const runners = await app.request(`/api/board/gitlab-runners?url=${page}`, { token });
      expect(runners.status).toBe(200);
      expect(await runners.json()).toMatchObject({ name: "Team", runners: [] });
      expect((await app.request(`/api/board/gitlab-runners?url=${encodeURIComponent("http://other.example/groups/team/-/runners")}`, { token })).status).toBe(404);
      expect((await app.request("/api/board/embed?url=file:///etc/passwd", { token })).status).toBe(400);
      expect(app.output).not.toContain(TOKEN);
    } finally {
      gitlab.stop(true);
    }
  });
});
