// Safe, zero-dependency ZIP v2.0 reader & writer for .fig and .penpot archives.
// Enforces path traversal checks, entry count limits, and bounded decompression (zip-bomb guard).
import { deflateRawSync, inflateRawSync } from "node:zlib";

export const DEFAULT_MAX_ZIP_ENTRIES = 100_000;
export const DEFAULT_MAX_ZIP_TOTAL_BYTES = 250 * 1024 * 1024;
export const DEFAULT_MAX_ZIP_ENTRY_BYTES = 150 * 1024 * 1024;

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Rejects absolute paths, drive prefixes, backslashes, NUL bytes, and ".." traversal segments. */
export function sanitizeZipEntryName(rawName) {
  if (typeof rawName !== "string" || !rawName || rawName.includes("\0")) {
    throw new Error("Invalid ZIP entry path");
  }
  const name = rawName.replace(/\\/g, "/");
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new Error(`Unsafe absolute ZIP entry path: ${rawName}`);
  }
  const parts = name.split("/");
  for (const part of parts) {
    if (part === "..") throw new Error(`Unsafe traversal ZIP entry path: ${rawName}`);
  }
  return name;
}

function findEocdOffset(bytes, view) {
  // EOCD is at least 22 bytes and comment is at most 65535 bytes.
  const minOffset = Math.max(0, bytes.length - 22 - 65535);
  for (let offset = bytes.length - 22; offset >= minOffset; offset--) {
    if (view.getUint32(offset, true) === SIG_EOCD) {
      const commentLen = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLen === bytes.length) return offset;
    }
  }
  return -1;
}

function readZip64Extras(bytes, view, extraStart, extraEnd, needUncomp, needComp, needLocalOff) {
  let off = extraStart;
  let uncomp = null;
  let comp = null;
  let localOff = null;
  while (off + 4 <= extraEnd) {
    const headerId = view.getUint16(off, true);
    const dataSize = view.getUint16(off + 2, true);
    const dataStart = off + 4;
    if (dataStart + dataSize > extraEnd) break;
    if (headerId === 0x0001) {
      let cur = dataStart;
      if (needUncomp && cur + 8 <= dataStart + dataSize) {
        uncomp = Number(view.getBigUint64(cur, true));
        cur += 8;
      }
      if (needComp && cur + 8 <= dataStart + dataSize) {
        comp = Number(view.getBigUint64(cur, true));
        cur += 8;
      }
      if (needLocalOff && cur + 8 <= dataStart + dataSize) {
        localOff = Number(view.getBigUint64(cur, true));
        cur += 8;
      }
      break;
    }
    off = dataStart + dataSize;
  }
  return { uncomp, comp, localOff };
}

/**
 * Reads a ZIP archive into Map<normalizedPath, Uint8Array>.
 * Enforces zip-bomb and path traversal limits.
 */
export function readZipEntries(input, {
  maxEntries = DEFAULT_MAX_ZIP_ENTRIES,
  maxTotalBytes = DEFAULT_MAX_ZIP_TOTAL_BYTES,
  maxEntryBytes = DEFAULT_MAX_ZIP_ENTRY_BYTES,
  verifyCrc = false,
} = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 22) throw new Error("Archive is too small to be a valid ZIP");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(bytes, view);
  if (eocdOffset < 0) throw new Error("Invalid ZIP archive: end-of-central-directory not found");

  let entryCount = view.getUint16(eocdOffset + 10, true);
  let cdSize = view.getUint32(eocdOffset + 12, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  // Support ZIP64 End of Central Directory if present
  if ((entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) && eocdOffset >= 20) {
    const locOff = eocdOffset - 20;
    if (view.getUint32(locOff, true) === SIG_ZIP64_LOCATOR) {
      const zip64EocdOff = Number(view.getBigUint64(locOff + 8, true));
      if (zip64EocdOff >= 0 && zip64EocdOff + 56 <= bytes.length && view.getUint32(zip64EocdOff, true) === SIG_ZIP64_EOCD) {
        entryCount = Number(view.getBigUint64(zip64EocdOff + 32, true));
        cdSize = Number(view.getBigUint64(zip64EocdOff + 40, true));
        cdOffset = Number(view.getBigUint64(zip64EocdOff + 48, true));
      }
    }
  }

  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive has too many entries (${entryCount} > ${maxEntries})`);
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > bytes.length) {
    throw new Error("Invalid ZIP archive: central directory out of bounds");
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const result = new Map();
  let totalDecompressed = 0;
  let offset = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== SIG_CENTRAL) {
      throw new Error("Invalid ZIP archive: malformed central directory entry");
    }
    const method = view.getUint16(offset + 10, true);
    const expectedCrc = view.getUint32(offset + 16, true);
    let compSize = view.getUint32(offset + 20, true);
    let uncompSize = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    let localOffset = view.getUint32(offset + 42, true);

    const nameStart = offset + 46;
    const extraStart = nameStart + nameLen;
    const extraEnd = extraStart + extraLen;
    const nextOffset = extraEnd + commentLen;
    if (nextOffset > bytes.length) throw new Error("Invalid ZIP archive: truncated central directory entry");

    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
      const z64 = readZip64Extras(bytes, view, extraStart, extraEnd, uncompSize === 0xffffffff, compSize === 0xffffffff, localOffset === 0xffffffff);
      if (z64.uncomp !== null) uncompSize = z64.uncomp;
      if (z64.comp !== null) compSize = z64.comp;
      if (z64.localOff !== null) localOffset = z64.localOff;
    }

    const rawName = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    const name = sanitizeZipEntryName(rawName);
    offset = nextOffset;

    if (name.endsWith("/")) continue; // directory entry

    if (uncompSize > maxEntryBytes) {
      throw new Error(`ZIP entry "${name}" exceeds maximum allowed size (${uncompSize} > ${maxEntryBytes})`);
    }
    if (totalDecompressed + uncompSize > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds maximum total decompressed size (${maxTotalBytes} bytes)`);
    }

    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== SIG_LOCAL) {
      throw new Error(`Invalid ZIP archive: bad local header for "${name}"`);
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > bytes.length) {
      throw new Error(`Invalid ZIP archive: truncated entry data for "${name}"`);
    }

    const compressedSlice = bytes.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = compressedSlice.slice();
    } else if (method === 8) {
      const remaining = Math.min(maxEntryBytes, maxTotalBytes - totalDecompressed);
      data = new Uint8Array(inflateRawSync(compressedSlice, { maxOutputLength: remaining }));
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${name}"`);
    }

    if (data.length > maxEntryBytes || totalDecompressed + data.length > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds decompressed size limit (${maxTotalBytes} bytes)`);
    }
    if (verifyCrc && crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC mismatch for "${name}"`);
    }

    totalDecompressed += data.length;
    result.set(name, data);
  }

  return result;
}

