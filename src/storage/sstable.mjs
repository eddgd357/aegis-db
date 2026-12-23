import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

import { BloomFilter } from './bloom.mjs';
import { crc32c, crc32cByte, maskCrc } from './crc32.mjs';

export const SSTABLE_MAGIC = 0xAE615DB1557AB1E0n;
export const FOOTER_SIZE = 48;
export const BLOCK_TRAILER_SIZE = 5;
export const DEFAULT_BLOCK_SIZE = 4096;
export const DEFAULT_RESTART_INTERVAL = 16;
export const COMPRESSION_NONE = 0;
export const COMPRESSION_DEFLATE = 1;
export const PUT = 1;
export const DELETE = 0;
export const TYPE_PUT = PUT;
export const TYPE_DELETE = DELETE;

const HANDLE_SIZE = 12;
const INTERNAL_KEY_SUFFIX_SIZE = 8;
const MAX_UINT32 = 0xffffffff;
const MAX_INFLATED_BLOCK_BYTES = 64 * 1024 * 1024;
const textEncoder = new TextEncoder();

/**
 * @typedef {{ offset: number, size: number }} BlockHandle
 * @typedef {{ key: Buffer, value: Buffer }} SSTableEntry
 * @typedef {{ key: Buffer, value: Buffer, userKey?: Buffer, seq?: number, type?: number }} SSTableReadEntry
 * @typedef {{ minKey: Buffer | null, maxKey: Buffer | null, entryCount: number,
 *   minSeq: number, maxSeq: number, rawSize: number, compressedSize: number,
 *   tombstoneCount: number, createdAt: string, level: number, internalKeys: boolean,
 *   blockCount: number, restartInterval: number, blockSize: number,
 *   compression: 'none' | 'deflate', version: number, fileSize?: number,
 *   filePath?: string }} SSTableMetadata
 */

/** @param {unknown} value @param {string} name */
function assertOptions(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is string} */
function assertPath(value, name = 'SSTable path') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** @param {Uint8Array | string} value @param {string} name @returns {Buffer} */
function toBytes(value, name) {
  if (typeof value === 'string') {
    return Buffer.from(textEncoder.encode(value));
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError(`${name} must be a Uint8Array, Buffer, or string`);
}

/** @param {Uint8Array} left @param {Uint8Array} right @returns {number} */
export function compareKeys(left, right) {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) {
    throw new TypeError('Keys must be Uint8Arrays or Buffers');
  }
  if (Buffer.isBuffer(left) && Buffer.isBuffer(right)) {
    return left.compare(right);
  }
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return left.length - right.length;
}

/**
 * Reads the sequence and type from an internal key suffix without allocating
 * or copying the user-key prefix.
 *
 * @param {Uint8Array} key
 * @returns {{ seq: number, type: number }}
 */
export function readInternalKeyTag(key) {
  if (!(key instanceof Uint8Array)) {
    throw new TypeError('Internal key must be a Uint8Array or Buffer');
  }
  const suffixOffset = key.length - INTERNAL_KEY_SUFFIX_SIZE;
  if (suffixOffset < 0) {
    throw new RangeError('Internal key is shorter than its 8-byte suffix');
  }
  const low = key[suffixOffset]
    + key[suffixOffset + 1] * 0x100
    + key[suffixOffset + 2] * 0x10000
    + key[suffixOffset + 3] * 0x1000000;
  const high = key[suffixOffset + 4]
    + key[suffixOffset + 5] * 0x100
    + key[suffixOffset + 6] * 0x10000
    + key[suffixOffset + 7] * 0x1000000;
  const type = low & 0xff;
  if (type !== PUT && type !== DELETE) {
    throw new RangeError(`Invalid internal key value type ${type}`);
  }
  if (high > 0x1fffffff) {
    throw new RangeError('Internal key sequence exceeds the safe-integer range');
  }
  return { seq: high * 0x1000000 + (low >>> 8), type };
}

/**
 * Returns a zero-copy view of the user-key portion of an internal key.
 *
 * @param {Uint8Array} key
 * @returns {Buffer}
 */
export function internalKeyUserKey(key) {
  readInternalKeyTag(key);
  return Buffer.from(key.buffer, key.byteOffset, key.length - INTERNAL_KEY_SUFFIX_SIZE);
}

/**
 * Compares the user-key prefix of an internal key with a plain user key
 * without allocating decoded key objects.
 *
 * @param {Uint8Array} internalKey
 * @param {Uint8Array} userKey
 * @returns {number}
 */
export function compareInternalUserKey(internalKey, userKey) {
  const userLength = internalKey.length - INTERNAL_KEY_SUFFIX_SIZE;
  if (userLength < 0) {
    throw new RangeError('Internal key is shorter than its 8-byte suffix');
  }
  const shared = Math.min(userLength, userKey.length);
  for (let index = 0; index < shared; index += 1) {
    if (internalKey[index] !== userKey[index]) return internalKey[index] < userKey[index] ? -1 : 1;
  }
  return userLength - userKey.length;
}

/** @param {Uint8Array} key @returns {{ userKey: Buffer, seq: number, type: number }} */
export function decodeInternalKey(key) {
  const { seq, type } = readInternalKeyTag(key);
  return {
    userKey: Buffer.from(key.subarray(0, key.length - INTERNAL_KEY_SUFFIX_SIZE)),
    seq,
    type,
  };
}

/**
 * Encodes a user key, descending sequence number, and value type. The unsigned
 * 64-bit tag is stored little-endian as (seq << 8) | type.
 *
 * @param {Uint8Array | string} userKey
 * @param {number} seq
 * @param {number} [type=PUT]
 * @returns {Buffer}
 */
export function encodeInternalKey(userKey, seq, type = PUT) {
  assertSafeInteger(seq, 'seq');
  if (type !== PUT && type !== DELETE) {
    throw new RangeError('Internal key type must be PUT (1) or DELETE (0)');
  }
  const userBytes = toBytes(userKey, 'userKey');
  const result = Buffer.allocUnsafe(userBytes.length + INTERNAL_KEY_SUFFIX_SIZE);
  result.set(userBytes, 0);
  const lowSeq = seq % 0x1000000;
  result[userBytes.length] = type;
  result[userBytes.length + 1] = lowSeq & 0xff;
  result[userBytes.length + 2] = (lowSeq >>> 8) & 0xff;
  result[userBytes.length + 3] = (lowSeq >>> 16) & 0xff;
  const highSeq = Math.floor(seq / 0x1000000);
  result[userBytes.length + 4] = highSeq & 0xff;
  result[userBytes.length + 5] = (highSeq >>> 8) & 0xff;
  result[userBytes.length + 6] = (highSeq >>> 16) & 0xff;
  result[userBytes.length + 7] = (highSeq >>> 24) & 0xff;
  return result;
}

