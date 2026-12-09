import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { deflateRawSync } from "node:zlib";
import { writeZipEntries } from "../src/figma/zip.js";
import {
  APP_HOST,
  claimsFor,
  generateSigningKey,
  signToken,
  startApp,
  startCertsServer,
  startFakePenpot,
} from "./helpers.js";

function buildValidFigZip() {
  const w = [];
  const wb = (b) => w.push(b & 0xff);
  const wvu = (v) => { let n = v >>> 0; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; w.push(b); } while (n); };
  const wvi = (v) => wvu(((v << 1) ^ (v >> 31)) >>> 0);
  const ws = (s) => { for (const b of new TextEncoder().encode(s)) w.push(b); w.push(0); };

  wvu(4);
  ws("NodeType"); wb(0); wvu(3);
  ws("DOCUMENT"); wvi(0); wb(0); wvu(0);
  ws("CANVAS"); wvi(0); wb(0); wvu(1);
  ws("FRAME"); wvi(0); wb(0); wvu(2);
  ws("GUID"); wb(1); wvu(2);
  ws("sessionID"); wvi(-4); wb(0); wvu(1);
  ws("localID"); wvi(-4); wb(0); wvu(2);
  ws("NodeChange"); wb(2); wvu(3);
  ws("guid"); wvi(1); wb(0); wvu(1);
  ws("type"); wvi(0); wb(0); wvu(2);
  ws("name"); wvi(-6); wb(0); wvu(3);
  ws("Message"); wb(2); wvu(1);
  ws("nodeChanges"); wvi(2); wb(1); wvu(1);
  const schemaBytes = new Uint8Array(w);

  w.length = 0;
  wvu(1); wvu(2);
  wvu(1); wvu(0); wvu(0); wvu(2); wvu(0); wvu(3); ws("Demo Figma"); wvu(0);
  wvu(1); wvu(0); wvu(1); wvu(2); wvu(1); wvu(3); ws("Page 1"); wvu(0);
  wvu(0);
  const dataBytes = new Uint8Array(w);

  const c0 = new Uint8Array(deflateRawSync(schemaBytes));
  const c1 = new Uint8Array(deflateRawSync(dataBytes));
  const canvas = new Uint8Array(12 + 4 + c0.length + 4 + c1.length);
  canvas.set(new TextEncoder().encode("fig-kiwi"), 0);
  const dv = new DataView(canvas.buffer);
  dv.setUint32(8, 110, true);
  dv.setUint32(12, c0.length, true);
  canvas.set(c0, 16);
  dv.setUint32(16 + c0.length, c1.length, true);
  canvas.set(c1, 20 + c0.length);

  return writeZipEntries([
    { name: "canvas.fig", data: canvas, compress: false },
    { name: "meta.json", data: JSON.stringify({ file_name: "Demo Figma" }) },
  ]);
}

function buildValidPenpotZip() {
  return writeZipEntries([
    { name: "manifest.json", data: JSON.stringify({ type: "penpot/export-files", version: 1, files: [{ id: "f1", name: "Native Penpot" }] }) },
    { name: "files/f1.json", data: JSON.stringify({ id: "f1", name: "Native Penpot" }) },
    { name: "files/f1/pages/p1.json", data: JSON.stringify({ id: "p1", name: "Page 1" }) },
  ]);
}

