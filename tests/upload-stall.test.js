import { afterEach, expect, test } from "bun:test";
import net from "node:net";
import { startApp } from "./helpers.js";

// Regression: Bun's default idleTimeout (10 s) dropped uploads whose body paused mid-way (as happens
// through Cloudflare + cloudflared or scanning proxies), leaving the browser waiting with no response.

let app;
afterEach(async () => {
  if (app) await app.stop();
  app = null;
});

function rawUpload(port, { pauseMs }) {
  const boundary = "----hhstall";
  const file = Buffer.alloc(256 * 1024, 7);
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nStalled upload\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="categoryId"\r\n\r\nai\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
    file,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const head = Buffer.from(
    `POST /api/slides HTTP/1.1\r\nHost: localhost:${port}\r\nOrigin: http://localhost:${port}\r\n`
    + `Content-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`,
  );
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    let response = "";
    socket.on("data", (chunk) => { response += chunk; });
    socket.on("close", () => resolve(response.split("\r\n")[0] || "(closed without a response)"));
    socket.on("error", () => {});
    socket.write(Buffer.concat([head, body.subarray(0, body.length / 2)]));
    // write, not end: a half-closed socket would itself look like the client going away.
    setTimeout(() => { if (!socket.destroyed) socket.write(body.subarray(body.length / 2)); }, pauseMs);
  });
}

test("an upload that pauses for 16 s mid-body still gets a response", async () => {
  app = await startApp({ usersJson: [{ name: "Phu Doan", emails: ["phu@example.com"] }], env: { AUTH_DEV_EMAIL: "phu@example.com" } });
  const port = Number(new URL(app.baseUrl).port);
  expect(await rawUpload(port, { pauseMs: 16_000 })).toBe("HTTP/1.1 201 Created");
}, 40_000);
