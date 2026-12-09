// Dynamic Figma Kiwi binary schema & document decoder.
// Reads the embedded binary Kiwi schema from Chunk 0 and decodes Chunk 1 dynamically
// (supporting both deflate-raw and ZSTD via Bun.zstdDecompressSync) so future Figma schema
// versions work without hardcoded field tables.
import { inflateRawSync } from "node:zlib";

const FIG_PRELUDES = new Set(["fig-kiwi", "fig-jam."]);
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
const MAX_CHUNK_DECOMPRESSED = 200 * 1024 * 1024;

// Built-in Kiwi primitive type IDs (negative integers in binary Kiwi schema):
// -1: bool, -2: byte, -3: int, -4: uint, -5: float, -6: string, -7: int64, -8: uint64
const TYPE_BOOL = -1;
const TYPE_BYTE = -2;
const TYPE_INT = -3;
const TYPE_UINT = -4;
const TYPE_FLOAT = -5;
const TYPE_STRING = -6;
const TYPE_INT64 = -7;
const TYPE_UINT64 = -8;

const KIND_ENUM = 0;
const KIND_STRUCT = 1;
const KIND_MESSAGE = 2;

const FLOAT_SCRATCH_U32 = new Uint32Array(1);
const FLOAT_SCRATCH_F32 = new Float32Array(FLOAT_SCRATCH_U32.buffer);
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false });

export class ByteReader {
  constructor(bytes) {
    this.bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.offset = 0;
    this.length = this.bytes.length;
  }

  readByte() {
    if (this.offset >= this.length) throw new Error("Unexpected end of Kiwi buffer");
    return this.bytes[this.offset++];
  }

  readBytes(count) {
    if (count < 0 || this.offset + count > this.length) throw new Error("Unexpected end of Kiwi buffer");
    const slice = this.bytes.subarray(this.offset, this.offset + count);
    this.offset += count;
    return slice;
  }

  readVarUint() {
    let value = 0;
    let shift = 0;
    while (true) {
      const byte = this.readByte();
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
      if (shift > 35) throw new Error("VarUint overflow in Kiwi stream");
    }
    return value >>> 0;
  }

  readVarInt() {
    const value = this.readVarUint();
    return (value >>> 1) ^ -(value & 1);
  }

  readVarUint64() {
    let value = 0n;
    let shift = 0n;
    while (true) {
      const byte = this.readByte();
      if (shift === 56n) {
        // Kiwi encodes the 9th byte of 64-bit varint as a full 8-bit value
        value |= BigInt(byte) << 56n;
        break;
      }
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7n;
    }
    return value;
  }

  readVarInt64() {
    const u = this.readVarUint64();
    return (u >> 1n) ^ -(u & 1n);
  }

  readVarFloat() {
    // Kiwi float32 encoding: first byte 0 => 0.0; otherwise 4 bytes rotated left by 1 bit
    // (exponent placed in low byte for compact zero-encoding).
    const first = this.readByte();
    if (first === 0) return 0;
    if (this.offset + 3 > this.length) throw new Error("Unexpected end of Kiwi float");
    let bits = first
      | (this.bytes[this.offset] << 8)
      | (this.bytes[this.offset + 1] << 16)
      | (this.bytes[this.offset + 2] << 24);
    this.offset += 3;
    bits = ((bits << 23) | (bits >>> 9)) >>> 0;
    FLOAT_SCRATCH_U32[0] = bits;
    return FLOAT_SCRATCH_F32[0];
  }

  readString() {
    // Kiwi strings are NUL-terminated UTF-8 sequences.
    const start = this.offset;
    while (this.offset < this.length && this.bytes[this.offset] !== 0) {
      this.offset++;
    }
    if (this.offset >= this.length) throw new Error("Unterminated Kiwi string");
    const str = TEXT_DECODER.decode(this.bytes.subarray(start, this.offset));
    this.offset++; // skip NUL terminator
    return str;
  }
}

/** Decodes Kiwi's binary schema representation (Chunk 0 of canvas.fig). */
export function decodeBinarySchema(bytes) {
  const reader = new ByteReader(bytes);
  const definitionCount = reader.readVarUint();
  const definitions = new Array(definitionCount);

  for (let i = 0; i < definitionCount; i++) {
    const name = reader.readString();
    const kind = reader.readByte();
    const fieldCount = reader.readVarUint();
    const fields = new Array(fieldCount);
    const fieldsByValue = new Map();
    const enumByValue = kind === KIND_ENUM ? new Map() : null;

    for (let j = 0; j < fieldCount; j++) {
      const fieldName = reader.readString();
      const typeId = reader.readVarInt();
      const isArray = reader.readByte() !== 0;
      const value = reader.readVarUint();
      const field = { name: fieldName, typeId, isArray, value };
      fields[j] = field;
      fieldsByValue.set(value, field);
      if (enumByValue) enumByValue.set(value, fieldName);
    }

    definitions[i] = { id: i, name, kind, fields, fieldsByValue, enumByValue };
  }

  const byName = new Map(definitions.map((d) => [d.name, d]));
  return { definitions, byName };
}