describe("Figma & Penpot import HTTP API integration", () => {
  test("POST /api/designs/import, POST /api/slides routing, import-report, source.fig, validation & rollback", async () => {
    const key = await generateSigningKey();
    const certs = startCertsServer([key]);
    const fakePenpot = startFakePenpot();
    const aliceJwt = await signToken(key, claimsFor("alice@hub.test", certs.teamDomain));
    const authHeaders = {
      host: APP_HOST,
      origin: `https://${APP_HOST}`,
      "cf-access-jwt-assertion": aliceJwt,
    };

    const app = await startApp({
      teamDomain: certs.teamDomain,
      usersJson: [{ name: "Alice", emails: ["alice@hub.test"] }],
      env: {
        PENPOT_HOST: "penpot.test",
        PENPOT_PUBLIC_URI: "https://penpot.test",
        PENPOT_INTERNAL_URI: fakePenpot.baseUrl,
        PENPOT_ACCESS_TOKEN: fakePenpot.state.token,
        PENPOT_TEAM_ID: fakePenpot.state.teamId,
      },
    });

    try {
      // 1) POST /api/designs/import with .fig
      const figBytes = buildValidFigZip();
      const form1 = new FormData();
      form1.set("title", "Loyalty Banking");
      form1.set("categoryId", "ai");
      form1.set("ownerName", "Alice");
      form1.set("file", new File([figBytes], "Loyalty Banking.fig", { type: "application/octet-stream" }));

      const res1 = await fetch(`${app.baseUrl}/api/designs/import`, { method: "POST", headers: authHeaders, body: form1 });
      expect(res1.status).toBe(201);
      const body1 = await res1.json();
      expect(body1.slide.isDesign).toBe(true);
      expect(body1.slide.importSource).toBe("figma");
      expect(body1.report.source).toBe("figma");
      expect(body1.report.figmaSchemaVersion).toBe(110);

      // 2) GET /api/designs/:id/import-report
      const repRes = await fetch(`${app.baseUrl}/api/designs/${encodeURIComponent(body1.slide.id)}/import-report`, { headers: authHeaders });
      expect(repRes.status).toBe(200);
      const rep = await repRes.json();
      expect(rep.importSource).toBe("figma");
      expect(rep.hasSourceFig).toBe(true);
      expect(rep.report.figmaSchemaVersion).toBe(110);

      // 3) GET /api/designs/:id/source.fig
      const figRes = await fetch(`${app.baseUrl}/api/designs/${encodeURIComponent(body1.slide.id)}/source.fig`, { headers: authHeaders });
      expect(figRes.status).toBe(200);
      const downloaded = new Uint8Array(await figRes.arrayBuffer());
      expect(downloaded.length).toBe(figBytes.length);

      // 4) Unauthenticated request to source.fig is rejected
      const unauth = await fetch(`${app.baseUrl}/api/designs/${encodeURIComponent(body1.slide.id)}/source.fig`, { headers: { host: APP_HOST } });
      expect(unauth.status).toBe(401);

      // 5) POST /api/slides auto-routes .penpot uploads
      const penpotBytes = buildValidPenpotZip();
      const form2 = new FormData();
      form2.set("title", "Direct Penpot Import");
      form2.set("categoryId", "ai");
      form2.set("ownerName", "Alice");
      form2.set("file", new File([penpotBytes], "direct.penpot", { type: "application/zip" }));

      const res2 = await fetch(`${app.baseUrl}/api/slides`, { method: "POST", headers: authHeaders, body: form2 });
      expect(res2.status).toBe(201);
      const body2 = await res2.json();
      expect(body2.slide.isDesign).toBe(true);
      expect(body2.slide.importSource).toBe("penpot");
      expect(body2.report.source).toBe("penpot");

      // 6) Corrupt .fig rejected with 400
      const badForm = new FormData();
      badForm.set("title", "Bad Fig");
      badForm.set("categoryId", "ai");
      badForm.set("ownerName", "Alice");
      badForm.set("file", new File([new TextEncoder().encode("not-a-fig")], "broken.fig"));
      const badRes = await fetch(`${app.baseUrl}/api/designs/import`, { method: "POST", headers: authHeaders, body: badForm });
      expect(badRes.status).toBe(400);

      // 7) Penpot failure rolls back cleanly (no new slide row)
      const before = await (await fetch(`${app.baseUrl}/api/slides`, { headers: authHeaders })).json();
      fakePenpot.failNext(502);
      const failForm = new FormData();
      failForm.set("title", "Should Rollback");
      failForm.set("categoryId", "ai");
      failForm.set("ownerName", "Alice");
      failForm.set("file", new File([buildValidFigZip()], "rollback.fig"));
      const failRes = await fetch(`${app.baseUrl}/api/designs/import`, { method: "POST", headers: authHeaders, body: failForm });
      expect(failRes.status).toBe(502);
      const after = await (await fetch(`${app.baseUrl}/api/slides`, { headers: authHeaders })).json();
      expect(after.slides.length).toBe(before.slides.length);
    } finally {
      await app.stop();
      fakePenpot.stop();
      certs.stop();
    }
  });
});
