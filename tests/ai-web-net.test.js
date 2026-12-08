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
