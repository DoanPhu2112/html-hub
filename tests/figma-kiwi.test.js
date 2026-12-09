import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { crc32, isZipBytes, readZipEntries, writeZipEntries } from "../src/figma/zip.js";
import { isFigKiwiBytes, parseFigKiwi } from "../src/figma/kiwi.js";
import { decodeCommandsBlob, decodeVectorNetworkBlob, ellipseArcToCommands, vectorNetworkToCommands } from "../src/figma/blobs.js";
import { normalizeFigmaDocument } from "../src/figma/normalize.js";

// Minimal Kiwi binary encoder helpers for building synthetic test payloads
class KiwiWriter {
  constructor() { this.buf = []; }
  writeByte(b) { this.buf.push(b & 0xff); }
  writeVarUint(v) {
    let n = v >>> 0;
    do {
      let b = n & 0x7f;
      n >>>= 7;
      if (n !== 0) b |= 0x80;
      this.buf.push(b);
    } while (n !== 0);
  }
  writeVarInt(v) {
    this.writeVarUint(((v << 1) ^ (v >> 31)) >>> 0);
  }
  writeString(s) {
    const bytes = new TextEncoder().encode(s);
    for (const b of bytes) this.buf.push(b);
    this.buf.push(0);
  }
  writeVarFloat(f) {
    if (f === 0) { this.buf.push(0); return; }
    const u32 = new Uint32Array(1);
    const f32 = new Float32Array(u32.buffer);
    f32[0] = f;
    let bits = u32[0];
    bits = ((bits >>> 23) | (bits << 9)) >>> 0;
    if ((bits & 0xff) === 0) { this.buf.push(0); return; }
    this.buf.push(bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, (bits >>> 24) & 0xff);
  }
  toBytes() { return new Uint8Array(this.buf); }
}

function buildMiniFigKiwi({ useZstd = false } = {}) {
  // Schema: 0 = ENUM NodeType { DOCUMENT=0, CANVAS=1, RECTANGLE=2 }, 1 = STRUCT GUID { sessionID: uint, localID: uint },
  //         2 = MESSAGE NodeChange { 1: guid(GUID), 2: type(NodeType), 3: name(string) },
  //         3 = MESSAGE Message { 1: nodeChanges(NodeChange[]) }
  const sw = new KiwiWriter();
  sw.writeVarUint(4); // 4 definitions
  // def 0: ENUM NodeType
  sw.writeString("NodeType"); sw.writeByte(0); sw.writeVarUint(3);
  sw.writeString("DOCUMENT"); sw.writeVarInt(0); sw.writeByte(0); sw.writeVarUint(0);
  sw.writeString("CANVAS"); sw.writeVarInt(0); sw.writeByte(0); sw.writeVarUint(1);
  sw.writeString("RECTANGLE"); sw.writeVarInt(0); sw.writeByte(0); sw.writeVarUint(2);
  // def 1: STRUCT GUID
  sw.writeString("GUID"); sw.writeByte(1); sw.writeVarUint(2);
  sw.writeString("sessionID"); sw.writeVarInt(-4); sw.writeByte(0); sw.writeVarUint(1);
  sw.writeString("localID"); sw.writeVarInt(-4); sw.writeByte(0); sw.writeVarUint(2);
  // def 2: MESSAGE NodeChange
  sw.writeString("NodeChange"); sw.writeByte(2); sw.writeVarUint(4);
  sw.writeString("guid"); sw.writeVarInt(1); sw.writeByte(0); sw.writeVarUint(1);
  sw.writeString("type"); sw.writeVarInt(0); sw.writeByte(0); sw.writeVarUint(2);
  sw.writeString("name"); sw.writeVarInt(-6); sw.writeByte(0); sw.writeVarUint(3);
  sw.writeString("opacity"); sw.writeVarInt(-5); sw.writeByte(0); sw.writeVarUint(4);
  // def 3: MESSAGE Message
  sw.writeString("Message"); sw.writeByte(2); sw.writeVarUint(1);
  sw.writeString("nodeChanges"); sw.writeVarInt(2); sw.writeByte(1); sw.writeVarUint(1);

  const dw = new KiwiWriter();
  dw.writeVarUint(1); // field 1: nodeChanges
  dw.writeVarUint(2); // 2 nodes
  // node 0: DOCUMENT
  dw.writeVarUint(1); dw.writeVarUint(0); dw.writeVarUint(0);
  dw.writeVarUint(2); dw.writeVarUint(0);
  dw.writeVarUint(3); dw.writeString("Test Doc");
  dw.writeVarUint(0);
  // node 1: RECTANGLE
  dw.writeVarUint(1); dw.writeVarUint(1); dw.writeVarUint(42);
  dw.writeVarUint(2); dw.writeVarUint(2);
  dw.writeVarUint(3); dw.writeString("Hero Card");
  dw.writeVarUint(4); dw.writeVarFloat(0.75);
  dw.writeVarUint(0);
  // end Message
  dw.writeVarUint(0);

  const c0 = new Uint8Array(deflateRawSync(sw.toBytes()));
  const rawData = dw.toBytes();
  const c1 = useZstd ? new Uint8Array(Bun.zstdCompressSync(rawData)) : new Uint8Array(deflateRawSync(rawData));

  const out = new Uint8Array(12 + 4 + c0.length + 4 + c1.length);
  out.set(new TextEncoder().encode("fig-kiwi"), 0);
  const v = new DataView(out.buffer);
  v.setUint32(8, 110, true);
  v.setUint32(12, c0.length, true);
  out.set(c0, 16);
  v.setUint32(16 + c0.length, c1.length, true);
  out.set(c1, 20 + c0.length);
  return out;
}

