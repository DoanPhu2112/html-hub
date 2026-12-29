// File tools of the remote MCP server: pure text helpers, then the real server over HTTP (without Penpot).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applyTextEdits, sliceText } from "../src/mcp/files.js";
import { APP_HOST, claimsFor, generateSigningKey, signToken, startApp, startCertsServer, uploadFile } from "./helpers.js";

describe("applyTextEdits", () => {
  test("applies edits in order and treats $ patterns literally", () => {
    expect(applyTextEdits("a b", [{ oldText: "a", newText: "$& $1" }, { oldText: " b", newText: "" }])).toBe("$& $1");
  });
  test("refuses missing and ambiguous text, unless replaceAll", () => {
    expect(() => applyTextEdits("x x", [{ oldText: "y", newText: "" }])).toThrow("not found");
    expect(() => applyTextEdits("x x", [{ oldText: "x", newText: "z" }])).toThrow("2 times");
    expect(applyTextEdits("x x", [{ oldText: "x", newText: "z", replaceAll: true }])).toBe("z z");
  });
  test("matches \\n text in a CRLF file and keeps CRLF", () => {
    expect(applyTextEdits("a\r\nb\r\nc", [{ oldText: "a\nb", newText: "a\nx" }])).toBe("a\r\nx\r\nc");
  });
});

test("sliceText pages through text without splitting an emoji", () => {
  const text = "ab😀cd";
  const first = sliceText(text, 0, 3);
  expect(first).toMatchObject({ text: "ab", nextOffset: 2 });
  expect(sliceText(text, first.nextOffset, 100)).toMatchObject({ text: "😀cd", nextOffset: null });
});