export const makeInternalKey = encodeInternalKey;
export const parseInternalKey = decodeInternalKey;

/**
 * Orders internal keys by user key ascending, sequence descending, then type
 * descending (PUT before DELETE for an identical user key and sequence).
 *
 * @param {Uint8Array} left
 * @param {Uint8Array} right
 * @returns {number}
 */
export function compareInternalKeys(left, right) {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) {
    throw new TypeError('Internal key must be a Uint8Array or Buffer');
  }
  const leftUserLength = left.length - INTERNAL_KEY_SUFFIX_SIZE;
  const rightUserLength = right.length - INTERNAL_KEY_SUFFIX_SIZE;
  if (leftUserLength < 0 || rightUserLength < 0) {
    throw new RangeError('Internal key is shorter than its 8-byte suffix');
  }
  const shared = Math.min(leftUserLength, rightUserLength);
  for (let index = 0; index < shared; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  if (leftUserLength !== rightUserLength) return leftUserLength - rightUserLength;

  const leftType = left[leftUserLength];
  const rightType = right[rightUserLength];
  if ((leftType !== PUT && leftType !== DELETE) || (rightType !== PUT && rightType !== DELETE)) {
    throw new RangeError(`Invalid internal key value type ${leftType !== PUT && leftType !== DELETE ? leftType : rightType}`);
  }
  if (left[leftUserLength + 7] > 0x1f || right[rightUserLength + 7] > 0x1f) {
    throw new RangeError('Internal key sequence exceeds the safe-integer range');
  }
  for (let index = 7; index >= 1; index -= 1) {
    const leftByte = left[leftUserLength + index];
    const rightByte = right[rightUserLength + index];
    if (leftByte !== rightByte) return rightByte - leftByte;
  }
  return rightType - leftType;
}

/** @param {number} value @returns {number} */
function varintLength(value) {
  assertSafeInteger(value, 'varint value');
  let length = 1;
  while (value >= 128) {
    value = Math.floor(value / 128);
    length += 1;
  }
  return length;
}

/** @param {number} value @param {Buffer} output @param {number} offset @returns {number} */
function writeVarint(value, output, offset) {
  let remaining = value;
  do {
    const byte = remaining % 128;
    remaining = Math.floor(remaining / 128);
    output[offset] = remaining === 0 ? byte : byte | 0x80;
    offset += 1;
  } while (remaining !== 0);
  return offset;
}

/** @param {Uint8Array} bytes @param {number} offset @param {number} limit */
function decodeVarint(bytes, offset, limit) {
  let value = 0;
  let multiplier = 1;
  const start = offset;
  while (offset < limit && offset - start < 10) {
    const byte = bytes[offset];
    const position = offset - start;
    offset += 1;
    if (position === 9 && (byte & 0x7f) !== 0) {
      throw new RangeError('SSTable varint exceeds the safe-integer range');
    }
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      if (!Number.isSafeInteger(value)) {
        throw new RangeError('SSTable varint exceeds the safe-integer range');
      }
      return { value, offset };
    }
    multiplier *= 128;
  }
  if (offset >= limit) {
    throw new RangeError('Truncated SSTable varint');
  }
  throw new RangeError('SSTable varint is too long');
}

/** @param {number} offset @param {number} size @returns {Buffer} */
function encodeHandle(offset, size) {
  assertSafeInteger(offset, 'block offset');
  if (!Number.isInteger(size) || size < 0 || size > MAX_UINT32) {
    throw new RangeError('Block size must fit in an unsigned 32-bit integer');
  }
  const result = Buffer.allocUnsafe(HANDLE_SIZE);
  result.writeUInt32LE(offset % 0x100000000, 0);
  result.writeUInt32LE(Math.floor(offset / 0x100000000), 4);
  result.writeUInt32LE(size, 8);
  return result;
}

/** @param {Uint8Array} bytes @returns {BlockHandle} */
function decodeHandle(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== HANDLE_SIZE) {
    throw new RangeError('Block handle must contain exactly 12 bytes');
  }
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const low = buffer.readUInt32LE(0);
  const high = buffer.readUInt32LE(4);
  if (high > 0x1fffff) {
    throw new RangeError('Block offset exceeds the safe-integer range');
  }
  return { offset: high * 0x100000000 + low, size: buffer.readUInt32LE(8) };
}

/** @param {SSTableEntry[]} entries @param {number} restartInterval */
function encodeBlock(entries, restartInterval) {
  const restarts = [];
  const sharedLengths = new Array(entries.length);
  let length = 0;
  let previousKey = Buffer.alloc(0);
  for (let index = 0; index < entries.length; index += 1) {
    const { key, value } = entries[index];
    const restart = index % restartInterval === 0;
    if (restart) restarts.push(length);
    let shared = 0;
    if (!restart) {
      const maximum = Math.min(previousKey.length, key.length);
      while (shared < maximum && previousKey[shared] === key[shared]) shared += 1;
    }
    sharedLengths[index] = shared;
    const nonShared = key.length - shared;
    length += varintLength(shared) + varintLength(nonShared) + varintLength(value.length)
      + nonShared + value.length;
    previousKey = key;
  }

  const output = Buffer.allocUnsafe(length + restarts.length * 4 + 4);
  let offset = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const { key, value } = entries[index];
    const shared = sharedLengths[index];
    offset = writeVarint(shared, output, offset);
    offset = writeVarint(key.length - shared, output, offset);
    offset = writeVarint(value.length, output, offset);
    output.set(key.subarray(shared), offset);
    offset += key.length - shared;
    output.set(value, offset);
    offset += value.length;
  }
  for (const restart of restarts) {
    output.writeUInt32LE(restart, offset);
    offset += 4;
  }
  output.writeUInt32LE(restarts.length, offset);
  return output;
}

/**
 * @param {Uint8Array} bytes
 * @returns {{ entries: SSTableEntry[], restartIndices: number[], byteLength: number }}
 */
