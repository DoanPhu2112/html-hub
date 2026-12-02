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

function fileGet(slide, options = {}) {
  const { pathname } = new URL(slide.url);
  return app.request(pathname, { host: FILES_HOST, token, ...options });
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

  test("PDF is inline without a sandbox; ZIP/PPT/PPTX are downloads", async () => {
    await startWithToken();
    const cases = [
      ["slides.pdf", "application/pdf", "inline"],
      ["bundle.zip", "application/zip", "attachment"],
      ["old.ppt", "application/vnd.ms-powerpoint", "attachment"],
      ["new.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "attachment"],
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

  test("non-ASCII file names are encoded in Content-Disposition", async () => {
    await startWithToken();
    const response = await fileGet(await upload("Báo cáo (Q4)'s.pptx"));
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