function decodePrimitive(reader, typeId) {
  switch (typeId) {
    case TYPE_BOOL: return reader.readByte() !== 0;
    case TYPE_BYTE: return reader.readByte();
    case TYPE_INT: return reader.readVarInt();
    case TYPE_UINT: return reader.readVarUint();
    case TYPE_FLOAT: return reader.readVarFloat();
    case TYPE_STRING: return reader.readString();
    case TYPE_INT64: {
      const v = reader.readVarInt64();
      return (v >= -9007199254740991n && v <= 9007199254740991n) ? Number(v) : v.toString();
    }
    case TYPE_UINT64: {
      const v = reader.readVarUint64();
      return v <= 9007199254740991n ? Number(v) : v.toString();
    }
    default:
      throw new Error(`Unknown Kiwi primitive typeId: ${typeId}`);
  }
}

function decodeValue(reader, schema, typeId, isArray, depth = 0) {
  if (depth > 256) throw new Error("Maximum Kiwi nesting depth exceeded");
  if (isArray) {
    const count = reader.readVarUint();
    if (typeId === TYPE_BYTE) {
      // Return raw Uint8Array for byte[] (e.g. blobs, image hashes) — dramatically faster & lower memory.
      return reader.readBytes(count).slice();
    }
    const arr = new Array(count);
    for (let i = 0; i < count; i++) {
      arr[i] = decodeSingle(reader, schema, typeId, depth + 1);
    }
    return arr;
  }
  return decodeSingle(reader, schema, typeId, depth + 1);
}

function decodeSingle(reader, schema, typeId, depth) {
  if (typeId < 0) return decodePrimitive(reader, typeId);
  const def = schema.definitions[typeId];
  if (!def) throw new Error(`Unknown Kiwi definition index: ${typeId}`);

  if (def.kind === KIND_ENUM) {
    const raw = reader.readVarUint();
    return def.enumByValue.get(raw) ?? raw;
  }

  if (def.kind === KIND_STRUCT) {
    const obj = {};
    for (const field of def.fields) {
      obj[field.name] = decodeValue(reader, schema, field.typeId, field.isArray, depth);
    }
    return obj;
  }

  if (def.kind === KIND_MESSAGE) {
    const obj = {};
    while (true) {
      const fieldId = reader.readVarUint();
      if (fieldId === 0) break;
      const field = def.fieldsByValue.get(fieldId);
      if (!field) {
        throw new Error(`Unknown fieldId ${fieldId} in Kiwi message "${def.name}"`);
      }
      obj[field.name] = decodeValue(reader, schema, field.typeId, field.isArray, depth);
    }
    return obj;
  }

  throw new Error(`Unsupported Kiwi definition kind: ${def.kind}`);
}

export function isFigKiwiBytes(bytes) {
  if (!bytes || bytes.length < 16) return false;
  const prelude = TEXT_DECODER.decode(bytes.subarray(0, 8));
  return FIG_PRELUDES.has(prelude);
}

function decompressChunk(chunk) {
  if (
    chunk.length >= 4
    && chunk[0] === ZSTD_MAGIC[0]
    && chunk[1] === ZSTD_MAGIC[1]
    && chunk[2] === ZSTD_MAGIC[2]
    && chunk[3] === ZSTD_MAGIC[3]
  ) {
    if (typeof Bun !== "undefined" && typeof Bun.zstdDecompressSync === "function") {
      const out = new Uint8Array(Bun.zstdDecompressSync(chunk));
      if (out.length > MAX_CHUNK_DECOMPRESSED) {
        throw new Error(`Figma ZSTD chunk exceeds limit (${out.length} > ${MAX_CHUNK_DECOMPRESSED})`);
      }
      return out;
    }
    throw new Error("ZSTD decompression is not available in this runtime");
  }
  return new Uint8Array(inflateRawSync(chunk, { maxOutputLength: MAX_CHUNK_DECOMPRESSED }));
}

/**
 * Parses a raw `canvas.fig` (fig-kiwi / fig-jam.) binary payload.
 * Returns `{ prelude, version, schema, message, extraChunks }`.
 */
export function parseFigKiwi(input, { rootType = "Message" } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isFigKiwiBytes(bytes)) {
    throw new Error("Invalid Figma binary: missing fig-kiwi header");
  }
  const prelude = TEXT_DECODER.decode(bytes.subarray(0, 8));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(8, true);

  const chunks = [];
  let offset = 12;
  while (offset + 4 <= bytes.length) {
    const size = view.getUint32(offset, true);
    offset += 4;
    if (offset + size > bytes.length) {
      throw new Error(`Truncated Figma Kiwi chunk ${chunks.length} (expected ${size} bytes)`);
    }
    chunks.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  if (chunks.length < 2) {
    throw new Error(`Expected at least 2 Kiwi chunks in canvas.fig, found ${chunks.length}`);
  }

  const schemaBytes = decompressChunk(chunks[0]);
  const dataBytes = decompressChunk(chunks[1]);
  const schema = decodeBinarySchema(schemaBytes);
  const rootDef = schema.byName.get(rootType) || schema.definitions.find((d) => d.kind === KIND_MESSAGE);
  if (!rootDef) throw new Error(`Kiwi root message definition "${rootType}" not found`);

  const reader = new ByteReader(dataBytes);
  const message = decodeSingle(reader, schema, rootDef.id, 0);
  return {
    prelude,
    version,
    schema,
    message,
    extraChunks: chunks.slice(2),
  };
}
