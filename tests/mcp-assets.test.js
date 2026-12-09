import { describe, expect, test } from "bun:test";
import { decodeAssetBase64, inspectAssetBytes, sanitizeSvg } from "../src/mcp/assets.js";

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

describe("MCP asset inspection & SVG sanitization", () => {
  test("sanitizes unsafe SVG elements, event handlers, and external URLs while keeping geometry", () => {
    const hostile = `<?xml version="1.0"?>
      <!DOCTYPE svg SYSTEM "http://evil.example/xxe">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40" onload="alert(1)">
        <script>fetch('https://evil.example')</script>
        <foreignObject width="100" height="40"><body><iframe src="https://evil.example"></iframe></body></foreignObject>
        <defs><linearGradient id="g1"><stop offset="0" stop-color="#0055aa"/></linearGradient></defs>
        <a href="javascript:alert(2)"><rect width="120" height="40" fill="url(#g1)" onclick="steal()"/></a>
        <image href="https://evil.example/tracker.png" width="10" height="10"/>
        <use xlink:href="#g1"/>
      </svg>`;

    const res = sanitizeSvg(hostile);
    expect(res.error).toBeUndefined();
    expect(res.info).toEqual({ mime: "image/svg+xml", ext: "svg", width: 120, height: 40 });
    expect(res.svg).not.toContain("<script");
    expect(res.svg).not.toContain("foreignObject");
    expect(res.svg).not.toContain("onload");
    expect(res.svg).not.toContain("onclick");
    expect(res.svg).not.toContain("javascript:");
    expect(res.svg).not.toContain("https://evil.example");
    expect(res.svg).not.toContain("DOCTYPE");
    // Safe internal fragment ref preserved
    expect(res.svg).toContain('xlink:href="#g1"');
  });

  test("decodes data URLs and raw base64 and computes stable sha256", () => {
    const b64 = Buffer.from(TINY_PNG).toString("base64");
    const decoded = decodeAssetBase64(`data:image/png;base64,${b64}`);
    expect(decoded.error).toBeUndefined();
    expect(decoded.mimeHint).toBe("image/png");

    const inspected1 = inspectAssetBytes(decoded.bytes, { mimeHint: decoded.mimeHint });
    const inspected2 = inspectAssetBytes(TINY_PNG);
    expect(inspected1.error).toBeUndefined();
    expect(inspected1.info).toEqual({ mime: "image/png", ext: "png", width: 1, height: 1 });
    expect(inspected1.sha256).toBe(inspected2.sha256);
  });

  test("rejects invalid non-image bytes and malformed base64", () => {
    expect(decodeAssetBase64("%%%not-base64%%%").error).toBeTruthy();
    expect(inspectAssetBytes(new TextEncoder().encode("<html><body>not an image</body></html>")).error).toBeTruthy();
  });
});
