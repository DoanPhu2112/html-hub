// Google Sheets on the hub: links in any category, and a Sheet as the MCP LOYALTY Excel file behind its fixed link.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { parseGoogleUrl, renderGooglePage } from "../src/google-files.js";
import { createSheetFetcher, parseSheetUrl, SHEET } from "../src/google-sheets.js";
import { openWorkbook } from "../src/xlsx.js";
import { makeXlsx } from "./fixtures/make-xlsx.js";
import { APP_HOST, claimsFor, generateSigningKey, signToken, startApp, startCertsServer } from "./helpers.js";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const SHARED = "1SharedSheet_aaaaaaaaaaaaaaaa";
const PRIVATE = "1PrivateSheet_aaaaaaaaaaaaaaa";
const HTML = "1HtmlAnswer_aaaaaaaaaaaaaaaaa";
const sheet = (id) => `https://docs.google.com/spreadsheets/d/${id}/edit`;

/** Stands in for docs.google.com: a shared Sheet redirects to its file, a private one to a sign-in page elsewhere. */
function startFakeGoogle() {
  const state = { title: "Quy tắc tích điểm", hits: 0 };
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/file") return new Response(await makeXlsx({ title: state.title }), { headers: { "content-type": XLSX } });
      const id = pathname.match(/^\/spreadsheets\/d\/([^/]+)\/export$/)?.[1];
      if (!id || searchParams.get("format") !== "xlsx") return new Response("no", { status: 404 });
      state.hits += 1;
      if (id === SHARED) return Response.redirect("/file", 307);
      if (id === PRIVATE) return Response.redirect("https://accounts.google.com/ServiceLogin", 302);
      if (id === HTML) return new Response("<p>sign in</p>", { headers: { "content-type": "text/html" } });
      return new Response("no", { status: 404 });
    },
  });
  return { origin: server.url.origin, state, stop: () => server.stop(true) };
}

test("only links to a Google Sheet are accepted, and they are cleaned", () => {
  expect(parseSheetUrl(` https://docs.google.com/spreadsheets/d/${SHARED}/edit?usp=sharing&x=1#gid=12 `)).toBe(`${sheet(SHARED)}#gid=12`);
  expect(parseSheetUrl(`https://docs.google.com/spreadsheets/u/1/d/${SHARED}/edit?gid=7#gid=7`)).toBe(`${sheet(SHARED)}#gid=7`);
  expect(parseSheetUrl(`https://docs.google.com/spreadsheets/d/${SHARED}`)).toBe(sheet(SHARED));
  for (const bad of ["", null, "x", `http://docs.google.com/spreadsheets/d/${SHARED}/edit`, `https://docs.google.com.evil.test/spreadsheets/d/${SHARED}/edit`,
    `https://docs.google.com@evil.test/spreadsheets/d/${SHARED}/edit`, `https://docs.google.com/document/d/${SHARED}/edit`,
    `https://docs.google.com/spreadsheets/d/e/2PACX-aaaaaaaaaaaaaaaaaaaaaa/pubhtml`, "javascript:alert(1)"]) expect(parseSheetUrl(bad)).toBeNull();
});

test("links to Docs and Slides are cleaned, keeping the place they point at", () => {
  const link = (value) => parseGoogleUrl(value)?.url ?? null;
  const base = `https://docs.google.com/document/d/${SHARED}/edit`;
  const slides = `https://docs.google.com/presentation/d/${SHARED}/edit`;
  expect(link(`${base}?usp=sharing&tab=t.0#heading=h.a1b2`)).toBe(`${base}?tab=t.0#heading=h.a1b2`);
  expect(link(`https://docs.google.com/document/u/0/d/${SHARED}/preview`)).toBe(base);
  expect(link(`${base}?tab=t.0%22%3E#heading=x`)).toBe(base);
  expect(link(`${slides}?slide=id.g12_0_1#slide=id.g12_0_1`)).toBe(`${slides}#slide=id.g12_0_1`);
  for (const bad of [`https://docs.google.com/forms/d/${SHARED}/edit`, `https://drive.google.com/file/d/${SHARED}/view`,
    "https://docs.google.com/document/d/e/2PACX-aaaaaaaaaaaaaaaaaaaaaa/pub"]) expect(link(bad)).toBeNull();
});