function decodeBlock(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) {
    throw new RangeError('SSTable block is truncated');
  }
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const restartCount = buffer.readUInt32LE(buffer.length - 4);
  const restartBytes = restartCount * 4;
  const restartArrayOffset = buffer.length - 4 - restartBytes;
  if (restartArrayOffset < 0) {
    throw new RangeError('SSTable restart array extends before the block');
  }

  /** @type {SSTableEntry[]} */
  const entries = [];
  /** @type {number[]} */
  const entryOffsets = [];
  let offset = 0;
  let expandedBytes = 0;
  let previousKey = Buffer.alloc(0);
  while (offset < restartArrayOffset) {
    const entryOffset = offset;
    const sharedResult = decodeVarint(buffer, offset, restartArrayOffset);
    const nonSharedResult = decodeVarint(buffer, sharedResult.offset, restartArrayOffset);
    const valueResult = decodeVarint(buffer, nonSharedResult.offset, restartArrayOffset);
    offset = valueResult.offset;
    if (sharedResult.value > previousKey.length) {
      throw new RangeError('SSTable entry shares more bytes than its predecessor');
    }
    const required = nonSharedResult.value + valueResult.value;
    if (!Number.isSafeInteger(required) || required > restartArrayOffset - offset) {
      throw new RangeError('Truncated SSTable key or value');
    }
    const keyLength = sharedResult.value + nonSharedResult.value;
    expandedBytes += keyLength + valueResult.value;
    if (!Number.isSafeInteger(expandedBytes) || expandedBytes > MAX_INFLATED_BLOCK_BYTES) {
      throw new RangeError('SSTable block expanded entry data exceeds the 64 MiB limit');
    }
    const key = Buffer.allocUnsafe(keyLength);
    previousKey.copy(key, 0, 0, sharedResult.value);
    buffer.copy(key, sharedResult.value, offset, offset + nonSharedResult.value);
    offset += nonSharedResult.value;
    const value = Buffer.allocUnsafe(valueResult.value);
    buffer.copy(value, 0, offset, offset + valueResult.value);
    offset += valueResult.value;
    entryOffsets.push(entryOffset);
    entries.push({ key, value });
    previousKey = key;
  }
  if (offset !== restartArrayOffset) {
    throw new RangeError('SSTable entries overlap the restart array');
  }

  const entryIndicesByOffset = new Map(entryOffsets.map((entryOffset, index) => [entryOffset, index]));
  const restartIndices = [];
  for (let index = 0; index < restartCount; index += 1) {
    const restartOffset = buffer.readUInt32LE(restartArrayOffset + index * 4);
    const entryIndex = entryIndicesByOffset.get(restartOffset);
    if (entryIndex === undefined) {
      throw new RangeError('SSTable restart point does not reference an entry boundary');
    }
    if (index > 0 && restartOffset <= buffer.readUInt32LE(restartArrayOffset + (index - 1) * 4)) {
      throw new RangeError('SSTable restart points are not strictly increasing');
    }
    restartIndices.push(entryIndex);
  }
  if ((entries.length === 0) !== (restartCount === 0)
    || (restartCount > 0 && buffer.readUInt32LE(restartArrayOffset) !== 0)) {
    throw new RangeError('Malformed SSTable restart array');
  }
  return { entries, restartIndices, byteLength: bytes.length };
}

/** @param {number} type @param {Uint8Array} payload */
function blockChecksum(type, payload) {
  return maskCrc(crc32c(payload, crc32cByte(type)));
}

/** @param {Uint8Array} payload @param {0 | 1} compression */
function encodeStoredBlock(payload, compression) {
  let storedPayload = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  let type = COMPRESSION_NONE;
  if (compression === COMPRESSION_DEFLATE) {
    const compressed = deflateSync(payload);
    if (compressed.length < payload.length) {
      storedPayload = compressed;
      type = COMPRESSION_DEFLATE;
    }
  }
  const trailer = Buffer.allocUnsafe(BLOCK_TRAILER_SIZE);
  trailer[0] = type;
  trailer.writeUInt32LE(blockChecksum(type, storedPayload), 1);
  return Buffer.concat([storedPayload, trailer]);
}

export class SSTableChecksumError extends Error {
  /** @param {string} blockType @param {number} offset @param {number} expected @param {number} actual */
  constructor(blockType, offset, expected, actual) {
    super(`SSTable ${blockType} checksum mismatch at offset ${offset}`);
    this.name = 'SSTableChecksumError';
    this.blockType = blockType;
    this.offset = offset;
    this.expected = expected;
    this.actual = actual;
  }
}

export class SSTableFormatError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options) {
    super(message, options);
    this.name = 'SSTableFormatError';
  }
}

/** @param {BlockHandle} handle @param {number} fileSize @param {string} blockType */
function validateHandle(handle, fileSize, blockType) {
  if (!Number.isSafeInteger(handle.offset) || handle.offset < 0
    || !Number.isInteger(handle.size) || handle.size < BLOCK_TRAILER_SIZE
    || handle.offset > fileSize - FOOTER_SIZE
    || handle.size > fileSize - FOOTER_SIZE - handle.offset) {
    throw new SSTableFormatError(`Invalid ${blockType} block handle`);
  }
}

/**
 * @param {import('node:fs/promises').FileHandle} file
 * @param {BlockHandle} handle
 * @param {number} fileSize
 * @param {string} blockType
 */
async function readStoredBlock(file, handle, fileSize, blockType) {
  validateHandle(handle, fileSize, blockType);
  const stored = Buffer.allocUnsafe(handle.size);
  let read = 0;
  while (read < stored.length) {
    const result = await file.read(stored, read, stored.length - read, handle.offset + read);
    if (result.bytesRead === 0) {
      throw new SSTableFormatError(`Truncated ${blockType} block at offset ${handle.offset}`);
    }
    read += result.bytesRead;
  }
  const payloadLength = stored.length - BLOCK_TRAILER_SIZE;
  const payload = stored.subarray(0, payloadLength);
  const type = stored[payloadLength];
  if (type !== COMPRESSION_NONE && type !== COMPRESSION_DEFLATE) {
    throw new SSTableFormatError(`Unknown ${blockType} compression type ${type}`);
  }
  const expected = stored.readUInt32LE(payloadLength + 1);
  const actual = blockChecksum(type, payload);
  if (expected !== actual) {
    throw new SSTableChecksumError(blockType, handle.offset, expected, actual);
  }
  if (type === COMPRESSION_NONE) {
    return payload;
  }
  try {
    return inflateSync(payload, { maxOutputLength: MAX_INFLATED_BLOCK_BYTES });
  } catch (error) {
    throw new SSTableFormatError(`Cannot decompress ${blockType} block`, { cause: error });
  }
}

