// MCP LOYALTY: BAs (users.json "loyaltyEditor") save drafts and publish; everyone else reads published versions only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { APP_HOST, claimsFor, generateSigningKey, signToken, startApp, startCertsServer, uploadFile } from "./helpers.js";
import { makeXlsx } from "./fixtures/make-xlsx.js";
import { openWorkbook } from "../src/xlsx.js";

describe("MCP LOYALTY", () => {
  let certs, app, ba, ba2, dev;

  const rpc = async (who, method, params = {}) => (await (await app.request("/mcp", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${who.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })).json()).result;
  const call = async (who, name, args = {}) => {
    const result = await rpc(who, "tools/call", { name, arguments: args });
    const data = JSON.parse(result.content[0].text);
    return { isError: Boolean(result.isError), data, error: data.error, source: result.content[1]?.text };
  };
  const api = async (who, method, pathname, body) => {
    const form = body instanceof FormData;
    const res = await app.request(pathname, {
      method, token: who.jwt, origin: `https://${APP_HOST}`, body: body && !form ? JSON.stringify(body) : body,
      headers: body && !form ? { "content-type": "application/json" } : {},
    });
    return { status: res.status, body: await res.json() };
  };
  const upload = (who, kind, content, baseVersion, { name = `f.${kind}`, description = "change" } = {}) => {
    const form = new FormData();
    form.set("file", new File([content], name));
    form.set("baseVersion", String(baseVersion));
    form.set("description", description);
    return api(who, "POST", `/api/loyalty/${kind}/versions`, form);
  };
  const link = (who, kind, query = "") => app.request(`/mcp-loyalty-${kind}${query}`, { host: "files.test", token: who.jwt });
  const cell = async (res) => (await openWorkbook(Buffer.from(await res.arrayBuffer()))).read({ range: "B3" }).rows[0].cells.B;

  beforeAll(async () => {
    const key = await generateSigningKey();
    certs = startCertsServer([key]);
    app = await startApp({
      usersJson: [
        { name: "Bao", emails: ["ba@hub.test"], loyaltyEditor: true },
        { name: "Binh", emails: ["ba2@hub.test"], loyaltyEditor: true },
        { name: "Dev", emails: ["dev@hub.test"], loyaltyEditor: "true" }, // only a real true counts
      ],
      teamDomain: certs.teamDomain,
      env: { MCP_ENABLED: undefined },
    });
    [ba, ba2, dev] = await Promise.all(["ba@hub.test", "ba2@hub.test", "dev@hub.test"].map(async (email) => {
      const jwt = await signToken(key, claimsFor(email, certs.teamDomain));
      const res = await app.request("/api/mcp/tokens", { method: "POST", token: jwt, origin: `https://${APP_HOST}`, headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "t" }) });
      return { jwt, token: (await res.json()).token.token };
    }));
  });
  afterAll(async () => {
    await app?.stop();
    certs?.stop();
  });

  test("the category exists, cannot be deleted, and takes no other files", async () => {
    const { categories } = (await api(dev, "GET", "/api/categories")).body;
    expect(categories.find((category) => category.id === "mcp-loyalty")).toMatchObject({ name: "MCP LOYALTY", slideCount: 0 });
    expect((await api(ba, "DELETE", "/api/categories/mcp-loyalty", {})).status).toBe(409);
    expect((await uploadFile(app, ba.jwt, { name: "a.html", content: "<p>", categoryId: "mcp-loyalty" })).status).toBe(400);
    expect((await api(ba, "POST", "/api/drawings", { title: "x", categoryId: "mcp-loyalty" })).status).toBe(400);
    expect((await call(ba, "create_file", { title: "x", categoryId: "mcp-loyalty", format: "html", content: "x" })).error.message).toContain("two fixed files");
    expect((await call(ba, "create_drawing", { title: "x", categoryId: "mcp-loyalty" })).error.message).toContain("two fixed files");
  });

  test("links are known before the first upload; only BAs can upload", async () => {
    const { body } = await api(dev, "GET", "/api/loyalty");
    expect(body).toMatchObject({ canEdit: false, hasEditors: true, files: { html: { url: "https://files.test/mcp-loyalty-html" }, xlsx: { url: "https://files.test/mcp-loyalty-xlsx" } } });
    expect((await upload(dev, "html", "<p>dev</p>", 0)).status).toBe(403);
    expect((await upload(ba, "xlsx", "not a workbook", 0)).body.error).toContain("not a readable .xlsx");
    expect((await upload(ba, "html", "<p>", 0, { name: "x.xlsx" })).status).toBe(400);
    expect((await upload(ba, "html", "<h1>One</h1>", 0)).body).toMatchObject({ version: 1 });
    expect((await upload(ba, "xlsx", await makeXlsx(), 0)).body).toMatchObject({ version: 1 });
  });

  test("a draft is invisible to everyone but BAs", async () => {
    expect((await link(dev, "html")).status).toBe(404);
    expect((await link(dev, "html", "?version=1")).status).toBe(404);
    expect((await link(ba, "html", "?version=1")).status).toBe(200);
    expect((await api(dev, "GET", "/api/loyalty")).body.files.html.draftVersion).toBeUndefined();
    expect((await api(dev, "GET", "/api/loyalty/html/versions")).body.versions).toEqual([]);
    expect((await call(dev, "read_file", { fileId: "mcp-loyalty-html" })).error.code).toBe("FILE_NOT_FOUND");
    expect((await call(dev, "read_loyalty_excel")).error.message).toContain("not been published");
    expect((await call(dev, "read_loyalty_html")).error.message).toContain("not been published");
    expect((await call(dev, "list_files", { categoryId: "mcp-loyalty" })).data.files).toEqual([]);
  });

  test("each file is published on its own, for MCP and its fixed link", async () => {
    expect((await api(dev, "POST", "/api/loyalty/html/publish", { version: 1, note: "x" })).status).toBe(403);
    expect((await call(ba, "publish_loyalty_html", { version: 1 })).error.code).toBe("INVALID_PAYLOAD");
    expect((await call(ba, "publish_loyalty_html", { version: 1, note: "First" })).data.published).toMatchObject({ version: 1, note: "First", authorName: "Bao" });
    expect((await api(ba, "POST", "/api/loyalty/html/publish", { version: 1, note: "again" })).body.code).toBe("no_changes");
    expect(await (await link(dev, "html")).text()).toBe("<h1>One</h1>");
    // The Excel file is still a draft.
    expect((await link(dev, "xlsx")).status).toBe(404);
    expect((await call(dev, "read_loyalty_html"))).toMatchObject({ source: "<h1>One</h1>", data: { version: 1, publishedVersion: 1, url: "https://files.test/mcp-loyalty-html" } });
    expect((await call(dev, "read_loyalty_excel")).error.message).toContain("not been published");
    expect((await api(ba, "POST", "/api/loyalty/xlsx/publish", { version: 1, note: "Excel" })).status).toBe(201);
    const excel = await link(dev, "xlsx");
    expect(excel.headers.get("content-type")).toContain("spreadsheetml");
    expect(excel.headers.get("content-disposition")).toContain('filename="mcp-loyalty.xlsx"');
    expect(await cell(excel)).toBe(10);
    expect((await call(dev, "read_loyalty_excel")).data).toMatchObject({ version: 1, publishedVersion: 1, url: "https://files.test/mcp-loyalty-xlsx", sheets: [{ name: "Rules" }, { name: "Tiers" }] });
  });

  test("a BA's agent edits a draft while the dev's agent keeps reading the published version", async () => {
    const html = await call(ba, "edit_loyalty_html", { baseVersion: 1, edits: [{ oldText: "One", newText: "Two" }], description: "Two" });
    expect(html.data).toMatchObject({ version: 2, draft: true });
    expect(html.data.next).toContain("publish_loyalty_html ");
    expect((await call(ba, "edit_loyalty_html", { baseVersion: 1, content: "<p>stale</p>", description: "x" })).error).toMatchObject({ code: "REVISION_CONFLICT", recommendedAction: "read_loyalty_html" });
    expect((await call(ba, "edit_loyalty_html", { baseVersion: 2, description: "x" })).error.message).toContain("either edits or content");
    expect((await call(ba, "read_loyalty_html", { query: "Two" })).data.totalMatches).toBe(1);
    expect((await call(dev, "read_loyalty_html")).source).toBe("<h1>One</h1>");
    const excel = await call(ba, "edit_loyalty_excel", { baseVersion: 1, changes: [{ sheet: "Rules", cell: "B3", value: 20 }], description: "Points" });
    expect(excel.data).toMatchObject({ version: 2, draft: true });
    expect(excel.data.warning).toContain("1 formula");

    expect((await call(ba, "read_file", { fileId: "mcp-loyalty-html" }))).toMatchObject({ source: "<h1>Two</h1>", data: { version: 2, publishedVersion: 1 } });
    expect((await call(dev, "read_file", { fileId: "mcp-loyalty-html" }))).toMatchObject({ source: "<h1>One</h1>", data: { version: 1, currentVersion: 1 } });
    expect((await call(dev, "search_file", { fileId: "mcp-loyalty-html", query: "Two" })).data.totalMatches).toBe(0);
    expect((await call(dev, "read_file", { fileId: "mcp-loyalty-html", version: 2 })).isError).toBe(true);
    expect((await call(dev, "list_file_versions", { fileId: "mcp-loyalty-html" })).data.versions.map((v) => v.version)).toEqual([1]);
    expect((await call(dev, "read_loyalty_excel", { range: "B3" })).data).toMatchObject({ version: 1, rows: [{ cells: { B: 10 } }] });
    expect((await call(dev, "read_loyalty_excel", { version: 2 })).isError).toBe(true);
    expect(await cell(await link(dev, "xlsx"))).toBe(10);
    expect(await cell(await link(ba, "xlsx", "?version=2"))).toBe(20);

    expect((await call(ba, "publish_loyalty_html", { version: 2, note: "Second" })).data.published.version).toBe(2);
    expect(await (await link(dev, "html")).text()).toBe("<h1>Two</h1>");
    expect(await cell(await link(dev, "xlsx"))).toBe(10); // publishing one file leaves the other alone
    expect((await call(ba, "publish_loyalty_excel", { version: 2, note: "Second" })).data.published.version).toBe(2);
    expect(await cell(await link(dev, "xlsx"))).toBe(20);
    // An agent half way through the old version can finish reading it.
    expect((await call(dev, "read_loyalty_excel", { version: 1, range: "B3" })).data.rows[0].cells.B).toBe(10);
  });

  test("a dev's agent cannot change anything, and is not offered the tools", async () => {
    const names = async (who) => (await rpc(who, "tools/list")).tools.map((tool) => tool.name);
    expect(await names(dev)).toContain("read_loyalty_excel");
    expect(await names(dev)).not.toContain("edit_loyalty_excel");
    expect(await names(ba)).toEqual(expect.arrayContaining(["edit_loyalty_html", "publish_loyalty_html", "edit_loyalty_excel", "publish_loyalty_excel"]));
    const fileId = "mcp-loyalty-html";
    const editWith = async (who) => (await call(who, "list_files", { categoryId: "mcp-loyalty" })).data.files.find((file) => file.fileId === fileId).editWith;
    expect([await editWith(ba), await editWith(dev)]).toEqual(["edit_file", null]);
    for (const [name, args] of [
      ["edit_file", { fileId, baseVersion: 2, edits: [{ oldText: "Two", newText: "x" }], description: "x" }],
      ["replace_file", { fileId, baseVersion: 2, content: "x", description: "x" }],
      ["restore_file_version", { fileId, baseVersion: 2, version: 1 }],
      ["edit_loyalty_html", { baseVersion: 2, content: "x", description: "x" }],
      ["edit_loyalty_excel", { baseVersion: 2, changes: [{ sheet: "Rules", cell: "B3", value: 1 }], description: "x" }],
      ["publish_loyalty_html", { version: 2, note: "x" }],
    ]) expect([name, (await call(dev, name, args)).error?.code]).toEqual([name, "READ_ONLY"]);
    expect((await api(dev, "POST", "/api/loyalty/html/restore", { version: 1, baseVersion: 2 })).status).toBe(403);
    expect((await api(dev, "PATCH", "/api/slides/mcp-loyalty-html", { title: "x" })).status).toBe(403);
    expect((await api(ba, "DELETE", "/api/slides/mcp-loyalty-html")).status).toBe(409);
  });

  test("two BAs: the second save on an old version is refused, by web and by agent", async () => {
    expect((await call(ba, "edit_loyalty_excel", { baseVersion: 2, changes: [{ sheet: "Rules", cell: "B3", value: 30 }], description: "Agent change" })).data.version).toBe(3);
    const web = await upload(ba2, "xlsx", await makeXlsx(), 2);
    expect(web.status).toBe(409);
    expect(web.body).toMatchObject({ code: "conflict", currentVersion: 3 });
    expect(web.body.error).toContain('Bao saved it: "Agent change"');
    expect((await call(ba2, "edit_loyalty_excel", { baseVersion: 2, changes: [{ sheet: "Rules", cell: "B3", value: 31 }], description: "x" })).error.code).toBe("REVISION_CONFLICT");
    const race = await Promise.all([ba, ba2].map((who, i) => call(who, "edit_loyalty_excel", { baseVersion: 3, changes: [{ sheet: "Rules", cell: "B3", value: 40 + i }], description: "race" })));
    expect(race.filter((result) => result.isError).map((result) => result.error.code)).toEqual(["REVISION_CONFLICT"]);
    // Publishing a version that is no longer the latest is refused too.
    expect((await call(ba, "publish_loyalty_excel", { version: 3, note: "x" })).error.code).toBe("REVISION_CONFLICT");
  });

  test("restore brings an old version back as a new draft; links stay the same", async () => {
    const restored = await api(ba, "POST", "/api/loyalty/xlsx/restore", { version: 1, baseVersion: 4 });
    expect(restored.body).toMatchObject({ version: 5, state: { files: { xlsx: { url: "https://files.test/mcp-loyalty-xlsx", draftVersion: 5, publishedVersion: 2 } } } });
    expect((await link(ba, "xlsx", "?version=5")).headers.get("content-disposition")).toContain("mcp-loyalty-v5.xlsx");
  });
});