/** Checks if bytes start with the standard ZIP local file header magic ("PK\x03\x04"). */
export function isZipBytes(bytes) {
  return bytes && bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

const ALREADY_COMPRESSED_EXT = /\.(png|jpe?g|webp|gif|woff2?)$/i;

/**
 * Writes an array of `{ name, data, compress? }` entries into a standard ZIP v2.0 archive.
 */
export function writeZipEntries(entries) {
  const encoder = new TextEncoder();
  const prepared = [];
  let localTotal = 0;
  let centralTotal = 0;

  for (const entry of entries) {
    const name = sanitizeZipEntryName(entry.name);
    const nameBytes = encoder.encode(name);
    const raw = typeof entry.data === "string"
      ? encoder.encode(entry.data)
      : (entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data));
    const shouldCompress = entry.compress !== undefined
      ? Boolean(entry.compress)
      : (raw.length > 64 && !ALREADY_COMPRESSED_EXT.test(name));

    let payload = raw;
    let method = 0;
    if (shouldCompress) {
      const deflated = new Uint8Array(deflateRawSync(raw, { level: 3 }));
      if (deflated.length < raw.length) {
        payload = deflated;
        method = 8;
      }
    }

    const crc = crc32(raw);
    const localOffset = localTotal;
    localTotal += 30 + nameBytes.length + payload.length;
    centralTotal += 46 + nameBytes.length;
    prepared.push({ nameBytes, rawLen: raw.length, payload, method, crc, localOffset });
  }

  const out = new Uint8Array(localTotal + centralTotal + 22);
  const view = new DataView(out.buffer);
  let offset = 0;

  // Local file headers + payloads
  for (const item of prepared) {
    view.setUint32(offset, SIG_LOCAL, true);
    view.setUint16(offset + 4, 20, true); // version needed 2.0
    view.setUint16(offset + 6, 0x0800, true); // UTF-8 flag
    view.setUint16(offset + 8, item.method, true);
    view.setUint16(offset + 10, 0, true); // time
    view.setUint16(offset + 12, 0x5421, true); // date
    view.setUint32(offset + 14, item.crc, true);
    view.setUint32(offset + 18, item.payload.length, true);
    view.setUint32(offset + 22, item.rawLen, true);
    view.setUint16(offset + 26, item.nameBytes.length, true);
    view.setUint16(offset + 28, 0, true);
    out.set(item.nameBytes, offset + 30);
    out.set(item.payload, offset + 30 + item.nameBytes.length);
    offset += 30 + item.nameBytes.length + item.payload.length;
  }

  // Central directory headers
  const cdStart = offset;
  for (const item of prepared) {
    view.setUint32(offset, SIG_CENTRAL, true);
    view.setUint16(offset + 4, 20, true); // version made by
    view.setUint16(offset + 6, 20, true); // version needed
    view.setUint16(offset + 8, 0x0800, true); // UTF-8 flag
    view.setUint16(offset + 10, item.method, true);
    view.setUint16(offset + 12, 0, true);
    view.setUint16(offset + 14, 0x5421, true);
    view.setUint32(offset + 16, item.crc, true);
    view.setUint32(offset + 20, item.payload.length, true);
    view.setUint32(offset + 24, item.rawLen, true);
    view.setUint16(offset + 28, item.nameBytes.length, true);
    view.setUint16(offset + 30, 0, true);
    view.setUint16(offset + 32, 0, true);
    view.setUint16(offset + 34, 0, true);
    view.setUint16(offset + 36, 0, true);
    view.setUint32(offset + 38, 0, true);
    view.setUint32(offset + 42, item.localOffset, true);
    out.set(item.nameBytes, offset + 46);
    offset += 46 + item.nameBytes.length;
  }

  // End of central directory
  view.setUint32(offset, SIG_EOCD, true);
  view.setUint16(offset + 4, 0, true);
  view.setUint16(offset + 6, 0, true);
  view.setUint16(offset + 8, prepared.length, true);
  view.setUint16(offset + 10, prepared.length, true);
  view.setUint32(offset + 12, centralTotal, true);
  view.setUint32(offset + 16, cdStart, true);
  view.setUint16(offset + 20, 0, true);

  return out;
}