/** @param {BlockHandle} index @param {BlockHandle} filter @param {BlockHandle} meta */
function encodeFooter(index, filter, meta) {
  const footer = Buffer.allocUnsafe(FOOTER_SIZE);
  footer.set(encodeHandle(index.offset, index.size), 0);
  footer.set(encodeHandle(filter.offset, filter.size), HANDLE_SIZE);
  footer.set(encodeHandle(meta.offset, meta.size), HANDLE_SIZE * 2);
  footer.writeBigUInt64LE(SSTABLE_MAGIC, HANDLE_SIZE * 3);
  footer.writeUInt32LE(maskCrc(crc32c(footer.subarray(0, FOOTER_SIZE - 4))), FOOTER_SIZE - 4);
  return footer;
}

/** @param {Uint8Array} footer @param {number} offset */
function decodeFooter(footer, offset = 0) {
  if (!(footer instanceof Uint8Array) || footer.length !== FOOTER_SIZE) {
    throw new SSTableFormatError('SSTable footer must be exactly 48 bytes');
  }
  const buffer = Buffer.from(footer.buffer, footer.byteOffset, footer.byteLength);
  if (buffer.readBigUInt64LE(HANDLE_SIZE * 3) !== SSTABLE_MAGIC) {
    throw new SSTableFormatError('Invalid SSTable footer magic');
  }
  const expected = buffer.readUInt32LE(FOOTER_SIZE - 4);
  const actual = maskCrc(crc32c(buffer.subarray(0, FOOTER_SIZE - 4)));
  if (expected !== actual) {
    throw new SSTableChecksumError('footer', offset, expected, actual);
  }
  return {
    index: decodeHandle(buffer.subarray(0, HANDLE_SIZE)),
    filter: decodeHandle(buffer.subarray(HANDLE_SIZE, HANDLE_SIZE * 2)),
    meta: decodeHandle(buffer.subarray(HANDLE_SIZE * 2, HANDLE_SIZE * 3)),
  };
}

/** @param {unknown} value @returns {SSTableMetadata} */
function decodeMetadata(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SSTableFormatError('SSTable metadata must be a JSON object');
  }
  const source = /** @type {Record<string, unknown>} */ (value);
  for (const field of ['entryCount', 'minSeq', 'maxSeq', 'rawSize', 'compressedSize',
    'tombstoneCount', 'level', 'blockCount', 'restartInterval', 'blockSize', 'version']) {
    if (!Number.isSafeInteger(source[field]) || source[field] < 0) {
      throw new SSTableFormatError(`Invalid SSTable metadata field ${field}`);
    }
  }
  if (source.internalKeys !== undefined && typeof source.internalKeys !== 'boolean') {
    throw new SSTableFormatError('Invalid SSTable internalKeys metadata');
  }
  if (typeof source.createdAt !== 'string'
    || (source.minKey !== null && typeof source.minKey !== 'string')
    || (source.maxKey !== null && typeof source.maxKey !== 'string')
    || (source.compression !== 'none' && source.compression !== 'deflate')) {
    throw new SSTableFormatError('Malformed SSTable metadata');
  }
  return {
    version: /** @type {number} */ (source.version),
    minKey: source.minKey === null ? null : Buffer.from(/** @type {string} */ (source.minKey), 'base64'),
    maxKey: source.maxKey === null ? null : Buffer.from(/** @type {string} */ (source.maxKey), 'base64'),
    entryCount: /** @type {number} */ (source.entryCount),
    minSeq: /** @type {number} */ (source.minSeq),
    maxSeq: /** @type {number} */ (source.maxSeq),
    rawSize: /** @type {number} */ (source.rawSize),
    compressedSize: /** @type {number} */ (source.compressedSize),
    tombstoneCount: /** @type {number} */ (source.tombstoneCount),
    createdAt: source.createdAt,
    level: /** @type {number} */ (source.level),
    internalKeys: source.internalKeys === true,
    blockCount: /** @type {number} */ (source.blockCount),
    restartInterval: /** @type {number} */ (source.restartInterval),
    blockSize: /** @type {number} */ (source.blockSize),
    compression: source.compression,
  };
}

/** @param {SSTableMetadata} metadata */
function encodeMetadata(metadata) {
  return Buffer.from(JSON.stringify({
    ...metadata,
    minKey: metadata.minKey === null ? null : metadata.minKey.toString('base64'),
    maxKey: metadata.maxKey === null ? null : metadata.maxKey.toString('base64'),
  }));
}

/** @param {string} directory */
async function syncDirectory(directory) {
  let handle;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch (error) {
    if (!['EPERM', 'EINVAL', 'EISDIR', 'ENOTSUP'].includes(error?.code)) {
      throw error;
    }
  } finally {
    await handle?.close();
  }
}

export class BlockCache {
  /** @param {number} capacityBytes */
  constructor(capacityBytes) {
    assertSafeInteger(capacityBytes, 'BlockCache capacity');
    this._capacity = capacityBytes;
    this._bytes = 0;
    this._hits = 0;
    this._misses = 0;
    this._evictions = 0;
    /** @type {Map<unknown, { key: unknown, value: unknown, size: number, previous: object|null, next: object|null }>} */
    this._entries = new Map();
    this._oldest = null;
    this._newest = null;
  }

  get capacity() { return this._capacity; }
  get capacityBytes() { return this._capacity; }
  get byteSize() { return this._bytes; }
  get size() { return this._entries.size; }
  get hits() { return this._hits; }
  get misses() { return this._misses; }
  get evictions() { return this._evictions; }
  get lookups() { return this._hits + this._misses; }
  get hitRate() { return this.lookups === 0 ? 0 : this._hits / this.lookups; }
  get stats() {
    return {
      capacity: this._capacity,
      capacityBytes: this._capacity,
      byteSize: this._bytes,
      size: this.size,
      hits: this._hits,
      misses: this._misses,
      evictions: this._evictions,
      lookups: this.lookups,
      hitRate: this.hitRate,
    };
  }

  getStats() { return this.stats; }

  /** @param {unknown} key */
  get(key) {
    const entry = this._entries.get(key);
    if (entry === undefined) {
      this._misses += 1;
      return undefined;
    }
    if (entry !== this._newest) {
      this._detach(entry);
      this._append(entry);
    }
    this._hits += 1;
    return entry.value;
  }

  /** @param {object} entry */
  _detach(entry) {
    if (entry.previous === null) this._oldest = entry.next;
    else entry.previous.next = entry.next;
    if (entry.next === null) this._newest = entry.previous;
    else entry.next.previous = entry.previous;
    entry.previous = null;
    entry.next = null;
  }

  /** @param {object} entry */
  _append(entry) {
    entry.previous = this._newest;
    if (this._newest === null) this._oldest = entry;
    else this._newest.next = entry;
    this._newest = entry;
  }

  /** @param {unknown} key */
  peek(key) {
    return this._entries.get(key)?.value;
  }

