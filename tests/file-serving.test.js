import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { APP_HOST, FILES_HOST, claimsFor, generateSigningKey, signToken, startApp, startCertsServer, uploadFile } from "./helpers.js";

const USERS = [{ name: "Phu Doan", email: "phu@example.com" }];
const MARKER = "uploaded-deck-marker-7f3a";
const HTML = `<!doctype html><script>fetch('/api/slides')</script><h1>${MARKER}</h1>`;

let key;
let certs;
let app;
let token;

beforeAll(async () => {
  key = await generateSigningKey("key-1");
  certs = startCertsServer([key]);
});

afterAll(() => certs.stop());

afterEach(async () => {
  if (app) await app.stop();
  app = null;
});

async function startWithToken() {
  app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
  token = await signToken(key, claimsFor("phu@example.com", certs.teamDomain));
}

async function upload(name, content = "file-body") {
  const response = await uploadFile(app, token, { name, content, categoryId: "ai" });
  expect(response.status).toBe(201);
  return (await response.json()).slide;
}

/** A minimal valid .docx: one Heading 1 and one paragraph. */
async function makeDocx(heading, paragraph) {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${heading}</w:t></w:r></w:p><w:p><w:r><w:t>${paragraph}</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generateAsync({ type: "uint8array" });
}

