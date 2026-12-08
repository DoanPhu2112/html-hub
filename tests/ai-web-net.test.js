import { describe, expect, test } from "bun:test";
import { isBlockedAddress, safeFetch, WebFetchError } from "../src/ai-web/net.js";

// Offline: DNS and HTTP are injected (resolve, fetchImpl); nothing reaches the network.

describe("isBlockedAddress", () => {
  test("refuses loopback, private, link-local, CGNAT and local IPv6", () => {
    for (const ip of [
      "127.0.0.1", "127.9.9.9", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
      "100.64.0.1", "100.127.255.255", "0.0.0.0", "224.0.0.1", "255.255.255.255",
      "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "not-an-ip",
    ]) expect([ip, isBlockedAddress(ip)]).toEqual([ip, true]);
  });
  test("allows public addresses", () => {
    for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "203.162.0.1", "2001:4860:4860::8888", "::ffff:8.8.8.8"]) {
      expect([ip, isBlockedAddress(ip)]).toEqual([ip, false]);
    }
  });
});

const publicDns = async () => ["93.184.216.34"];
const respond = (body, init = {}) => new Response(body, init);

describe("safeFetch", () => {
  test("fetches a public page and returns bytes, type and final url", async () => {
    const seen = [];
    const result = await safeFetch("https://example.com/a", {
      resolve: publicDns,
      fetchImpl: async (url, init) => { seen.push([url, init.redirect]); return respond("hello", { headers: { "content-type": "text/html" } }); },
    });
    expect(new TextDecoder().decode(result.bytes)).toBe("hello");
    expect(result).toMatchObject({ url: "https://example.com/a", contentType: "text/html", status: 200 });
    expect(seen).toEqual([["https://example.com/a", "manual"]]);
  });

  test("refuses bad schemes, ports, localhost and private DNS answers", async () => {
    const fetchImpl = async () => { throw new Error("must not fetch"); };
    const cases = [
      ["file:///etc/passwd", publicDns], ["ftp://example.com/", publicDns], ["http://example.com:8080/", publicDns],
      ["http://localhost/", publicDns], ["http://foo.localhost/", publicDns], ["http://127.0.0.1/", publicDns],
      ["http://[::1]/", publicDns], ["http://user:pw@example.com/", publicDns], ["not a url", publicDns],
      ["http://internal.example/", async () => ["10.1.2.3"]],
      ["http://metadata.example/", async () => ["169.254.169.254"]],
      ["http://mixed.example/", async () => ["8.8.8.8", "192.168.0.10"]],
      ["http://nothing.example/", async () => []],
    ];
    for (const [url, resolve] of cases) {
      await expect(safeFetch(url, { resolve, fetchImpl })).rejects.toBeInstanceOf(WebFetchError);
    }
  });

  test("re-checks every redirect hop and caps the number of hops", async () => {
    const dns = { "a.example": ["8.8.8.8"], "b.example": ["8.8.4.4"], "evil.example": ["127.0.0.1"] };
    const resolve = async (host) => dns[host] || [];
    const fetchImpl = async (url) => {
      if (url === "https://a.example/") return respond(null, { status: 302, headers: { location: "https://b.example/x" } });
      if (url === "https://b.example/x") return respond("ok");
      if (url === "https://a.example/evil") return respond(null, { status: 301, headers: { location: "http://evil.example/" } });
      if (url.startsWith("https://a.example/loop")) return respond(null, { status: 302, headers: { location: `/loop${url.length}` } });
      throw new Error(`unexpected ${url}`);
    };
    const ok = await safeFetch("https://a.example/", { resolve, fetchImpl });
    expect(ok.url).toBe("https://b.example/x");
    await expect(safeFetch("https://a.example/evil", { resolve, fetchImpl })).rejects.toThrow(/blocked/i);
    await expect(safeFetch("https://a.example/loop", { resolve, fetchImpl, maxRedirects: 3 })).rejects.toThrow(/redirects/i);
  });

  test("caps the response size and times out", async () => {
    const big = respond(new Uint8Array(2000));
    await expect(safeFetch("https://example.com/", { resolve: publicDns, fetchImpl: async () => big, maxBytes: 1000 })).rejects.toThrow(/too large/i);
    const slow = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    await expect(safeFetch("https://example.com/", { resolve: publicDns, fetchImpl: slow, timeoutMs: 50 })).rejects.toThrow(/timed out/i);
  });

  test("a test-only allow hook (an option, never env) can admit a local server", async () => {
    const result = await safeFetch("http://127.0.0.1:5555/x", {
      allow: (host, port) => host === "127.0.0.1" && port === "5555",
      fetchImpl: async () => respond("local"),
    });
    expect(new TextDecoder().decode(result.bytes)).toBe("local");
  });
});