  /** @param {unknown} key */
  has(key) {
    return this._entries.has(key);
  }

  /**
   * @param {unknown} key
   * @param {unknown} value
   * @param {number} [size] Explicit charge; defaults to value.byteLength.
   */
  set(key, value, size = value?.byteLength) {
    assertSafeInteger(size, 'BlockCache entry size');
    if (this._entries.has(key)) {
      this.delete(key);
    }
    if (size > this._capacity || this._capacity === 0) {
      return this;
    }
    while (this._bytes + size > this._capacity && this._oldest !== null) {
      this._evict(this._oldest.key);
      this._evictions += 1;
    }
    const entry = { key, value, size, previous: null, next: null };
    this._entries.set(key, entry);
    this._append(entry);
    this._bytes += size;
    return this;
  }

  /** @param {unknown} key */
  _evict(key) {
    const entry = this._entries.get(key);
    if (entry !== undefined) {
      this._detach(entry);
      this._bytes -= entry.size;
      this._entries.delete(key);
    }
  }

  /** @param {unknown} key */
  delete(key) {
    const existed = this._entries.has(key);
    this._evict(key);
    return existed;
  }

  clear() {
    this._entries.clear();
    this._oldest = null;
    this._newest = null;
    this._bytes = 0;
    return this;
  }

  resetStats() {
    this._hits = 0;
    this._misses = 0;
    this._evictions = 0;
    return this;
  }
}

export class SSTableBuilder {
  /**
   * @param {string} filePath
   * @param {{ blockSize?: number, restartInterval?: number,
   *   compression?: boolean | 'none' | 'deflate' | 0 | 1,
   *   bloomFalsePositiveRate?: number, level?: number,
   *   createdAt?: string | Date, internalKeys?: boolean }} [options]
   */
  constructor(filePath, options = {}) {
    assertPath(filePath);
    assertOptions(options, 'SSTableBuilder options');
    const {
      blockSize = DEFAULT_BLOCK_SIZE,
      restartInterval = DEFAULT_RESTART_INTERVAL,
      compression = 'deflate',
      bloomFalsePositiveRate = 0.01,
      level = 0,
      createdAt = new Date(),
      internalKeys = false,
    } = options;
    if (!Number.isSafeInteger(blockSize) || blockSize < 64) {
      throw new RangeError('blockSize must be an integer of at least 64 bytes');
    }
    if (!Number.isSafeInteger(restartInterval) || restartInterval < 1) {
      throw new RangeError('restartInterval must be a positive integer');
    }
    if (!Number.isSafeInteger(level) || level < 0) {
      throw new RangeError('level must be a non-negative integer');
    }
    if (typeof bloomFalsePositiveRate !== 'number'
      || !Number.isFinite(bloomFalsePositiveRate)
      || bloomFalsePositiveRate <= 0 || bloomFalsePositiveRate >= 1) {
      throw new RangeError('bloomFalsePositiveRate must be between 0 and 1');
    }
    if (typeof internalKeys !== 'boolean') {
      throw new TypeError('internalKeys must be a boolean');
    }
    if (![true, false, 'none', 'deflate', COMPRESSION_NONE, COMPRESSION_DEFLATE].includes(compression)) {
      throw new TypeError('compression must be none, deflate, or a boolean');
    }
    const date = createdAt instanceof Date ? createdAt : new Date(createdAt);
    if (Number.isNaN(date.getTime())) {
      throw new RangeError('createdAt must be a valid date');
    }

    this._path = filePath;
    this._blockSize = blockSize;
    this._restartInterval = restartInterval;
    this._compression = compression === true || compression === 'deflate' || compression === COMPRESSION_DEFLATE
      ? COMPRESSION_DEFLATE
      : COMPRESSION_NONE;
    this._bloomFalsePositiveRate = bloomFalsePositiveRate;
    this._level = level;
    this._createdAt = date.toISOString();
    this._internalKeys = internalKeys;
    this._comparator = internalKeys ? compareInternalKeys : compareKeys;
    /** @type {SSTableEntry[]} */
    this._currentEntries = [];
    this._currentSize = 4 + BLOCK_TRAILER_SIZE;
    /** @type {Buffer[]} */
    this._dataBlocks = [];
    /** @type {SSTableEntry[]} */
    this._indexEntries = [];
    /** @type {Buffer[]} */
    this._userKeys = [];
    this._offset = 0;
    this._lastKey = null;
    this._minKey = null;
    this._maxKey = null;
    this._entryCount = 0;
    this._minSeq = 0;
    this._maxSeq = 0;
    this._rawSize = 0;
    this._tombstoneCount = 0;
    this._finished = false;
    this._finishPromise = null;
    this._metadata = null;
  }

  get path() { return this._path; }
  get filePath() { return this._path; }
  get entryCount() { return this._entryCount; }
  get finished() { return this._finished; }
  get estimatedSize() {
    return this._offset + this._currentSize
      + this._indexEntries.length * 40
      + Math.ceil(Math.max(1, this._entryCount) * 1.25)
      + 128 + FOOTER_SIZE;
  }

  /** @param {Uint8Array | string} key @param {Uint8Array | string} value */
  add(key, value) {
    if (this._finished) {
      throw new Error('Cannot add entries after SSTableBuilder.finish()');
    }
    const keyBytes = Buffer.from(toBytes(key, 'SSTable key'));
    const valueBytes = Buffer.from(toBytes(value, 'SSTable value'));
    if (this._lastKey !== null && this._comparator(this._lastKey, keyBytes) >= 0) {
      throw new RangeError('SSTable keys must be inserted in strictly increasing order');
    }
    let userKey = keyBytes;
    if (this._internalKeys) {
      const decoded = readInternalKeyTag(keyBytes);
      userKey = internalKeyUserKey(keyBytes);
      if (this._entryCount === 0) {
        this._minSeq = decoded.seq;
        this._maxSeq = decoded.seq;
      } else {
        this._minSeq = Math.min(this._minSeq, decoded.seq);
        this._maxSeq = Math.max(this._maxSeq, decoded.seq);
      }
      if (decoded.type === DELETE) {
        this._tombstoneCount += 1;
      }
    }

    this._currentEntries.push({ key: keyBytes, value: valueBytes });
    this._currentSize += keyBytes.length + valueBytes.length + 15;
    this._userKeys.push(userKey);
    this._lastKey = keyBytes;
    this._minKey ??= keyBytes;
    this._maxKey = keyBytes;
    this._entryCount += 1;
    this._rawSize += keyBytes.length + valueBytes.length;
    if (this._rawSize > Number.MAX_SAFE_INTEGER) {
      throw new RangeError('SSTable raw size exceeds the safe-integer range');
    }
    if (this._currentSize >= this._blockSize) {
      this._flushDataBlock();
    }
    return this;
  }