/** A small .pptx: a title inheriting its position from the layout, a coloured shape with a link, and a hidden slide. */
async function makePptx() {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const ns = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${office}" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"`;
  const rels = (list) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([id, type, target, mode]) => `<Relationship Id="${id}" Type="${office}/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ""}/>`).join("")}</Relationships>`;
  const sp = (ph, props, body) => `<p:sp><p:nvSpPr><p:cNvPr id="2" name="x"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr>${props}</p:spPr><p:txBody><a:bodyPr/>${body}</p:txBody></p:sp>`;
  const xfrm = '<a:xfrm><a:off x="1000000" y="500000"/><a:ext cx="5000000" cy="1000000"/></a:xfrm>';
  const tree = (shapes) => `<p:cSld><p:spTree>${shapes}</p:spTree></p:cSld>`;
  const title = '<p:ph type="title"/>';
  const link = (id, text) => `<a:r><a:rPr><a:hlinkClick r:id="${id}"/></a:rPr><a:t>${text}</a:t></a:r>`;
  zip.file("_rels/.rels", rels([["rId1", "officeDocument", "ppt/presentation.xml"]]));
  zip.file("ppt/presentation.xml", `<p:presentation ${ns}><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst><p:sldSz cx="10000000" cy="5000000"/></p:presentation>`);
  zip.file("ppt/_rels/presentation.xml.rels", rels([["rId1", "slide", "slides/slide1.xml"], ["rId2", "slide", "slides/slide2.xml"]]));
  zip.file("ppt/slideLayouts/slideLayout1.xml", `<p:sldLayout ${ns}>${tree(sp(title, xfrm, "<a:p><a:r><a:t>layout-prompt</a:t></a:r></a:p>"))}</p:sldLayout>`);
  zip.file("ppt/slides/slide1.xml", `<p:sld ${ns}>${tree(
    sp(title, "", "<a:p><a:r><a:t>Tiêu đề &lt;script&gt;alert(1)&lt;/script&gt;</a:t></a:r></a:p>")
    + sp("", `${xfrm}<a:prstGeom prst="ellipse"/><a:solidFill><a:srgbClr val="FF8000"/></a:solidFill>`, `<a:p>${link("rId2", "good-link")}${link("rId3", "bad-link")}</a:p>`)
  )}</p:sld>`);
  zip.file("ppt/slides/_rels/slide1.xml.rels", rels([
    ["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
    ["rId2", "hyperlink", "https://example.com/?a=1&amp;b=2", "External"],
    ["rId3", "hyperlink", "javascript:alert(1)", "External"],
  ]));
  zip.file("ppt/slides/slide2.xml", `<p:sld ${ns} show="0">${tree(sp("", xfrm, "<a:p><a:r><a:t>hidden-slide</a:t></a:r></a:p>"))}</p:sld>`);
  return zip.generateAsync({ type: "uint8array" });
}

function fileGet(slide, { search = "", ...options } = {}) {
  const { pathname } = new URL(slide.url);
  return app.request(pathname + search, { host: FILES_HOST, token, ...options });
}

describe("files host", () => {
  test("slide URLs point at the files host", async () => {
    await startWithToken();
    const slide = await upload("deck.html", HTML);
    expect(slide.url).toBe(`https://${FILES_HOST}/${slide.id}`);
    const listed = await (await app.request("/api/slides", { token })).json();
    expect(listed.slides[0].url).toBe(slide.url);
  });

  test("HTML is served inline inside a CSP sandbox", async () => {
    await startWithToken();
    const slide = await upload("deck.html", HTML);
    const response = await fileGet(slide);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(HTML);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
    expect(response.headers.get("content-security-policy")).not.toContain("allow-same-origin");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("content-disposition")).toStartWith("inline;");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  test("PDF is inline without a sandbox; ZIP/PPT are downloads", async () => {
    await startWithToken();
    const cases = [
      ["slides.pdf", "application/pdf", "inline"],
      ["bundle.zip", "application/zip", "attachment"],
      ["old.ppt", "application/vnd.ms-powerpoint", "attachment"],
    ];
    for (const [name, contentType, disposition] of cases) {
      const response = await fileGet(await upload(name));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(contentType);
      expect(response.headers.get("content-disposition")).toStartWith(`${disposition};`);
      expect(response.headers.get("content-security-policy")).toBeNull();
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("HTML and PDF can be downloaded with ?download=1; ZIP already downloads", async () => {
    await startWithToken();
    for (const [name, content] of [["deck.html", HTML], ["slides.pdf", "%PDF-1.4"]]) {
      const slide = await upload(name, content);
      expect(slide.downloadUrl).toBe(`${slide.url}?download=1`);
      const response = await fileGet(slide, { search: "?download=1" });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-disposition")).toStartWith(`attachment; filename="${name}"`);
      expect(await response.text()).toBe(content);
    }
    const zip = await upload("bundle.zip");
    expect(zip.downloadUrl).toBe(zip.url);
  });

  test("PowerPoint .pptx opens as a script-free quick view; ?download=1 gets the original", async () => {
    await startWithToken();
    const source = await makePptx();
    const slide = await upload("deck.pptx", source);
    expect(slide.downloadUrl).toBe(`${slide.url}?download=1`);

    const preview = await fileGet(slide);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(preview.headers.get("content-disposition")).toBeNull();
    expect(preview.headers.get("content-security-policy")).not.toContain("allow-scripts");
    const html = await preview.text();
    expect(html).toContain("Tiêu đề &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script");
    expect(html).toContain("left:10cqw;top:5cqw;width:50cqw;height:10cqw;"); // the title's place comes from the layout
    expect(html).not.toContain("layout-prompt");
    expect(html).toContain('fill="rgba(255,128,0,1)"');
    expect(html).toContain('href="https://example.com/?a=1&amp;b=2"');
    expect(html).toContain("bad-link");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("hidden-slide");

    const download = await fileGet(slide, { search: "?download=1" });
    expect(download.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(download.headers.get("content-disposition")).toStartWith("attachment;");
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(source);
  });

  test("an unreadable .pptx is kept and offers the download", async () => {
    await startWithToken();
    const slide = await upload("locked.pptx", "not a zip");
    const preview = await fileGet(slide);
    expect(preview.status).toBe(422);
    expect(await preview.text()).toContain('href="?download=1"');
    const download = await fileGet(slide, { search: "?download=1" });
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("not a zip");
  });

  test("Markdown opens as a script-free HTML preview; ?download=1 gets the original", async () => {
    await startWithToken();
    const source = "# Release notes\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n<script>alert(1)</script>\n";
    const slide = await upload("notes.md", source);
    expect(slide.fileType).toBe("MD");
    expect(slide.downloadUrl).toBe(`${slide.url}?download=1`);

    const preview = await fileGet(slide);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const csp = preview.headers.get("content-security-policy");
    expect(csp).toContain("sandbox");
    expect(csp).not.toContain("allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("default-src 'none'");
    expect(preview.headers.get("content-disposition")).toBeNull();
    const html = await preview.text();
    expect(html).toContain("<h1");
    expect(html).toContain("Release notes</h1>");
    expect(html).toContain("<table>");
    expect(html).not.toContain("<script>");
    expect(html).toContain('href="?download=1"');

    const download = await app.request(`${new URL(slide.url).pathname}?download=1`, { host: FILES_HOST, token });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(download.headers.get("content-disposition")).toStartWith("attachment;");
    expect(await download.text()).toBe(source);
  });

  test("Word .docx opens as an HTML preview; broken .docx uploads are rejected", async () => {
    await startWithToken();
    const slide = await upload("report.docx", await makeDocx("Quarterly report", "docx-body-marker"));
    expect(slide.fileType).toBe("DOCX");
    const preview = await fileGet(slide);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(preview.headers.get("content-security-policy")).not.toContain("allow-scripts");
    const html = await preview.text();
    expect(html).toContain("<h1>Quarterly report</h1>");
    expect(html).toContain("<p>docx-body-marker</p>");

    const download = await app.request(`${new URL(slide.url).pathname}?download=1`, { host: FILES_HOST, token });
    expect(download.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(download.headers.get("content-disposition")).toStartWith("attachment;");

    const broken = await uploadFile(app, token, { name: "fake.docx", content: "not a zip", categoryId: "ai" });
    expect(broken.status).toBe(400);
  });

  test("non-ASCII file names are encoded in Content-Disposition", async () => {
    await startWithToken();
    const response = await fileGet(await upload("Báo cáo (Q4)'s.pptx"), { search: "?download=1" });
    const disposition = response.headers.get("content-disposition");
    expect(disposition).toContain(`filename="B_o c_o (Q4)'s.pptx"`);
    expect(disposition).toContain("filename*=UTF-8''B%C3%A1o%20c%C3%A1o%20%28Q4%29%27s.pptx");
  });

  test("HEAD returns headers without a body", async () => {
    await startWithToken();
    const slide = await upload("deck.html", HTML);
    const response = await fileGet(slide, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    expect(await response.text()).toBe("");
  });

  test("requires a valid token and a listed email", async () => {
    await startWithToken();
    const slide = await upload("deck.html", HTML);
    expect((await fileGet(slide, { token: undefined })).status).toBe(401);
    const stranger = await signToken(key, claimsFor("stranger@example.com", certs.teamDomain));
    expect((await fileGet(slide, { token: stranger })).status).toBe(403);
  });

  test("deleted slides are no longer served", async () => {
    await startWithToken();
    const slide = await upload("deck.html", HTML);
    expect((await fileGet(slide)).status).toBe(200);
    const deleted = await app.request(`/api/slides/${slide.id}`, { method: "DELETE", token, origin: `https://${APP_HOST}` });
    expect(deleted.status).toBe(200);
    expect((await fileGet(slide)).status).toBe(404);
  });

  test("bad paths are 404 and only GET/HEAD are allowed", async () => {
    await startWithToken();
    const slide = await upload("deck.html", HTML);
    for (const pathname of ["/", "/does-not-exist", "/..%2F..%2Fetc%2Fpasswd", `/${slide.id}/extra`, "/UPPER", "/%E0%A4%A", "/api/slides"]) {
      const response = await app.request(pathname, { host: FILES_HOST, token });
      expect({ pathname, status: response.status }).toEqual({ pathname, status: 404 });
    }
    const post = await app.request(`/${slide.id}`, { host: FILES_HOST, token, method: "POST", origin: `https://${FILES_HOST}` });
    expect(post.status).toBe(405);
  });

  test("the app host never serves uploaded files", async () => {
    await startWithToken();
    const slide = await upload("deck.html", HTML);
    for (const pathname of [`/f/${slide.id}`, `/uploads/ai/${slide.id}/original.html`, `/${slide.id}`]) {
      const response = await app.request(pathname, { host: APP_HOST, token });
      expect(await response.text()).not.toContain(MARKER);
    }
  });
});

describe("single-host dev mode", () => {
  test("without FILES_HOST, files are served from /f/<id> with the same protections", async () => {
    app = await startApp({ usersJson: USERS, env: { AUTH_DEV_EMAIL: "phu@example.com" } });
    const form = new FormData();
    form.set("file", new File([HTML], "deck.html"));
    form.set("title", "Dev Deck");
    form.set("categoryId", "ai");
    const created = await app.request("/api/slides", { host: "localhost", method: "POST", body: form, origin: "http://localhost:4173" });
    expect(created.status).toBe(201);
    const slide = (await created.json()).slide;
    expect(slide.url).toBe(`/f/${slide.id}`);

    const response = await app.request(slide.url, { host: "localhost" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
  });
});