test("the title cannot inject HTML into the page", () => {
  const html = renderGooglePage({ kind: SHEET, title: '"><script>x</script>', url: sheet(SHARED) });
  expect(html).not.toContain("<script");
});

describe("fetching", () => {
  let google;
  beforeAll(() => { google = startFakeGoogle(); });
  afterAll(() => google.stop());

  test("a shared Sheet, with one download for several reads", async () => {
    const fetchSheet = createSheetFetcher({ origin: google.origin, maxBytes: 1e6 });
    google.state.hits = 0;
    const [a, b] = await Promise.all([fetchSheet(sheet(SHARED)), fetchSheet(`${sheet(SHARED)}#gid=1`)]);
    expect((await openWorkbook(a)).sheets()[0].name).toBe("Rules");
    expect(b).toBe(a);
    expect(google.state.hits).toBe(1);
  });
  test("private, missing, odd and too large answers are refused, and not remembered", async () => {
    const fetchSheet = createSheetFetcher({ origin: google.origin, maxBytes: 1e6 });
    for (const id of [PRIVATE, HTML, "1Missing_aaaaaaaaaaaaaaaaaaaa"]) await expect(fetchSheet(sheet(id))).rejects.toThrow("Anyone with the link");
    google.state.hits = 0;
    await expect(fetchSheet(sheet(PRIVATE))).rejects.toThrow();
    expect(google.state.hits).toBe(1);
    await expect(createSheetFetcher({ origin: google.origin, maxBytes: 100 })(sheet(SHARED))).rejects.toThrow("too large");
    await expect(createSheetFetcher({ origin: "http://127.0.0.1:1", maxBytes: 100 })(sheet(SHARED))).rejects.toThrow("could not be reached");
  });
});