  _flushDataBlock() {
    if (this._currentEntries.length === 0) {
      return;
    }
    const payload = encodeBlock(this._currentEntries, this._restartInterval);
    const stored = encodeStoredBlock(payload, this._compression);
    const handle = { offset: this._offset, size: stored.length };
    this._indexEntries.push({
      key: Buffer.from(this._currentEntries.at(-1).key),
      value: encodeHandle(handle.offset, handle.size),
    });
    this._dataBlocks.push(stored);
    this._offset += stored.length;
    this._currentEntries = [];
    this._currentSize = 4 + BLOCK_TRAILER_SIZE;
  }

  /** @returns {Promise<SSTableMetadata>} */
  finish() {
    if (this._finishPromise !== null) {
      return this._finishPromise;
    }
    this._finished = true;
    this._finishPromise = this._finish();
    return this._finishPromise;
  }

  async _finish() {
    this._flushDataBlock();
    const filterPayload = Buffer.from(BloomFilter.build(
      this._userKeys,
      this._bloomFalsePositiveRate,
    ).serialize());
    const indexPayload = encodeBlock(this._indexEntries, this._restartInterval);
    const indexStored = encodeStoredBlock(indexPayload, this._compression);
    const indexHandle = { offset: this._offset, size: indexStored.length };
    const filterStored = encodeStoredBlock(filterPayload, this._compression);
    const filterHandle = { offset: indexHandle.offset + indexHandle.size, size: filterStored.length };
    const metaOffset = filterHandle.offset + filterHandle.size;

    /** @type {SSTableMetadata} */
    const metadata = {
      version: 1,
      minKey: this._minKey === null ? null : Buffer.from(this._minKey),
      maxKey: this._maxKey === null ? null : Buffer.from(this._maxKey),
      entryCount: this._entryCount,
      minSeq: this._minSeq,
      maxSeq: this._maxSeq,
      rawSize: this._rawSize,
      compressedSize: 0,
      tombstoneCount: this._tombstoneCount,
      createdAt: this._createdAt,
      level: this._level,
      internalKeys: this._internalKeys,
      blockCount: this._dataBlocks.length,
      restartInterval: this._restartInterval,
      blockSize: this._blockSize,
      compression: this._compression === COMPRESSION_DEFLATE ? 'deflate' : 'none',
    };
    let metaStored;
    let fileSize;
    for (let iteration = 0; iteration < 8; iteration += 1) {
      metaStored = encodeStoredBlock(encodeMetadata(metadata), COMPRESSION_NONE);
      const nextSize = metaOffset + metaStored.length + FOOTER_SIZE;
      if (metadata.compressedSize === nextSize) {
        fileSize = nextSize;
        break;
      }
      metadata.compressedSize = nextSize;
    }
    if (fileSize === undefined) {
      throw new Error('SSTable metadata size did not converge');
    }
    const metaHandle = { offset: metaOffset, size: metaStored.length };
    const footer = encodeFooter(indexHandle, filterHandle, metaHandle);
    const temporaryPath = join(
      dirname(this._path),
      `.${basename(this._path)}.${process.pid}.${randomUUID()}.tmp`,
    );
    let handle;
    try {
      handle = await fs.open(temporaryPath, 'wx');
      let position = 0;
      for (const chunk of [...this._dataBlocks, indexStored, filterStored, metaStored, footer]) {
        let written = 0;
        while (written < chunk.length) {
          const result = await handle.write(chunk, written, chunk.length - written, position + written);
          if (result.bytesWritten === 0) {
            throw new Error('SSTable write made no progress');
          }
          written += result.bytesWritten;
        }
        position += chunk.length;
      }
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporaryPath, this._path);
      await syncDirectory(dirname(this._path));
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }

    const minKey = metadata.minKey === null ? null : Buffer.from(metadata.minKey);
    const maxKey = metadata.maxKey === null ? null : Buffer.from(metadata.maxKey);
    this._metadata = Object.freeze({
      ...metadata,
      get minKey() { return minKey === null ? null : Buffer.from(minKey); },
      get maxKey() { return maxKey === null ? null : Buffer.from(maxKey); },
      fileSize,
      filePath: this._path,
    });
    return this._metadata;
  }
}

/**
 * @param {{ entries: SSTableEntry[], restartIndices: number[] }} block
 * @param {number} restartIndex
 */
function restartEntryIndex(block, restartIndex) {
  return block.restartIndices[restartIndex];
}

/**
 * Finds the last restart key no greater than key, then scans at most one restart
 * interval. This keeps lookup bounded by restartInterval after the binary search.
 *
 * @param {{ entries: SSTableEntry[], restartIndices: number[] }} block
 * @param {Uint8Array} key
 * @param {(left: Uint8Array, right: Uint8Array) => number} comparator
 * @param {boolean} seek Return the first entry >= key instead of requiring equality.
 */
function findInBlock(block, key, comparator, seek = false) {
  if (block.entries.length === 0) {
    return -1;
  }
  let low = 0;
  let high = block.restartIndices.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const entryIndex = restartEntryIndex(block, middle);
    if (comparator(block.entries[entryIndex].key, key) <= 0) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const restart = Math.max(0, low - 1);
  const start = restartEntryIndex(block, restart);
  const end = restart + 1 < block.restartIndices.length
    ? restartEntryIndex(block, restart + 1)
    : block.entries.length;
  for (let index = start; index < end; index += 1) {
    const comparison = comparator(block.entries[index].key, key);
    if (comparison === 0) {
      return index;
    }
    if (comparison > 0) {
      return seek ? index : -1;
    }
  }
  return seek ? end : -1;
}

class SSTableIterator {
  /** @param {SSTableReader} reader @param {Record<string, unknown>} options */
  constructor(reader, options) {
    this._reader = reader;
    this._startKey = options.startKey === undefined
      ? null : Buffer.from(toBytes(options.startKey, 'startKey'));
    this._endKey = options.endKey === undefined
      ? null : Buffer.from(toBytes(options.endKey, 'endKey'));
    this._inclusiveStart = options.inclusiveStart ?? true;
    this._inclusiveEnd = options.inclusiveEnd ?? false;
    if (typeof this._inclusiveStart !== 'boolean' || typeof this._inclusiveEnd !== 'boolean') {
      throw new TypeError('Iterator inclusivity options must be booleans');
    }
    this._blockIndex = 0;
    this._entryIndex = 0;
    this._block = null;
    this._initialized = false;
    this._done = false;
  }

