// MCP LOYALTY: BAs (users.json "loyaltyEditor") save drafts and publish; everyone else reads published versions only.
import path from "node:path";
import { Database } from "bun:sqlite";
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
  const upload = (who, kind, content, baseVersion, { name = kind === "xlsx" ? "f.xlsx" : "f.html", description = "change" } = {}) => {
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
    expect((await call(ba, "create_file", { title: "x", categoryId: "mcp-loyalty", format: "html", content: "x" })).error.message).toContain("three fixed files");
    expect((await call(ba, "create_drawing", { title: "x", categoryId: "mcp-loyalty" })).error.message).toContain("three fixed files");
  });

  test("links are known before the first upload; only BAs can upload", async () => {
    const { body } = await api(dev, "GET", "/api/loyalty");
    expect(body).toMatchObject({ canEdit: false, hasEditors: true, files: { admin: { url: "https://files.test/mcp-loyalty-admin" }, xlsx: { url: "https://files.test/mcp-loyalty-xlsx" } } });
    expect((await upload(dev, "admin", "<p>dev</p>", 0)).status).toBe(403);
    expect((await upload(ba, "xlsx", "not a workbook", 0)).body.error).toContain("not a readable .xlsx");
    expect((await upload(ba, "admin", "<p>", 0, { name: "x.xlsx" })).status).toBe(400);
    expect((await upload(ba, "admin", "<h1>One</h1>", 0)).body).toMatchObject({ version: 1 });
    expect((await upload(ba, "xlsx", await makeXlsx(), 0)).body).toMatchObject({ version: 1 });
  });

  test("a draft is invisible to everyone but BAs", async () => {
    expect((await link(dev, "admin")).status).toBe(404);
    expect((await link(dev, "admin", "?version=1")).status).toBe(404);
    expect((await link(ba, "admin", "?version=1")).status).toBe(200);
    expect((await api(dev, "GET", "/api/loyalty")).body.files.admin.draftVersion).toBeUndefined();
    expect((await api(dev, "GET", "/api/loyalty/admin/versions")).body.versions).toEqual([]);
    expect((await call(dev, "read_file", { fileId: "mcp-loyalty-admin" })).error.code).toBe("FILE_NOT_FOUND");
    expect((await call(dev, "read_loyalty_excel")).error.message).toContain("not been published");
    expect((await call(dev, "read_loyalty_admin_html")).error.message).toContain("not been published");
    expect((await call(dev, "list_files", { categoryId: "mcp-loyalty" })).data.files).toEqual([]);
  });

  test("each file is published on its own, for MCP and its fixed link", async () => {
    expect((await api(dev, "POST", "/api/loyalty/admin/publish", { version: 1, note: "x" })).status).toBe(403);
    expect((await call(ba, "publish_loyalty_admin_html", { version: 1, note: "First" })).data.published).toMatchObject({ version: 1, note: "First", authorName: "Bao" });
    expect((await api(ba, "POST", "/api/loyalty/admin/publish", { version: 1, note: "again" })).body.code).toBe("no_changes");
    expect(await (await link(dev, "admin")).text()).toBe("<h1>One</h1>");
    // The Excel file is still a draft.
    expect((await link(dev, "xlsx")).status).toBe(404);
    expect((await call(dev, "read_loyalty_admin_html"))).toMatchObject({ source: "<h1>One</h1>", data: { version: 1, publishedVersion: 1, url: "https://files.test/mcp-loyalty-admin" } });
    expect((await call(dev, "read_loyalty_excel")).error.message).toContain("not been published");
    expect((await api(ba, "POST", "/api/loyalty/xlsx/publish", { version: 1, note: "Excel" })).status).toBe(201);
    const excel = await link(dev, "xlsx");
    expect(excel.headers.get("content-type")).toContain("spreadsheetml");
    expect(excel.headers.get("content-disposition")).toContain('filename="mcp-loyalty.xlsx"');
    expect(await cell(excel)).toBe(10);
    expect((await call(dev, "read_loyalty_excel")).data).toMatchObject({ version: 1, publishedVersion: 1, url: "https://files.test/mcp-loyalty-xlsx", sheets: [{ name: "Rules" }, { name: "Tiers" }] });
  });

  test("a BA's agent edits a draft while the dev's agent keeps reading the published version", async () => {
    const html = await call(ba, "edit_loyalty_admin_html", { baseVersion: 1, edits: [{ oldText: "One", newText: "Two" }], description: "Two" });
    expect(html.data).toMatchObject({ version: 2, draft: true });
    expect(html.data.next).toContain("publish_loyalty_admin_html ");
    expect((await call(ba, "edit_loyalty_admin_html", { baseVersion: 1, content: "<p>stale</p>", description: "x" })).error).toMatchObject({ code: "REVISION_CONFLICT", recommendedAction: "read_loyalty_admin_html" });
    expect((await call(ba, "edit_loyalty_admin_html", { baseVersion: 2, description: "x" })).error.message).toContain("either edits or content");
    expect((await call(ba, "read_loyalty_admin_html", { query: "Two" })).data.totalMatches).toBe(1);
    expect((await call(dev, "read_loyalty_admin_html")).source).toBe("<h1>One</h1>");
    const excel = await call(ba, "edit_loyalty_excel", { baseVersion: 1, changes: [{ sheet: "Rules", cell: "B3", value: 20 }], description: "Points" });
    expect(excel.data).toMatchObject({ version: 2, draft: true });
    expect(excel.data.warning).toContain("1 formula");

    expect((await call(ba, "read_file", { fileId: "mcp-loyalty-admin" }))).toMatchObject({ source: "<h1>Two</h1>", data: { version: 2, publishedVersion: 1 } });
    expect((await call(dev, "read_file", { fileId: "mcp-loyalty-admin" }))).toMatchObject({ source: "<h1>One</h1>", data: { version: 1, currentVersion: 1 } });
    expect((await call(dev, "search_file", { fileId: "mcp-loyalty-admin", query: "Two" })).data.totalMatches).toBe(0);
    expect((await call(dev, "read_file", { fileId: "mcp-loyalty-admin", version: 2 })).isError).toBe(true);
    expect((await call(dev, "list_file_versions", { fileId: "mcp-loyalty-admin" })).data.versions.map((v) => v.version)).toEqual([1]);
    expect((await call(dev, "read_loyalty_excel", { range: "B3" })).data).toMatchObject({ version: 1, rows: [{ cells: { B: 10 } }] });
    expect((await call(dev, "read_loyalty_excel", { version: 2 })).isError).toBe(true);
    expect(await cell(await link(dev, "xlsx"))).toBe(10);
    expect(await cell(await link(ba, "xlsx", "?version=2"))).toBe(20);

    expect((await call(ba, "publish_loyalty_admin_html", { version: 2, note: "Second" })).data.published.version).toBe(2);
    expect(await (await link(dev, "admin")).text()).toBe("<h1>Two</h1>");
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
    expect(await names(ba)).toEqual(expect.arrayContaining(["edit_loyalty_admin_html", "publish_loyalty_admin_html", "edit_loyalty_excel", "publish_loyalty_excel"]));
    const fileId = "mcp-loyalty-admin";
    const editWith = async (who) => (await call(who, "list_files", { categoryId: "mcp-loyalty" })).data.files.find((file) => file.fileId === fileId).editWith;
    expect([await editWith(ba), await editWith(dev)]).toEqual(["edit_file", null]);
    for (const [name, args] of [
      ["edit_file", { fileId, baseVersion: 2, edits: [{ oldText: "Two", newText: "x" }], description: "x" }],
      ["replace_file", { fileId, baseVersion: 2, content: "x", description: "x" }],
      ["restore_file_version", { fileId, baseVersion: 2, version: 1 }],
      ["edit_loyalty_admin_html", { baseVersion: 2, content: "x", description: "x" }],
      ["edit_loyalty_excel", { baseVersion: 2, changes: [{ sheet: "Rules", cell: "B3", value: 1 }], description: "x" }],
      ["publish_loyalty_admin_html", { version: 2, note: "x" }],
    ]) expect([name, (await call(dev, name, args)).error?.code]).toEqual([name, "READ_ONLY"]);
    expect((await api(dev, "POST", "/api/loyalty/admin/restore", { version: 1, baseVersion: 2 })).status).toBe(403);
    expect((await api(dev, "PATCH", "/api/slides/mcp-loyalty-admin", { title: "x" })).status).toBe(403);
    expect((await api(ba, "DELETE", "/api/slides/mcp-loyalty-admin")).status).toBe(409);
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

  test("the customer app design is a third, independent file with its own tools", async () => {
    expect((await call(dev, "read_loyalty_customer_html")).error.message).toContain("Customer app design has not been published");
    expect((await upload(ba, "customer", "<h1>App</h1>", 0)).body.version).toBe(1);
    const edited = await call(ba, "edit_loyalty_customer_html", { baseVersion: 1, content: "<h1>App 2</h1>", description: "x" });
    expect(edited.data).toMatchObject({ version: 2, draftUrl: "https://files.test/mcp-loyalty-customer?version=2" });
    expect(edited.data.next).toContain("publish_loyalty_customer_html ");
    expect((await call(ba, "edit_loyalty_customer_html", { baseVersion: 1, content: "x", description: "x" })).error.recommendedAction).toBe("read_loyalty_customer_html");
    expect((await call(ba, "publish_loyalty_customer_html", { version: 2, note: "App" })).data.published.version).toBe(2);
    expect((await call(dev, "read_loyalty_customer_html")).source).toBe("<h1>App 2</h1>");
    expect((await call(dev, "read_loyalty_admin_html")).source).toBe("<h1>Two</h1>");
    expect((await call(dev, "publish_loyalty_customer_html", { version: 2, note: "x" })).error.code).toBe("READ_ONLY");
  });

  test("a copy of one design cannot be uploaded over the other", async () => {
    const wrong = await upload(ba, "customer", "<h1>Admin</h1>", 2, { name: "mcp-loyalty-admin-v2.html" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toContain("copy of the Admin design");
    expect((await upload(ba, "customer", "<h1>App 3</h1>", 2, { name: "mcp-loyalty-customer-v2 (1).html" })).body.version).toBe(3);
  });

  test("saying what changed is optional", async () => {
    expect((await upload(ba, "customer", "<h1>App 4</h1>", 3, { description: "" })).body.state.files.customer.draft).toMatchObject({ version: 4, description: "New version" });
    expect((await api(ba, "POST", "/api/loyalty/customer/publish", { version: 4 })).body.published).toMatchObject({ version: 4, note: "" });
    expect((await upload(ba, "customer", "<h1>App 5</h1>", 4)).body.version).toBe(5);
  });

  test("a BA views a draft in the browser before publishing; nobody else can", async () => {
    const html = await link(ba, "customer", "?version=5");
    expect(html.headers.get("content-disposition")).toStartWith("inline");
    expect(await html.text()).toBe("<h1>App 5</h1>");
    expect((await link(dev, "customer", "?version=5")).status).toBe(404);

    const excel = await link(ba, "xlsx", "?version=4&view=1");
    expect(excel.headers.get("content-type")).toContain("text/html");
    expect(excel.headers.get("content-security-policy")).toContain("default-src 'none'");
    const page = await excel.text();
    expect(page).toContain("MCP Loyalty - Excel v4");
    expect(page).toContain('<td rowspan="1" colspan="3">Quy tắc tích điểm</td>');
    expect(page).toContain('title="=SUM(B3:B3)"');
    expect(page).toContain('href="#sheet-2">Tiers');
    expect(page).toContain('href="?version=4&amp;download=1"');
    expect((await link(dev, "xlsx", "?version=4&view=1")).status).toBe(404);
    // The fixed link itself still serves the workbook to other systems.
    expect((await link(dev, "xlsx")).headers.get("content-type")).toContain("spreadsheetml");
    expect((await link(dev, "xlsx", "?view=1")).headers.get("content-type")).toContain("text/html");
  });

  test("an agent lists the history and restores a version of any file", async () => {
    const history = async (who, file) => (await call(who, "list_loyalty_versions", { file })).data;
    const latest = (await history(ba, "excel")).versions[0].version;
    expect((await history(dev, "excel")).versions.map((item) => item.version)).toEqual([2, 1]);
    const old = Buffer.from(await (await link(ba, "xlsx", "?version=2")).arrayBuffer());
    expect((await call(ba, "restore_loyalty_version", { file: "excel", version: 2, baseVersion: latest - 1 })).error).toMatchObject({ code: "REVISION_CONFLICT", recommendedAction: "list_loyalty_versions" });
    const restored = (await call(ba, "restore_loyalty_version", { file: "excel", version: 2, baseVersion: latest })).data;
    expect(restored).toMatchObject({ version: latest + 1, draft: true, draftUrl: `https://files.test/mcp-loyalty-xlsx?version=${latest + 1}&view=1` });
    expect(Buffer.from(await (await link(ba, "xlsx", `?version=${latest + 1}`)).arrayBuffer()).equals(old)).toBe(true);
    const after = await history(ba, "excel");
    expect(after.publishedVersion).toBe(2);
    expect(after.versions[0]).toMatchObject({ version: latest + 1, description: "Restored v2", published: false });
    expect((await call(dev, "restore_loyalty_version", { file: "excel", version: 1, baseVersion: latest + 1 })).error.code).toBe("READ_ONLY");
    expect((await call(ba, "list_loyalty_versions", { file: "toString" })).error.code).toBe("INVALID_PAYLOAD");
    expect((await call(ba, "restore_loyalty_version", { file: "admin", version: 99, baseVersion: 2 })).isError).toBe(true);
  });

  test("a page of a design can be linked as a path", async () => {
    const go = async (pathname, method = "GET") => { const res = await app.request(pathname, { host: "files.test", token: dev.jwt, method }); return [res.status, res.headers.get("location")]; };
    expect(await go("/mcp-loyalty-admin/cus-10-02")).toEqual([302, "/mcp-loyalty-admin#/cus-10-02"]);
    expect(await go("/mcp-loyalty-customer/a/b%20c?version=2")).toEqual([302, "/mcp-loyalty-customer?version=2#/a/b%20c"]);
    expect(await go("/mcp-loyalty-admin/")).toEqual([302, "/mcp-loyalty-admin"]);
    expect(await go("/mcp-loyalty-admin//evil.test")).toEqual([302, "/mcp-loyalty-admin#//evil.test"]);
    for (const other of ["/mcp-loyalty-xlsx/x", "/some-file/x"]) expect((await go(other))[0]).toBe(404);
    expect((await go("/mcp-loyalty-admin/x", "POST"))[0]).toBe(405);
  });

  test("the single HTML file from before keeps its link, takes no changes, and a BA can delete it", async () => {
    const { slide } = await (await uploadFile(app, ba.jwt, { name: "old.html", content: "<h1>Old</h1>", categoryId: "ai" })).json();
    const db = new Database(path.join(app.dir, "data", "html-hub.sqlite"));
    db.exec("PRAGMA foreign_keys = OFF");
    for (const [table, column] of [["slides", "id"], ["upload_events", "slide_id"], ["slide_versions", "slide_id"]]) db.query(`UPDATE ${table} SET ${column} = 'mcp-loyalty-html' WHERE ${column} = $id`).run({ $id: slide.id });
    db.query("UPDATE slides SET category_id = 'mcp-loyalty' WHERE id = 'mcp-loyalty-html'").run();
    expect((await link(dev, "html")).status).toBe(404); // never published
    db.query("INSERT INTO loyalty_publications (slide_id, version, note, author_user_id) SELECT id, 1, 'x', owner_user_id FROM slides WHERE id = 'mcp-loyalty-html'").run();
    db.close();
    expect(await (await link(dev, "html")).text()).toBe("<h1>Old</h1>");
    const edit = await call(ba, "edit_file", { fileId: "mcp-loyalty-html", baseVersion: 1, edits: [{ oldText: "Old", newText: "x" }], description: "x" });
    expect(edit.error).toMatchObject({ code: "READ_ONLY" });
    expect(edit.error.message).toContain("replaced it");
    expect((await upload(ba, "html", "x", 1)).status).toBe(404);
    expect((await api(dev, "DELETE", "/api/slides/mcp-loyalty-html")).status).toBe(403);
    expect((await api(ba, "DELETE", "/api/slides/mcp-loyalty-html")).status).toBe(200);
    expect((await link(dev, "html")).status).toBe(404);
  });
});
