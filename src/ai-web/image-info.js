// Type and size of a PNG, JPEG, GIF or WebP image, read from its bytes (shared by uploads and web research).
/** → { mime, ext, width, height } | null */
export function imageInfo(bytes) {
  const b = bytes;
  const u16be = (i) => (b[i] << 8) | b[i + 1];
  const u32be = (i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
  const ascii = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
  let info = null;
  if (b.length >= 24 && u32be(0) === 0x89504e47 && ascii(12, 4) === "IHDR") {
    info = { mime: "image/png", ext: "png", width: u32be(16), height: u32be(20) };
  } else if (b.length >= 10 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) {
    info = { mime: "image/gif", ext: "gif", width: b[6] | (b[7] << 8), height: b[8] | (b[9] << 8) };
  } else if (b.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const kind = ascii(12, 4);
    if (kind === "VP8 ") info = { width: (b[26] | (b[27] << 8)) & 0x3fff, height: (b[28] | (b[29] << 8)) & 0x3fff };
    else if (kind === "VP8L") info = { width: 1 + (((b[22] & 0x3f) << 8) | b[21]), height: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
    else if (kind === "VP8X") info = { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    if (info) Object.assign(info, { mime: "image/webp", ext: "webp" });
  } else if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    // JPEG: walk the segments to the first start-of-frame marker.
    for (let i = 2; i + 9 < b.length && b[i] === 0xff;) {
      const marker = b[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        info = { mime: "image/jpeg", ext: "jpg", width: u16be(i + 7), height: u16be(i + 5) };
        break;
      }
      i += 2 + u16be(i + 2);
    }
  }
  if (!info || !(info.width > 0 && info.height > 0 && info.width <= 20000 && info.height <= 20000)) return null;
  return info;
}