  async _initialize() {
    this._initialized = true;
    if (this._startKey !== null) {
      this._blockIndex = this._reader._findBlockIndex(this._startKey);
    }
    if (this._blockIndex >= this._reader._index.length) {
      this._done = true;
      return;
    }
    if (this._startKey !== null) {
      this._block = await this._reader._readDataBlock(this._blockIndex);
      this._entryIndex = findInBlock(
        this._block,
        this._startKey,
        this._reader._comparator,
        true,
      );
      if (!this._inclusiveStart) {
        while (this._entryIndex < this._block.entries.length
          && this._reader._comparator(this._block.entries[this._entryIndex].key, this._startKey) === 0) {
          this._entryIndex += 1;
        }
      }
      if (this._entryIndex >= this._block.entries.length) {
        this._blockIndex += 1;
        this._entryIndex = 0;
        this._block = null;
      }
    }
  }

  async next() {
    this._reader._requireOpen();
    if (!this._initialized) {
      await this._initialize();
    }
    while (!this._done) {
      if (this._blockIndex >= this._reader._index.length) {
        this._done = true;
        break;
      }
      if (this._block === null) {
        this._block = await this._reader._readDataBlock(this._blockIndex);
        this._entryIndex = 0;
      }
      if (this._entryIndex >= this._block.entries.length) {
        this._blockIndex += 1;
        this._entryIndex = 0;
        this._block = null;
        continue;
      }
      const entry = this._block.entries[this._entryIndex];
      this._entryIndex += 1;
      if (this._endKey !== null) {
        const comparison = this._reader._comparator(entry.key, this._endKey);
        if (comparison > 0 || (comparison === 0 && !this._inclusiveEnd)) {
          this._done = true;
          break;
        }
      }
      return {
        done: false,
        value: [Buffer.from(entry.key), Buffer.from(entry.value)],
      };
    }
    return { done: true, value: undefined };
  }

  async return() {
    this._done = true;
    this._block = null;
    return { done: true, value: undefined };
  }

  [Symbol.asyncIterator]() { return this; }
}