describe("on the hub", () => {
  let certs, app, google, ba, dev;

  const api = async (who, method, pathname, body) => {
    const form = body instanceof FormData;
    const res = await app.request(pathname, { method, token: who.jwt, origin: `https://${APP_HOST}`, body: body && !form ? JSON.stringify(body) : body, headers: body && !form ? { "content-type": "application/json" } : {} });
    return { status: res.status, body: await res.json() };
  };
  const call = async (who, name, args = {}) => {
    const res = await app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${who.token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return JSON.parse((await res.json()).result.content[0].text);
  };
  const file = (who, pathname, headers = {}) => app.request(pathname, { host: "files.test", token: who?.jwt, headers, redirect: "manual" });
  const browser = { "sec-fetch-dest": "document" };
  const connect = (who, url) => api(who, "POST", "/api/loyalty/xlsx/sheet", { url });
  const publishV1 = async () => {
    const form = new FormData();
    form.set("file", new File([await makeXlsx({ title: "from the hub" })], "f.xlsx"));
    form.set("baseVersion", "0");
    expect((await api(ba, "POST", "/api/loyalty/xlsx/versions", form)).status).toBe(201);
    expect((await api(ba, "POST", "/api/loyalty/xlsx/publish", { version: 1 })).status).toBe(201);
  };

  beforeEach(async () => {
    await app?.stop();
    certs?.stop();
    google?.stop();
    google = startFakeGoogle();
    const key = await generateSigningKey();
    certs = startCertsServer([key]);
    app = await startApp({
      usersJson: [{ name: "Bao", emails: ["ba@hub.test"], loyaltyEditor: true }, { name: "Dev", emails: ["dev@hub.test"] }],
      teamDomain: certs.teamDomain,
      env: { MCP_ENABLED: undefined, GOOGLE_SHEETS_ORIGIN: google.origin },
    });
    [ba, dev] = await Promise.all(["ba@hub.test", "dev@hub.test"].map(async (email) => {
      const jwt = await signToken(key, claimsFor(email, certs.teamDomain));
      const res = await app.request("/api/mcp/tokens", { method: "POST", token: jwt, origin: `https://${APP_HOST}`, headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "t" }) });
      return { jwt, token: (await res.json()).token.token };
    }));
  });
  afterAll(async () => {
    await app?.stop();
    certs?.stop();
    google?.stop();
  });

  test("a Sheet in a normal category opens inside a hub page", async () => {
    const [category] = (await api(dev, "GET", "/api/categories")).body.categories.filter((item) => item.id !== "mcp-loyalty");
    const add = (body) => api(dev, "POST", "/api/google-files", { title: "Giá <b>", categoryId: category.id, url: `${sheet(PRIVATE)}?usp=sharing`, ...body });
    expect((await add({ url: "https://example.com/x" })).body.error).toContain("not a Google Sheets, Google Docs or Google Slides link");
    expect((await add({ title: " " })).status).toBe(400);
    expect((await add({ categoryId: "mcp-loyalty" })).status).toBe(400);
    const { status, body: { slide } } = await add({});
    expect(status).toBe(201);
    expect(slide).toMatchObject({ fileType: "GSHEET", googleUrl: sheet(PRIVATE), ownerName: "Dev" });

    const page = await file(dev, `/${slide.id}`, browser);
    expect(page.headers.get("content-security-policy")).toContain("frame-src https://docs.google.com https://accounts.google.com https://*.googleusercontent.com;");
    const html = await page.text();
    expect(html).toContain(`<iframe src="${sheet(PRIVATE)}"`);
    expect(html).toContain("Giá &lt;b&gt;");
    // The person's browser downloads with their own Google account, so a private Sheet works too.
    const download = await file(dev, `/${slide.id}?download=1`, browser);
    expect([download.status, download.headers.get("location")]).toEqual([302, `https://docs.google.com/spreadsheets/d/${PRIVATE}/export?format=xlsx`]);
    expect((await file(null, `/${slide.id}`)).status).toBe(401);

    expect((await call(dev, "list_files", { query: "Giá" })).files[0]).toMatchObject({ fileId: slide.id, googleSheetUrl: sheet(PRIVATE) });
    expect((await call(dev, "list_files", { query: "Giá" })).files[0].howToEdit).toContain(sheet(PRIVATE));
    const refused = (await call(dev, "read_file", { fileId: slide.id })).error.message;
    expect(refused).toContain(sheet(PRIVATE));
    expect(refused).toContain("do not ask the user to switch tools");
    expect((await api(dev, "DELETE", `/api/slides/${slide.id}`)).status).toBe(200);
    expect((await file(dev, `/${slide.id}`)).status).toBe(404);
  });

  test.each([
    ["GDOC", "document", "docx", "googleDocUrl", "add_google_doc", "Google Docs", "?tab=t.0#heading=h.abc1"],
    ["GSLIDES", "presentation", "pptx", "googleSlidesUrl", "add_google_slides", "Google Slides", "#slide=id.p3"],
  ])("a %s works like a Sheet, on the website and for agents", async (fileType, path, extension, urlKey, tool, app_, place) => {
    const { categories } = await call(dev, "list_files");
    const categoryId = categories.find((item) => item.id !== "mcp-loyalty").id;
    const url = `https://docs.google.com/${path}/d/${PRIVATE}/edit${place}`;
    const { status, body: { slide } } = await api(dev, "POST", "/api/google-files", { title: "Kế hoạch", categoryId, url });
    expect(status).toBe(201);
    expect(slide).toMatchObject({ fileType, googleUrl: url });
    const html = await (await file(ba, `/${slide.id}`, browser)).text();
    expect(html).toContain(`<iframe src="${url}"`);
    expect(html).toContain(`Open in ${app_}`);
    const download = await file(dev, `/${slide.id}?download=1`, browser);
    expect([download.status, download.headers.get("location")]).toEqual([302, `https://docs.google.com/${path}/d/${PRIVATE}/export?format=${extension}`]);

    const created = await call(dev, tool, { title: "Từ agent", categoryId, url });
    expect(created).toMatchObject({ fileType, [urlKey]: url });
    expect(created.howToEdit).toContain("Google Drive connector");
    expect((await call(dev, "read_file", { fileId: created.fileId })).error.message).toContain(url);
    expect((await call(dev, tool, { title: "x", categoryId, url: sheet(PRIVATE) })).error.message).toContain(`not a ${app_} link`);
    // MCP LOYALTY takes neither: its category is fixed, and its Excel file can only be a Sheet.
    expect((await call(dev, tool, { title: "x", categoryId: "mcp-loyalty", url })).error.message).toContain("three fixed files");
    expect((await connect(ba, url)).status).toBe(400);
  });

  test("an agent puts a Sheet on the hub from its link", async () => {
    const { categories } = await call(dev, "list_files");
    const categoryId = categories.find((item) => item.id !== "mcp-loyalty").id;
    const add = (args) => call(dev, "add_google_sheet", { title: "Bảng giá", categoryId, url: `${sheet(PRIVATE)}?usp=sharing#gid=3`, tags: ["Giá"], ...args });
    expect((await add({ url: "https://example.com" })).error.message).toContain("not a Google Sheets link");
    expect((await add({ categoryId: "mcp-loyalty" })).error.message).toContain("three fixed files");
    expect((await add({ categoryId: "nope" })).error.message).toContain("Unknown category");
    const created = await add();
    expect(created).toMatchObject({ title: "Bảng giá", fileType: "GSHEET", ownerName: "Dev", tags: ["Giá"], googleSheetUrl: `${sheet(PRIVATE)}#gid=3` });
    expect(created.howToEdit).toContain("Google Drive");
    expect(created.url).toBe(`https://files.test/${created.fileId}`);
    expect(await (await file(ba, `/${created.fileId}`)).text()).toContain("<iframe");
  });

  test("the MCP LOYALTY Excel link stays the same while it is a Google Sheet", async () => {
    await publishV1();
    expect((await connect(dev, sheet(SHARED))).status).toBe(403);
    expect((await connect(ba, "https://example.com")).status).toBe(400);
    expect((await connect(ba, sheet(PRIVATE))).body.error).toContain("Anyone with the link");
    expect((await api(ba, "GET", "/api/loyalty")).body.files.xlsx.googleSheet).toBeNull();
    const connected = await connect(ba, sheet(SHARED));
    expect(connected.body.state.files.xlsx.googleSheet).toMatchObject({ url: sheet(SHARED), authorName: "Bao" });

    // People see the Sheet; other systems get the file, as before.
    expect(await (await file(dev, "/mcp-loyalty-xlsx", browser)).text()).toContain(`<iframe src="${sheet(SHARED)}"`);
    expect(await (await file(dev, "/mcp-loyalty-xlsx?view=1")).text()).toContain("<iframe");
    const res = await file(dev, "/mcp-loyalty-xlsx");
    expect(res.headers.get("content-type")).toBe(XLSX);
    expect((await openWorkbook(Buffer.from(await res.arrayBuffer()))).read().rows[0].cells.A).toBe("Quy tắc tích điểm");
    expect((await file(null, "/mcp-loyalty-xlsx")).status).toBe(401);
    // A published version can still be opened by its number.
    const old = await file(dev, "/mcp-loyalty-xlsx?version=1");
    expect((await openWorkbook(Buffer.from(await old.arrayBuffer()))).read().rows[0].cells.A).toBe("from the hub");

    const read = await call(dev, "read_loyalty_excel");
    expect(read).toMatchObject({ googleSheetUrl: sheet(SHARED), url: "https://files.test/mcp-loyalty-xlsx" });
    expect(read.rows[0].cells.A).toBe("Quy tắc tích điểm");
    expect((await call(dev, "read_loyalty_excel", { version: 1 })).rows[0].cells.A).toBe("from the hub");

    // A BA's agent learns how to change the Sheet before trying; a reader's agent is not told to.
    expect((await call(ba, "read_loyalty_excel")).howToEdit).toContain("Google Sheets connector");
    expect(read.howToEdit).toBeUndefined();

    // The hub's own versions cannot change behind the Sheet.
    expect((await call(ba, "edit_loyalty_excel", { baseVersion: 1, description: "x", changes: [{ sheet: "Rules", cell: "B3", value: 1 }] })).error.message).toContain(sheet(SHARED));
    expect((await call(ba, "publish_loyalty_excel", { version: 1 })).error.message).toContain("Google Sheet");
    expect((await call(ba, "restore_loyalty_version", { file: "excel", version: 1, baseVersion: 1 })).error.message).toContain("Google Sheet");

    expect((await connect(dev, null)).status).toBe(403);
    expect((await connect(ba, null)).body.state.files.xlsx.googleSheet).toBeNull();
    expect((await call(dev, "read_loyalty_excel")).rows[0].cells.A).toBe("from the hub");
  });

  test("works without any uploaded Excel file", async () => {
    expect((await connect(ba, sheet(SHARED))).status).toBe(200);
    expect((await call(dev, "read_loyalty_excel")).rows[0].cells.A).toBe("Quy tắc tích điểm");
    expect((await file(dev, "/mcp-loyalty-xlsx?view=1")).status).toBe(200);
  });
});