describe("file tools over /mcp, Penpot off", () => {
  let certs, app, aliceJwt, alice, bob, categoryId;

  const rpc = async (token, method, params = {}) => {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const call = async (token, name, args = {}) => {
    const { result } = (await rpc(token, "tools/call", { name, arguments: args })).body;
    const data = JSON.parse(result.content[0].text);
    return { isError: Boolean(result.isError), data, error: data.error, source: result.content[1]?.text };
  };
  const served = async (fileId) => (await app.request(`/${fileId}?download=1`, { host: "files.test", token: aliceJwt })).text();
  const upload = async (name, content, title = name) => {
    const res = await uploadFile(app, aliceJwt, { name, content, title, categoryId });
    expect(res.status).toBe(201);
    return (await res.json()).slide.id;
  };

  beforeAll(async () => {
    const key = await generateSigningKey();
    certs = startCertsServer([key]);
    app = await startApp({
      usersJson: [{ name: "Alice", emails: ["alice@hub.test"] }, { name: "Bob", emails: ["bob@hub.test"] }],
      teamDomain: certs.teamDomain,
      env: { MCP_ENABLED: undefined },
    });
    const pat = async (email) => {
      const jwt = await signToken(key, claimsFor(email, certs.teamDomain));
      const res = await app.request("/api/mcp/tokens", {
        method: "POST", token: jwt, origin: `https://${APP_HOST}`, headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "t" }),
      });
      return { jwt, token: (await res.json()).token.token };
    };
    const a = await pat("alice@hub.test");
    aliceJwt = a.jwt;
    alice = a.token;
    bob = (await pat("bob@hub.test")).token;
    categoryId = (await call(alice, "list_files")).data.categories[0].id;
  });
  afterAll(async () => {
    await app?.stop();
    certs?.stop();
  });

  test("needs a token, and offers only file tools without Penpot", async () => {
    expect((await rpc(null, "tools/list")).status).toBe(401);
    const names = (await rpc(alice, "tools/list")).body.result.tools.map((tool) => tool.name);
    expect(names).toContain("edit_file");
    expect(names).not.toContain("create_design");
    const init = (await rpc(alice, "initialize")).body.result;
    expect(init.instructions).toContain("edit_file");
    expect(init.instructions).not.toContain("Penpot");
    expect(init.capabilities.prompts).toBeUndefined();
    expect((await rpc(alice, "tools/call", { name: "create_design", arguments: {} })).body.error.message).toContain("Unknown tool");
  });

  test("creates, reads, edits, replaces and restores a file", async () => {
    const created = await call(alice, "create_file", { title: "Quarter plan", categoryId, format: "html", content: "<h1>Q1</h1>", tags: ["Plan"] });
    expect(created.data).toMatchObject({ title: "Quarter plan", version: 1, ownerName: "Alice", fileType: "HTML", tags: ["Plan"] });
    const { fileId } = created.data;
    expect(await served(fileId)).toBe("<h1>Q1</h1>");

    const read = await call(bob, "read_file", { fileId });
    expect(read.data).toMatchObject({ version: 1, nextOffset: null });
    expect(read.source).toBe("<h1>Q1</h1>");

    const edited = await call(bob, "edit_file", { fileId, baseVersion: 1, edits: [{ oldText: "Q1", newText: "Q2" }], description: "Move to Q2" });
    expect(edited.data.version).toBe(2);
    expect(await served(fileId)).toBe("<h1>Q2</h1>");

    const replaced = await call(alice, "replace_file", { fileId, baseVersion: 2, content: "<p>new</p>", description: "Rewrite" });
    expect(replaced.data.version).toBe(3);

    const versions = (await call(alice, "list_file_versions", { fileId })).data.versions;
    expect(versions.map((v) => [v.version, v.authorName, v.description])).toEqual([[3, "Alice", "Rewrite"], [2, "Bob", "Move to Q2"], [1, "Alice", "Original upload"]]);
    expect((await call(alice, "read_file", { fileId, version: 1 })).source).toBe("<h1>Q1</h1>");

    expect((await call(alice, "restore_file_version", { fileId, version: 1, baseVersion: 3 })).data.version).toBe(4);
    expect(await served(fileId)).toBe("<h1>Q1</h1>");
  });

  test("a file uploaded on the website becomes v1; a stale change is refused and writes nothing", async () => {
    const fileId = await upload("notes.md", "# Hi\n");
    expect((await call(alice, "list_file_versions", { fileId })).data.versions).toHaveLength(1);
    expect((await call(alice, "edit_file", { fileId, baseVersion: 1, edits: [{ oldText: "Hi", newText: "Hello" }], description: "x" })).data.version).toBe(2);
    const stale = await call(bob, "replace_file", { fileId, baseVersion: 1, content: "mine", description: "x" });
    expect(stale.isError).toBe(true);
    expect(stale.error).toMatchObject({ code: "REVISION_CONFLICT", details: { currentVersion: 2 } });
    expect(await served(fileId)).toBe("# Hello\n");
    expect((await call(alice, "replace_file", { fileId, baseVersion: 2, content: "# Hello\n", description: "x" })).data).toMatchObject({ version: 2, unchanged: true });
  });

  test("two changes on the same base at once: one wins, one conflicts", async () => {
    const fileId = await upload("race.html", "<p>0</p>");
    const results = await Promise.all([alice, bob].map((token, i) => call(token, "replace_file", { fileId, baseVersion: 1, content: `<p>${i + 1}</p>`, description: "race" })));
    expect(results.filter((r) => r.isError)).toHaveLength(1);
    expect((await call(alice, "list_file_versions", { fileId })).data.currentVersion).toBe(2);
  });

  test("pages and searches a long file", async () => {
    const fileId = await upload("long.html", `${"a".repeat(1500)}NEEDLE${"b".repeat(1500)}`);
    const first = await call(alice, "read_file", { fileId, limit: 1000 });
    expect(first.data).toMatchObject({ totalChars: 3006, nextOffset: 1000 });
    expect(first.source).toHaveLength(1000);
    const found = await call(alice, "search_file", { fileId, query: "needle" });
    expect(found.data).toMatchObject({ totalMatches: 1, matches: [{ offset: 1500 }] });
  });

  test("refuses other types, non-UTF-8 text, unknown and deleted files", async () => {
    const pdf = await upload("doc.pdf", "%PDF-1.4");
    expect((await call(alice, "read_file", { fileId: pdf })).error.code).toBe("INVALID_PAYLOAD");
    expect((await call(alice, "list_files", { query: "doc.pdf" })).data.files[0].editable).toBe(false);
    const latin = await upload("latin.html", new Uint8Array([0x3c, 0x70, 0x3e, 0xe9]));
    expect((await call(alice, "read_file", { fileId: latin })).error.message).toContain("UTF-8");
    expect((await call(alice, "read_file", { fileId: "../../etc/passwd" })).error.code).toBe("FILE_NOT_FOUND");
    const gone = await upload("gone.html", "<p>x</p>");
    await app.request(`/api/slides/${gone}`, { method: "DELETE", token: aliceJwt, origin: `https://${APP_HOST}` });
    expect((await call(alice, "replace_file", { fileId: gone, baseVersion: 1, content: "x", description: "x" })).error.code).toBe("FILE_NOT_FOUND");
  });

  test("a bad category or file name cannot escape the uploads folder", async () => {
    expect((await call(alice, "create_file", { title: "x", categoryId: "../..", format: "html", content: "x" })).isError).toBe(true);
    const created = await call(alice, "create_file", { title: "x", categoryId, format: "markdown", content: "x", fileName: "../../evil.sh" });
    expect(created.data.fileName).toBe("evil.sh.md");
  });
});