export class SSTableReader {
  /**
   * @param {string} filePath
   * @param {{ blockCache?: BlockCache | null }} [options]
   * @returns {Promise<SSTableReader>}
   */
  static async open(filePath, options = {}) {
    assertPath(filePath);
    assertOptions(options, 'SSTableReader options');
    const { blockCache = null } = options;
    if (blockCache !== null && (typeof blockCache.get !== 'function'
      || typeof blockCache.set !== 'function')) {
      throw new TypeError('blockCache must provide get() and set() methods');
    }
    const file = await fs.open(filePath, 'r');
    try {
      const stat = await file.stat();
      if (stat.size < FOOTER_SIZE) {
        throw new SSTableFormatError('SSTable is shorter than its footer');
      }
      const footer = Buffer.allocUnsafe(FOOTER_SIZE);
      const result = await file.read(footer, 0, FOOTER_SIZE, stat.size - FOOTER_SIZE);
      if (result.bytesRead !== FOOTER_SIZE) {
        throw new SSTableFormatError('Truncated SSTable footer');
      }
      const handles = decodeFooter(footer, stat.size - FOOTER_SIZE);
      const metaPayload = await readStoredBlock(file, handles.meta, stat.size, 'meta');
      let metadata;
      try {
        metadata = decodeMetadata(JSON.parse(metaPayload.toString('utf8')));
      } catch (error) {
        if (error instanceof SSTableFormatError) {
          throw error;
        }
        throw new SSTableFormatError('Invalid SSTable metadata JSON', { cause: error });
      }
      if (metadata.compressedSize !== stat.size) {
        throw new SSTableFormatError('SSTable file size does not match its metadata');
      }
      const filterPayload = await readStoredBlock(file, handles.filter, stat.size, 'filter');
      const filter = BloomFilter.deserialize(filterPayload);
      const indexPayload = await readStoredBlock(file, handles.index, stat.size, 'index');
      const decodedIndex = decodeBlock(indexPayload);
      const comparator = metadata.internalKeys ? compareInternalKeys : compareKeys;
      const index = decodedIndex.entries.map((entry) => {
        const handle = decodeHandle(entry.value);
        validateHandle(handle, stat.size, 'data');
        return { key: entry.key, handle };
      });
      for (let position = 1; position < index.length; position += 1) {
        if (comparator(index[position - 1].key, index[position].key) >= 0) {
          throw new SSTableFormatError('SSTable index keys are not strictly increasing');
        }
      }
      if (index.length !== metadata.blockCount) {
        throw new SSTableFormatError('SSTable data block count does not match its metadata');
      }
      return new SSTableReader(filePath, file, stat, handles, metadata, filter, index, blockCache);
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  constructor(filePath, file, stat, handles, metadata, filter, index, blockCache) {
    this._path = filePath;
    this._file = file;
    this._fileSize = stat.size;
    this._handles = handles;
    this._metadata = metadata;
    this._filter = filter;
    this._index = index;
    this._blockCache = blockCache;
    this._comparator = metadata.internalKeys ? compareInternalKeys : compareKeys;
    this._cacheNamespace = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    this._cacheKeys = index.map(({ handle }) => (
      `${this._cacheNamespace}:${handle.offset}:${handle.size}`
    ));
    this._diskReads = 0;
    this._bloomSkips = 0;
    this._pointLookups = 0;
    this._closePromise = null;
  }

  get path() { return this._path; }
  get filePath() { return this._path; }
  get metadata() {
    return Object.freeze({
      ...this._metadata,
      minKey: this._metadata.minKey === null ? null : Buffer.from(this._metadata.minKey),
      maxKey: this._metadata.maxKey === null ? null : Buffer.from(this._metadata.maxKey),
    });
  }
  get minKey() { return this._metadata.minKey === null ? null : Buffer.from(this._metadata.minKey); }
  get maxKey() { return this._metadata.maxKey === null ? null : Buffer.from(this._metadata.maxKey); }
  get entryCount() { return this._metadata.entryCount; }
  get bloomFilter() { return this._filter; }
  get closed() { return this._file === null; }
  get dataBlockHandles() {
    return this._index.map(({ key, handle }) => ({ key: Buffer.from(key), ...handle }));
  }
  get stats() {
    return {
      diskReads: this._diskReads,
      blockReads: this._diskReads,
      bloomSkips: this._bloomSkips,
      pointLookups: this._pointLookups,
    };
  }

  _requireOpen() {
    if (this._file === null || this._closePromise !== null) {
      throw new Error('SSTableReader is closed');
    }
  }

  /** @param {Uint8Array} key */
  _findBlockIndex(key) {
    let low = 0;
    let high = this._index.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (this._comparator(this._index[middle].key, key) < 0) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low;
  }

  /** @param {number} index */
  async _readDataBlock(index) {
    this._requireOpen();
    const { handle } = this._index[index];
    const cacheKey = this._cacheKeys[index];
    const cached = this._blockCache?.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const payload = await readStoredBlock(this._file, handle, this._fileSize, 'data');
    this._diskReads += 1;
    const block = decodeBlock(payload);
    this._blockCache?.set(cacheKey, block, block.byteLength);
    return block;
  }

  /**
   * @param {Uint8Array} key
   * @param {boolean} seek
   * @returns {Promise<SSTableEntry | null>}
   */
  async _lookup(key, seek) {
    if (this._metadata.entryCount === 0
      || (!seek && this._comparator(key, this._metadata.minKey) < 0)
      || this._comparator(key, this._metadata.maxKey) > 0) {
      return null;
    }
    let blockIndex = this._findBlockIndex(key);
    while (blockIndex < this._index.length) {
      const block = await this._readDataBlock(blockIndex);
      const entryIndex = findInBlock(block, key, this._comparator, seek);
      if (entryIndex >= 0 && entryIndex < block.entries.length) {
        return block.entries[entryIndex];
      }
      if (!seek) {
        return null;
      }
      blockIndex += 1;
    }
    return null;
  }

  /**
   * Returns an entry exactly matching an encoded internal key. For an internal
   * table, a plain user key plus snapshotSeq finds the newest visible version.
   *
   * @param {Uint8Array | string} key
   * @param {{ snapshotSeq?: number } | number} [options]
   * @returns {Promise<SSTableReadEntry | null>}
   */
  async getEntry(key, options = {}) {
    this._requireOpen();
    if (typeof options === 'number') {
      options = { snapshotSeq: options };
    }
    assertOptions(options, 'get options');
    const { snapshotSeq } = options;
    if (snapshotSeq !== undefined) {
      assertSafeInteger(snapshotSeq, 'snapshotSeq');
    }
    this._pointLookups += 1;
    const keyBytes = Buffer.from(toBytes(key, 'lookup key'));
    let queryKey = keyBytes;
    let snapshotLookup = false;
    let internalQuery = null;
    if (this._metadata.internalKeys) {
      try {
        internalQuery = decodeInternalKey(keyBytes);
      } catch {
        internalQuery = null;
      }
      snapshotLookup = snapshotSeq !== undefined || internalQuery === null;
      if (snapshotLookup) {
        queryKey = encodeInternalKey(keyBytes, snapshotSeq ?? Number.MAX_SAFE_INTEGER, PUT);
      }
    }
    const userKey = this._metadata.internalKeys
      ? snapshotLookup ? keyBytes : internalQuery.userKey
      : keyBytes;
    if (!this._filter.mightContain(userKey)) {
      this._bloomSkips += 1;
      return null;
    }
    const entry = await this._lookup(queryKey, snapshotLookup);
    if (entry === null) {
      return null;
    }
    if (this._metadata.internalKeys) {
      const decoded = readInternalKeyTag(entry.key);
      if (snapshotLookup && (compareInternalUserKey(entry.key, keyBytes) !== 0
        || decoded.seq > (snapshotSeq ?? Number.MAX_SAFE_INTEGER))) {
        return null;
      }
      return {
        key: Buffer.from(entry.key),
        value: Buffer.from(entry.value),
        userKey: Buffer.from(internalKeyUserKey(entry.key)),
        seq: decoded.seq,
        type: decoded.type,
      };
    }
    return { key: Buffer.from(entry.key), value: Buffer.from(entry.value) };
  }

  /**
   * @param {Uint8Array | string} key
   * @param {{ snapshotSeq?: number } | number} [options]
   * @returns {Promise<Buffer | null>} A copy of the value, or null when absent/deleted.
   */
  async get(key, options = {}) {
    const entry = await this.getEntry(key, options);
    if (entry === null || entry.type === DELETE) {
      return null;
    }
    return entry.value;
  }

  /** @param {{ startKey?: Uint8Array | string, endKey?: Uint8Array | string,
   * inclusiveStart?: boolean, inclusiveEnd?: boolean }} [options] */
  newIterator(options = {}) {
    this._requireOpen();
    assertOptions(options, 'iterator options');
    return new SSTableIterator(this, options);
  }

  /**
   * Returns entries in [startKey, endKey) by default.
   *
   * @param {Uint8Array | string} [startKey]
   * @param {Uint8Array | string} [endKey]
   * @param {{ inclusiveStart?: boolean, inclusiveEnd?: boolean }} [options]
   */
  async *range(startKey, endKey, options = {}) {
    assertOptions(options, 'range options');
    const iterator = this.newIterator({ ...options, startKey, endKey });
    for await (const entry of iterator) {
      yield entry;
    }
  }

  [Symbol.asyncIterator]() {
    return this.newIterator();
  }

  /** Validates all metadata, index, filter, and data blocks plus the footer. */
  async verifyChecksum() {
    this._requireOpen();
    const footer = Buffer.allocUnsafe(FOOTER_SIZE);
    const footerResult = await this._file.read(
      footer, 0, FOOTER_SIZE, this._fileSize - FOOTER_SIZE,
    );
    if (footerResult.bytesRead !== FOOTER_SIZE) {
      throw new SSTableFormatError('Truncated SSTable footer');
    }
    const handles = decodeFooter(footer, this._fileSize - FOOTER_SIZE);
    const metaPayload = await readStoredBlock(this._file, handles.meta, this._fileSize, 'meta');
    decodeMetadata(JSON.parse(metaPayload.toString('utf8')));
    const filterPayload = await readStoredBlock(this._file, handles.filter, this._fileSize, 'filter');
    BloomFilter.deserialize(filterPayload);
    const indexPayload = await readStoredBlock(this._file, handles.index, this._fileSize, 'index');
    const index = decodeBlock(indexPayload).entries;
    for (const entry of index) {
      const handle = decodeHandle(entry.value);
      const payload = await readStoredBlock(this._file, handle, this._fileSize, 'data');
      decodeBlock(payload);
    }
    return true;
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    if (this._file === null) return;
    const file = this._file;
    const closing = (async () => {
      await file.close();
      this._file = null;
    })();
    this._closePromise = closing;
    try {
      await closing;
    } finally {
      if (this._file !== null && this._closePromise === closing) {
        this._closePromise = null;
      }
    }
  }
}

export default SSTableReader;