// I1: the connection goes to the vetted address (no second DNS lookup), on every hop.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync as readFileSyncNet } from "node:fs";
import { tmpdir as tmpdirNet } from "node:os";
import pathNet from "node:path";
import { pinnedLookup } from "../src/ai-web/net.js";

describe("pinned connections (real sockets on 127.0.0.1)", () => {
  test("the request goes to the vetted IP, with the original Host header", async () => {
    const seen = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => { seen.push(request.headers.get("host")); return new Response("pinned"); } });
    try {
      // "rebind.invalid" never resolves through system DNS: only a pinned connection can reach the server.
      const result = await safeFetch(`http://rebind.invalid:${server.port}/x`, {
        resolve: async () => ["127.0.0.1"], allow: (host) => host === "rebind.invalid",
      });
      expect(new TextDecoder().decode(result.bytes)).toBe("pinned");
      expect(seen).toEqual([`rebind.invalid:${server.port}`]);
    } finally {
      server.stop(true);
    }
  });

  test("every redirect hop is resolved, checked and pinned again", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.redirect("http://second.invalid/", 302) });
    const lookups = [];
    try {
      const resolve = async (host) => { lookups.push(host); return host === "first.invalid" ? ["127.0.0.1"] : ["169.254.169.254"]; };
      await expect(safeFetch(`http://first.invalid:${server.port}/`, { resolve, allow: (host) => host === "first.invalid" })).rejects.toThrow(/blocked/i);
      expect(lookups).toEqual(["first.invalid", "second.invalid"]);
    } finally {
      server.stop(true);
    }
  });

  test("a pinned lookup never hands out a blocked address", async () => {
    const lookup = pinnedLookup("127.0.0.1", 4);
    const error = await new Promise((resolve) => lookup("x.invalid", {}, (err) => resolve(err)));
    expect(String(error?.message)).toMatch(/blocked/i);
    const ok = await new Promise((resolve) => pinnedLookup("8.8.8.8", 4)("x.invalid", {}, (err, address, family) => resolve([err, address, family])));
    expect(ok).toEqual([null, "8.8.8.8", 4]);
    await expect(safeFetch("http://rebind.example/", { resolve: async () => ["10.0.0.5"], fetchImpl: async () => { throw new Error("must not connect"); } })).rejects.toThrow(/blocked/i);
  });

  test("HTTPS validates the certificate against the hostname, not the pinned IP", async () => {
    const dir = mkdtempSync(pathNet.join(tmpdirNet(), "net-tls-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/k.pem`, "-out", `${dir}/c.pem`,
      "-days", "1", "-subj", "/CN=good.invalid", "-addext", "subjectAltName=DNS:good.invalid"], { stdio: "ignore" });
    const cert = readFileSyncNet(`${dir}/c.pem`, "utf8");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { cert, key: readFileSyncNet(`${dir}/k.pem`, "utf8") }, fetch: () => new Response("secure") });
    try {
      const options = { resolve: async () => ["127.0.0.1"], allow: () => true };
      const ok = await safeFetch(`https://good.invalid:${server.port}/`, { ...options, ca: cert });
      expect(new TextDecoder().decode(ok.bytes)).toBe("secure");
      // Same server, other name: hostname mismatch. Untrusted cert without the test CA: refused.
      await expect(safeFetch(`https://bad.invalid:${server.port}/`, { ...options, ca: cert })).rejects.toThrow();
      await expect(safeFetch(`https://good.invalid:${server.port}/`, options)).rejects.toThrow();
    } finally {
      server.stop(true);
    }
  });
});

describe("SSRF literal forms (M4/M5)", () => {
  test("decimal, octal and hex IPv4 literals, mapped metadata, NAT64, 6to4, Teredo are blocked", async () => {
    const fetchImpl = async () => { throw new Error("must not fetch"); };
    for (const url of ["http://2130706433/", "http://0177.0.0.1/", "http://0x7f.0.0.1/", "http://0x7f000001/", "http://017700000001/",
      "http://[::ffff:a9fe:a9fe]/", "http://[64:ff9b::a9fe:a9fe]/", "http://[2002:a9fe:a9fe::1]/", "http://[2001:0:4136:e378::1]/"]) {
      await expect(safeFetch(url, { resolve: async () => ["8.8.8.8"], fetchImpl })).rejects.toThrow(/blocked/i);
    }
    expect(isBlockedAddress("2001:0:4136:e378:8000:63bf:3fff:fdd2")).toBe(true);
  });
  test("a redirect to a non-standard port is refused", async () => {
    const fetchImpl = async () => respond(null, { status: 302, headers: { location: "https://example.com:8443/" } });
    await expect(safeFetch("https://example.com/", { resolve: publicDns, fetchImpl })).rejects.toThrow(/ports/i);
  });
});