describe("Figma ZIP, Kiwi, and Blob decoders", () => {
  test("ZIP writer & reader round-trip with CRC verification and reject traversal / zip-bomb", () => {
    const zip = writeZipEntries([
      { name: "manifest.json", data: JSON.stringify({ hello: "world", n: 42 }) },
      { name: "images/a.png", data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), compress: false },
    ]);
    expect(isZipBytes(zip)).toBe(true);
    const map = readZipEntries(zip, { verifyCrc: true });
    expect(JSON.parse(new TextDecoder().decode(map.get("manifest.json")))).toEqual({ hello: "world", n: 42 });
    expect(Array.from(map.get("images/a.png"))).toEqual([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);

    // Path traversal blocked on write
    expect(() => writeZipEntries([{ name: "../evil.txt", data: "x" }])).toThrow(/traversal/i);
    expect(() => writeZipEntries([{ name: "/etc/passwd", data: "x" }])).toThrow(/absolute/i);

    // Zip-bomb limit enforced on read
    const bigText = "A".repeat(200_000);
    const bomb = writeZipEntries([{ name: "big.txt", data: bigText }]);
    expect(() => readZipEntries(bomb, { maxTotalBytes: 10_000 })).toThrow(/exceeds/i);
    expect(() => readZipEntries(bomb, { maxEntries: 0 })).toThrow(/too many entries/i);
  });

  test("parseFigKiwi decodes both deflate-raw and ZSTD Kiwi documents dynamically", () => {
    for (const useZstd of [false, true]) {
      const figBytes = buildMiniFigKiwi({ useZstd });
      expect(isFigKiwiBytes(figBytes)).toBe(true);
      const parsed = parseFigKiwi(figBytes);
      expect(parsed.version).toBe(110);
      expect(parsed.message.nodeChanges).toHaveLength(2);
      expect(parsed.message.nodeChanges[0].type).toBe("DOCUMENT");
      expect(parsed.message.nodeChanges[1].name).toBe("Hero Card");
      expect(parsed.message.nodeChanges[1].opacity).toBeCloseTo(0.75, 4);
    }
  });

  test("decodeCommandsBlob & decodeVectorNetworkBlob decode paths, curves, and arcs", () => {
    // M(10, 20) L(50, 20) Q(60, 40, 50, 60) Z
    const buf = new ArrayBuffer(1 + 8 + 1 + 8 + 1 + 16 + 1);
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    let o = 0;
    u8[o++] = 1; dv.setFloat32(o, 10, true); dv.setFloat32(o + 4, 20, true); o += 8;
    u8[o++] = 2; dv.setFloat32(o, 50, true); dv.setFloat32(o + 4, 20, true); o += 8;
    u8[o++] = 3; dv.setFloat32(o, 60, true); dv.setFloat32(o + 4, 40, true); dv.setFloat32(o + 8, 50, true); dv.setFloat32(o + 12, 60, true); o += 16;
    u8[o++] = 0;
    const cmds = decodeCommandsBlob(u8);
    expect(cmds.map((c) => c.command)).toEqual(["move-to", "line-to", "curve-to", "close-path"]);
    expect(cmds[2].params.x).toBe(50);
    expect(cmds[2].params.y).toBe(60);

    // Vector network triangle: 3 vertices, 3 segments, 1 region with 1 loop
    const vnBuf = new ArrayBuffer(12 + 3 * 12 + 3 * 28 + (8 + 4 + 3 * 4));
    const vnDv = new DataView(vnBuf);
    let vo = 0;
    vnDv.setUint32(vo, 3, true); vo += 4;
    vnDv.setUint32(vo, 3, true); vo += 4;
    vnDv.setUint32(vo, 1, true); vo += 4;
    for (const [x, y] of [[0, 0], [100, 0], [50, 80]]) {
      vnDv.setUint32(vo, 0, true); vnDv.setFloat32(vo + 4, x, true); vnDv.setFloat32(vo + 8, y, true); vo += 12;
    }
    for (const [s, e] of [[0, 1], [1, 2], [2, 0]]) {
      vnDv.setUint32(vo, 0, true);
      vnDv.setUint32(vo + 4, s, true); vnDv.setFloat32(vo + 8, 0, true); vnDv.setFloat32(vo + 12, 0, true);
      vnDv.setUint32(vo + 16, e, true); vnDv.setFloat32(vo + 20, 0, true); vnDv.setFloat32(vo + 24, 0, true);
      vo += 28;
    }
    vnDv.setUint32(vo, 1, true); vnDv.setUint32(vo + 4, 1, true); vo += 8; // 1 region, 1 loop
    vnDv.setUint32(vo, 3, true); vo += 4; // 3 segments in loop
    vnDv.setUint32(vo, 0, true); vnDv.setUint32(vo + 4, 1, true); vnDv.setUint32(vo + 8, 2, true);
    const net = decodeVectorNetworkBlob(new Uint8Array(vnBuf));
    expect(net.vertices).toHaveLength(3);
    expect(net.segments).toHaveLength(3);
    expect(net.regions).toHaveLength(1);
    const vnCmds = vectorNetworkToCommands(net);
    expect(vnCmds[0].command).toBe("move-to");
    expect(vnCmds[vnCmds.length - 1].command).toBe("close-path");

    // Partial donut arc
    const arcCmds = ellipseArcToCommands(100, 100, { startingAngle: 0, endingAngle: Math.PI, innerRadius: 0.5 });
    expect(arcCmds.length).toBeGreaterThan(4);
    expect(arcCmds[arcCmds.length - 1].command).toBe("close-path");
  });

  test("Real fixture smoke test: decodes and normalizes LBP Design.fig when present", () => {
    const samplePath = "/mnt/c/Users/Admin/Downloads/LBP Design - Loyalty Banking Platform.fig";
    if (!existsSync(samplePath)) return;
    const entries = readZipEntries(new Uint8Array(readFileSync(samplePath)));
    const parsed = parseFigKiwi(entries.get("canvas.fig"));
    const meta = JSON.parse(new TextDecoder().decode(entries.get("meta.json")));
    const doc = normalizeFigmaDocument(parsed.message, entries, meta);
    expect(parsed.version).toBe(110);
    expect(doc.pages.length).toBeGreaterThanOrEqual(30);
    expect(doc.variableSets.length).toBe(5);
    expect(doc.stats.expandedNodeCount).toBeGreaterThan(20_000);
  });
});
