import { Buffer } from 'node:buffer';
import {
  closeSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  promises as fs,
  readFileSync,
  statSync,
} from 'node:fs';

import { crc32c, crc32cByte, maskCrc } from './crc32.mjs';

export const BLOCK_SIZE = 32768;
export const HEADER_SIZE = 7;
export const FULL = 1;
export const FIRST = 2;
export const MIDDLE = 3;
export const LAST = 4;

const PUT = 1;
const DELETE = 2;
const BATCH = 3;
const MAX_UINT32 = 0xffffffff;
const DEFAULT_MAX_WAL_FILE_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_WAL_RECORD_BYTES = 64 * 1024 * 1024;
const PUT_TAG = Buffer.from([PUT]);
const DELETE_TAG = Buffer.from([DELETE]);
const BATCH_TAG = Buffer.from([BATCH]);
const EMPTY_TRAILER = Buffer.alloc(HEADER_SIZE - 1);

/**
 * @typedef {object} WALDiagnostics
 * @property {number | null} corruptedOffset First byte to discard, or null for a clean log.
 * @property {number} droppedFragments Physical fragments discarded during recovery.
 * @property {number} recoveredRecords Complete logical records recovered.
 * @property {string | null} reason Stable corruption reason, or null for a clean log.
 * @property {number} validOffset Byte offset at which replay stopped.
 * @property {number} fileSize Size of the input file.
 */

/**
 * @typedef {Buffer[] & {
 *   records: Buffer[],
 *   diagnostics: WALDiagnostics,
 *   corruption: WALDiagnostics | null,
 *   corruptedOffset: number | null,
 *   droppedFragments: number,
 *   recoveredRecords: number,
 *   reason: string | null,
 *   validOffset: number,
 *   fileSize: number
 * }} WALReadResult
 */

/**
 * @typedef {object} WALWriteResult
 * @property {number} offset Offset of the first physical fragment header.
 * @property {number} blockNumber Block containing the first fragment.
 * @property {number} bytesWritten Bytes added, including leading trailer padding.
 */

/**
 * @typedef {{ type: 'put', seq?: number, key: Uint8Array, value: Uint8Array }
 *   | { type: 'delete', seq?: number, key: Uint8Array }} BatchOperation
 */

/**
 * @param {unknown} value
 * @returns {asserts value is Uint8Array}
 */
function assertBytes(value) {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError('Expected a Buffer or Uint8Array');
  }
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {asserts value is number}
 */
function assertSequence(value, name = 'seq') {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/**
 * @param {unknown} options
 * @param {string} name
 * @returns {asserts value is object}
 */
function assertOptions(options, name) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/**
 * @param {unknown} path
 * @returns {asserts value is string}
 */
function assertPath(path) {
  if (typeof path !== 'string' || path.length === 0) {
    throw new TypeError('WAL path must be a non-empty string');
  }
}

/**
 * @param {number} type
 * @param {Uint8Array} payload
 * @returns {number}
 */
function fragmentChecksum(type, payload) {
  return maskCrc(crc32c(payload, crc32cByte(type)));
}

/**
 * @param {Buffer[]} records
 * @param {WALDiagnostics} diagnostics
 * @returns {WALReadResult}
 */
function makeReadResult(records, diagnostics) {
  Object.defineProperties(records, {
    records: { value: records },
    diagnostics: { value: diagnostics },
    corruption: { value: diagnostics.reason === null ? null : diagnostics },
    corruptedOffset: { get: () => diagnostics.corruptedOffset },
    droppedFragments: { get: () => diagnostics.droppedFragments },
    recoveredRecords: { get: () => diagnostics.recoveredRecords },
    reason: { get: () => diagnostics.reason },
    validOffset: { get: () => diagnostics.validOffset },
    fileSize: { get: () => diagnostics.fileSize },
  });
  return /** @type {WALReadResult} */ (records);
}

/**
 * @param {number} value
 * @returns {number}
 */
function varintLength(value) {
  assertSequence(value, 'varint value');
  let length = 1;
  let remaining = value;
  while (remaining >= 128) {
    remaining = Math.floor(remaining / 128);
    length += 1;
  }
  return length;
}

/**
 * @param {number} value
 * @param {Buffer} output
 * @param {number} offset
 * @returns {number}
 */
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

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ value: number, offset: number }}
 */
function decodeVarint(bytes, offset) {
  let value = 0;
  let multiplier = 1;
  const start = offset;
  while (offset < bytes.length && offset - start < 10) {
    const byte = bytes[offset];
    const position = offset - start;
    offset += 1;
    if (position === 9 && (byte & 0x7f) !== 0) {
      throw new RangeError('Varint exceeds the supported safe-integer range');
    }
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      if (!Number.isSafeInteger(value)) {
        throw new RangeError('Varint exceeds the supported safe-integer range');
      }
      return { value, offset };
    }
    multiplier *= 128;
  }
  if (offset >= bytes.length) {
    throw new RangeError('Truncated varint');
  }
  throw new RangeError('Varint is too long');
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {string} field
 * @returns {{ value: number, offset: number }}
 */
function decodeLength(bytes, offset, field) {
  const result = decodeVarint(bytes, offset);
  if (result.value > MAX_UINT32) {
    throw new RangeError(`${field} exceeds the unsigned 32-bit length limit`);
  }
  return result;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @param {string} field
 * @returns {Buffer}
 */
function readField(bytes, offset, length, field) {
  if (length > bytes.length - offset) {
    throw new RangeError(`Truncated ${field}`);
  }
  return Buffer.from(bytes.subarray(offset, offset + length));
}

/**
 * @param {Uint8Array} key
 * @param {Uint8Array} [value]
 * @returns {void}
 */
function assertOperationFields(key, value) {
  assertBytes(key);
  if (key.length > MAX_UINT32 || (value !== undefined && value.length > MAX_UINT32)) {
    throw new RangeError('Keys and values must fit an unsigned 32-bit length');
  }
}

/**
 * @param {Uint8Array} key
 * @param {Uint8Array} [value]
 * @param {Buffer} output
 * @param {number} offset
 * @returns {number}
 */
function writeFields(key, value, output, offset) {
  offset = writeVarint(key.length, output, offset);
  output.set(key, offset);
  offset += key.length;
  if (value !== undefined) {
    offset = writeVarint(value.length, output, offset);
    output.set(value, offset);
    offset += value.length;
  }
  return offset;
}

/**
 * @param {number} type
 * @param {Uint8Array} key
 * @param {Uint8Array} [value]
 * @param {Buffer} output
 * @param {number} offset
 * @returns {number}
 */
function writeOperationFields(type, key, value, output, offset) {
  output[offset] = type;
  return writeFields(key, value, output, offset + 1);
}

/**
 * @param {number} seq
 * @param {Uint8Array} key
 * @param {Uint8Array} value
 * @returns {Buffer}
 */
export function encodePut(seq, key, value) {
  assertSequence(seq);
  assertBytes(value);
  assertOperationFields(key, value);
  const output = Buffer.allocUnsafe(
    1 + varintLength(seq) + varintLength(key.length) + key.length
      + varintLength(value.length) + value.length,
  );
  output[0] = PUT;
  writeFields(key, value, output, writeVarint(seq, output, 1));
  return output;
}

/**
 * @param {number} seq
 * @param {Uint8Array} key
 * @returns {Buffer}
 */
export function encodeDelete(seq, key) {
  assertSequence(seq);
  assertOperationFields(key);
  const output = Buffer.allocUnsafe(
    1 + varintLength(seq) + varintLength(key.length) + key.length,
  );
  output[0] = DELETE;
  writeFields(key, undefined, output, writeVarint(seq, output, 1));
  return output;
}

/**
 * Encodes operations under a base sequence. The decoded operation at index i has
 * sequence seq + i; per-operation seq properties are deliberately not serialized.
 *
 * @param {number} seq
 * @param {BatchOperation[]} ops
 * @returns {Buffer}
 */
export function encodeBatch(seq, ops) {
  assertSequence(seq);
  if (!Array.isArray(ops)) {
    throw new TypeError('Batch operations must be an array');
  }
  if (ops.length > MAX_UINT32) {
    throw new RangeError('Batch operation count exceeds the unsigned 32-bit limit');
  }
  if (ops.length - 1 > Number.MAX_SAFE_INTEGER - seq) {
    throw new RangeError('final batch sequence must be a non-negative safe integer');
  }

  let total = 1 + varintLength(seq) + varintLength(ops.length);
  for (const op of ops) {
    if (op === null || typeof op !== 'object' || Array.isArray(op)) {
      throw new TypeError('Each batch operation must be an object');
    }
    if (op.type === 'put') {
      assertBytes(op.value);
      assertOperationFields(op.key, op.value);
      total += 1 + varintLength(op.key.length) + op.key.length
        + varintLength(op.value.length) + op.value.length;
    } else if (op.type === 'delete') {
      assertOperationFields(op.key);
      total += 1 + varintLength(op.key.length) + op.key.length;
    } else {
      throw new TypeError("Batch operation type must be 'put' or 'delete'");
    }
  }

  const output = Buffer.allocUnsafe(total);
  output[0] = BATCH;
  let offset = writeVarint(ops.length, output, writeVarint(seq, output, 1));
  for (const op of ops) {
    if (op.type === 'put') {
      offset = writeOperationFields(PUT, op.key, op.value, output, offset);
    } else {
      offset = writeOperationFields(DELETE, op.key, undefined, output, offset);
    }
  }
  return output;
}

/**
 * @param {Uint8Array} buf
 * @returns {{ type: 'put', seq: number, key: Buffer, value: Buffer }
 *   | { type: 'delete', seq: number, key: Buffer }
 *   | { type: 'batch', seq: number, ops: Array<
 *       { type: 'put', seq: number, key: Buffer, value: Buffer }
 *       | { type: 'delete', seq: number, key: Buffer }
 *     > }}
 */
export function decodeRecord(buf) {
  assertBytes(buf);
  if (buf.length === 0) {
    throw new RangeError('Cannot decode an empty WAL record');
  }
  const type = buf[0];
  if (type !== PUT && type !== DELETE && type !== BATCH) {
    throw new RangeError(`Unknown WAL record type ${type}`);
  }
  let cursor = decodeVarint(buf, 1);
  const seq = cursor.value;

  if (type === PUT || type === DELETE) {
    const keyLength = decodeLength(buf, cursor.offset, 'key length');
    cursor = keyLength;
    const key = readField(buf, cursor.offset, keyLength.value, 'key');
    cursor = { value: 0, offset: cursor.offset + keyLength.value };
    if (type === DELETE) {
      if (cursor.offset !== buf.length) {
        throw new RangeError('Trailing bytes after delete record');
      }
      return { type: 'delete', seq, key };
    }
    const valueLength = decodeLength(buf, cursor.offset, 'value length');
    const value = readField(buf, valueLength.offset, valueLength.value, 'value');
    if (valueLength.offset + valueLength.value !== buf.length) {
      throw new RangeError('Trailing bytes after put record');
    }
    return { type: 'put', seq, key, value };
  }

  const count = decodeLength(buf, cursor.offset, 'batch operation count');
  if (count.value - 1 > Number.MAX_SAFE_INTEGER - seq) {
    throw new RangeError('final batch sequence must be a non-negative safe integer');
  }
  cursor = count;
  const ops = [];
  for (let index = 0; index < count.value; index += 1) {
    if (cursor.offset >= buf.length) {
      throw new RangeError('Truncated batch operation type');
    }
    const opType = buf[cursor.offset];
    cursor.offset += 1;
    if (opType !== PUT && opType !== DELETE) {
      throw new RangeError(`Unknown batch operation type ${opType}`);
    }
    const keyLength = decodeLength(buf, cursor.offset, 'key length');
    const key = readField(buf, keyLength.offset, keyLength.value, 'key');
    cursor = { value: 0, offset: keyLength.offset + keyLength.value };
    const opSeq = seq + index;
    if (opType === DELETE) {
      ops.push({ type: 'delete', seq: opSeq, key });
      continue;
    }
    const valueLength = decodeLength(buf, cursor.offset, 'value length');
    const value = readField(buf, valueLength.offset, valueLength.value, 'value');
    cursor = { value: 0, offset: valueLength.offset + valueLength.value };
    ops.push({ type: 'put', seq: opSeq, key, value });
  }
  if (cursor.offset !== buf.length) {
    throw new RangeError('Trailing bytes after batch record');
  }
  return { type: 'batch', seq, ops };
}

export class WALCorruptionError extends Error {
  /**
   * @param {string} reason
   * @param {WALDiagnostics} details
   */
  constructor(reason, details) {
    super(`WAL corruption at offset ${details.corruptedOffset}: ${reason}`);
    this.name = 'WALCorruptionError';
    this.offset = details.corruptedOffset;
    this.corruptedOffset = details.corruptedOffset;
    this.reason = reason;
    this.details = details;
    this.diagnostics = details;
    this.droppedFragments = details.droppedFragments;
    this.recoveredRecords = details.recoveredRecords;
  }
}

export class WALWriter {
  /**
   * @param {string} path
   * @param {{ syncOnWrite?: boolean, maxFileSize?: number }} [options]
   */
  constructor(path, options = {}) {
    assertPath(path);
    assertOptions(options, 'WALWriter options');
    const { syncOnWrite = false, maxFileSize = Number.POSITIVE_INFINITY } = options;
    if (typeof syncOnWrite !== 'boolean') {
      throw new TypeError('syncOnWrite must be a boolean');
    }
    if (typeof maxFileSize !== 'number'
      || (maxFileSize !== Number.POSITIVE_INFINITY
        && (!Number.isSafeInteger(maxFileSize) || maxFileSize < 0))) {
      throw new RangeError('maxFileSize must be a non-negative safe integer or Infinity');
    }

    this._path = path;
    this._syncOnWrite = syncOnWrite;
    this._maxFileSize = maxFileSize;
    this._handle = null;
    this._size = 0;
    this._failed = false;
    this._queue = Promise.resolve();
    this._frame = null;
  }

  get path() {
    return this._path;
  }

  get size() {
    return this._size;
  }

  get maxFileSize() {
    return this._maxFileSize;
  }

  get shouldRotate() {
    return this._maxFileSize > 0 && this._size >= this._maxFileSize;
  }

  get isFull() {
    return this.shouldRotate;
  }

  get closed() {
    return this._handle === null;
  }

  /**
   * @template T
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  _enqueue(operation) {
    const result = this._queue.then(operation, operation);
    this._queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async open() {
    return this._enqueue(async () => {
      if (this._handle !== null) {
        return this;
      }
      const handle = await fs.open(this._path, 'a+');
      try {
        const stat = await handle.stat();
        this._size = stat.size;
        this._handle = handle;
        this._failed = false;
        return this;
      } catch (error) {
        await handle.close();
        throw error;
      }
    });
  }

  _requireOpen() {
    if (this._handle === null) {
      throw new Error('WALWriter is not open');
    }
    if (this._failed) {
      throw new Error('WALWriter cannot continue after a partial I/O failure');
    }
  }

  /**
   * @param {Uint8Array} bytes
   * @returns {Promise<void>}
   */
  async _writeAll(bytes) {
    let written = 0;
    while (written < bytes.length) {
      const result = await this._handle.write(bytes, written, bytes.length - written, this._size);
      if (result.bytesWritten === 0) {
        throw new Error('WAL write made no progress');
      }
      written += result.bytesWritten;
      this._size += result.bytesWritten;
    }
  }

  /**
   * @param {Buffer} payload
   * @param {boolean} sync
   * @returns {Promise<WALWriteResult>}
   */
  async _append(payload, sync) {
    this._requireOpen();
    const initialSize = this._size;
    try {
      const blockOffset = this._size % BLOCK_SIZE;
      const remaining = BLOCK_SIZE - blockOffset;
      if (blockOffset !== 0 && remaining < HEADER_SIZE) {
        await this._writeAll(EMPTY_TRAILER.subarray(0, remaining));
      }

      const offset = this._size;
      const blockNumber = Math.floor(offset / BLOCK_SIZE);
      let payloadOffset = 0;
      let beginsRecord = true;
      do {
        const currentBlockOffset = this._size % BLOCK_SIZE;
        const available = BLOCK_SIZE - currentBlockOffset - HEADER_SIZE;
        const fragmentLength = Math.min(payload.length - payloadOffset, available);
        const nextOffset = payloadOffset + fragmentLength;
        const endsRecord = nextOffset === payload.length;
        const type = beginsRecord && endsRecord
          ? FULL
          : beginsRecord
            ? FIRST
            : endsRecord
              ? LAST
              : MIDDLE;
        const fragment = payload.subarray(payloadOffset, nextOffset);
        this._frame ??= Buffer.allocUnsafe(BLOCK_SIZE);
        const frame = this._frame.subarray(0, HEADER_SIZE + fragmentLength);
        frame.writeUInt32LE(fragmentChecksum(type, fragment), 0);
        frame.writeUInt16LE(fragmentLength, 4);
        frame[6] = type;
        frame.set(fragment, HEADER_SIZE);
        await this._writeAll(frame);
        payloadOffset = nextOffset;
        beginsRecord = false;
      } while (payloadOffset < payload.length);

      if (sync) {
        await this._handle.sync();
      }
      return { offset, blockNumber, bytesWritten: this._size - initialSize };
    } catch (error) {
      this._failed = true;
      throw error;
    }
  }

  /**
   * @param {Uint8Array} payload
   * @returns {Promise<WALWriteResult>}
   */
  async append(payload) {
    assertBytes(payload);
    const copy = Buffer.from(payload);
    return this._enqueue(() => this._append(copy, this._syncOnWrite));
  }

  /**
   * Appends a group without interleaving other writes. With syncOnWrite enabled,
   * one fsync persists the whole group.
   *
   * @param {Iterable<Uint8Array>} payloads
   * @returns {Promise<WALWriteResult[]>}
   */
  async appendBatch(payloads) {
    if (payloads === null || payloads === undefined
      || typeof payloads[Symbol.iterator] !== 'function') {
      throw new TypeError('payloads must be an iterable of byte arrays');
    }
    const copies = [];
    for (const payload of payloads) {
      assertBytes(payload);
      copies.push(Buffer.from(payload));
    }
    return this._enqueue(async () => {
      this._requireOpen();
      const results = [];
      try {
        for (const payload of copies) {
          results.push(await this._append(payload, false));
        }
        if (this._syncOnWrite && copies.length > 0) {
          await this._handle.sync();
        }
        return results;
      } catch (error) {
        this._failed = true;
        throw error;
      }
    });
  }

  async sync() {
    return this._enqueue(async () => {
      this._requireOpen();
      await this._handle.sync();
    });
  }

  /**
   * Closes the current segment and opens newPath in append/create mode.
   *
   * @param {string} newPath
   */
  async rotate(newPath) {
    assertPath(newPath);
    return this._enqueue(async () => {
      this._requireOpen();
      const oldHandle = this._handle;
      await oldHandle.close();
      this._handle = null;
      this._path = newPath;
      this._size = 0;
      this._failed = false;
      const handle = await fs.open(newPath, 'a+');
      try {
        const stat = await handle.stat();
        this._size = stat.size;
        this._handle = handle;
        return this;
      } catch (error) {
        await handle.close();
        throw error;
      }
    });
  }

  async close() {
    return this._enqueue(async () => {
      if (this._handle === null) {
        return;
      }
      const handle = this._handle;
      await handle.close();
      this._handle = null;
    });
  }
}

export class WALReader {
  /**
   * @param {string} path
   * @param {{ strict?: boolean, maxFileSize?: number, maxRecordSize?: number }} [options]
   */
  constructor(path, options = {}) {
    assertPath(path);
    assertOptions(options, 'WALReader options');
    const {
      strict = false,
      maxFileSize = DEFAULT_MAX_WAL_FILE_BYTES,
      maxRecordSize = DEFAULT_MAX_WAL_RECORD_BYTES,
    } = options;
    if (typeof strict !== 'boolean') {
      throw new TypeError('strict must be a boolean');
    }
    for (const [name, value] of [['maxFileSize', maxFileSize], ['maxRecordSize', maxRecordSize]]) {
      if (value !== Number.POSITIVE_INFINITY && (!Number.isSafeInteger(value) || value < 0)) {
        throw new RangeError(`${name} must be a non-negative safe integer or Infinity`);
      }
    }
    this.path = path;
    this.strict = strict;
    this.maxFileSize = maxFileSize;
    this.maxRecordSize = maxRecordSize;
    /** @type {WALDiagnostics | null} */
    this.lastDiagnostics = null;
  }

  /**
   * @param {{ strict?: boolean }} [options]
   */
  _strictOption(options) {
    assertOptions(options, 'readAll options');
    const strict = options.strict ?? this.strict;
    if (typeof strict !== 'boolean') {
      throw new TypeError('strict must be a boolean');
    }
    return strict;
  }

  /**
   * Replays complete records and stops at the first damaged logical record. The
   * returned Buffer array also exposes records, diagnostics, and the diagnostic
   * fields directly for convenient destructuring or array-style use.
   *
   * @param {{ strict?: boolean }} [options]
   * @returns {Promise<WALReadResult>}
   */
  async readAll(options = {}) {
    const strict = this._strictOption(options);
    let data;
    try {
      const stat = await fs.stat(this.path);
      if (stat.size > this.maxFileSize) {
        throw new RangeError(`WAL file exceeds ${this.maxFileSize} bytes`);
      }
      data = await fs.readFile(this.path);
      if (data.length > this.maxFileSize) {
        throw new RangeError(`WAL file exceeds ${this.maxFileSize} bytes`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      data = Buffer.alloc(0);
    }
    return this._parse(data, strict);
  }

  /**
   * @param {{ strict?: boolean }} [options]
   * @returns {WALReadResult}
   */
  readAllSync(options = {}) {
    const strict = this._strictOption(options);
    let data;
    try {
      if (statSync(this.path).size > this.maxFileSize) {
        throw new RangeError(`WAL file exceeds ${this.maxFileSize} bytes`);
      }
      data = readFileSync(this.path);
      if (data.length > this.maxFileSize) {
        throw new RangeError(`WAL file exceeds ${this.maxFileSize} bytes`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      data = Buffer.alloc(0);
    }
    return this._parse(data, strict);
  }

  /**
   * @param {Buffer} data
   * @param {boolean} strict
   * @returns {WALReadResult}
   */
  _parse(data, strict) {
    const records = [];
    /** @type {Buffer[]} */
    let fragments = [];
    let recordOffset = null;
    let recordBytes = 0;
    let offset = 0;

    /**
     * @param {number} corruptedOffset
     * @param {number} droppedFragments
     * @param {string} reason
     */
    const corruption = (corruptedOffset, droppedFragments, reason) => {
      /** @type {WALDiagnostics} */
      const diagnostics = {
        corruptedOffset,
        droppedFragments,
        recoveredRecords: records.length,
        reason,
        validOffset: corruptedOffset,
        fileSize: data.length,
      };
      this.lastDiagnostics = diagnostics;
      if (strict) {
        throw new WALCorruptionError(reason, diagnostics);
      }
      return makeReadResult(records, diagnostics);
    };

    while (offset < data.length) {
      const blockEnd = (Math.floor(offset / BLOCK_SIZE) + 1) * BLOCK_SIZE;
      const blockRemaining = blockEnd - offset;
      const available = Math.min(blockRemaining, data.length - offset);
      if (available < HEADER_SIZE) {
        let zero = true;
        const trailerEnd = offset + available;
        for (let index = offset; index < trailerEnd; index += 1) {
          zero &&= data[index] === 0;
        }
        if (zero && blockRemaining < HEADER_SIZE) {
          offset = blockEnd;
          if (offset >= data.length) {
            break;
          }
          continue;
        }
        return corruption(recordOffset ?? offset, fragments.length + 1, 'partial-header');
      }

      const fragmentOffset = offset;
      const length = data.readUInt16LE(offset + 4);
      const type = data[offset + 6];
      const maximumLength = blockRemaining - HEADER_SIZE;
      if (length > maximumLength) {
        return corruption(recordOffset ?? offset, fragments.length + 1, 'invalid-fragment-length');
      }
      if (length > data.length - offset - HEADER_SIZE) {
        return corruption(recordOffset ?? offset, fragments.length + 1, 'truncated-payload');
      }
      const payloadStart = offset + HEADER_SIZE;
      const payload = data.subarray(payloadStart, payloadStart + length);
      const expectedChecksum = data.readUInt32LE(offset);
      const actualChecksum = fragmentChecksum(type, payload);
      if (expectedChecksum !== actualChecksum) {
        return corruption(recordOffset ?? offset, fragments.length + 1, 'checksum-mismatch');
      }
      if (type !== FULL && type !== FIRST && type !== MIDDLE && type !== LAST) {
        return corruption(recordOffset ?? offset, fragments.length + 1, 'invalid-record-type');
      }
      offset = payloadStart + length;

      if (type === FULL) {
        if (recordOffset !== null) {
          return corruption(recordOffset, fragments.length + 1, 'invalid-fragment-sequence');
        }
        if (payload.length > this.maxRecordSize) {
          return corruption(fragmentOffset, 1, 'record-size-exceeded');
        }
        records.push(payload);
      } else if (type === FIRST) {
        if (recordOffset !== null) {
          return corruption(recordOffset, fragments.length + 1, 'invalid-fragment-sequence');
        }
        if (payload.length > this.maxRecordSize) {
          return corruption(fragmentOffset, 1, 'record-size-exceeded');
        }
        recordOffset = fragmentOffset;
        recordBytes = payload.length;
        fragments = [payload];
      } else {
        if (recordOffset === null) {
          return corruption(fragmentOffset, 1, 'invalid-fragment-sequence');
        }
        recordBytes += payload.length;
        if (recordBytes > this.maxRecordSize) {
          return corruption(recordOffset, fragments.length + 1, 'record-size-exceeded');
        }
        fragments.push(payload);
        if (type === LAST) {
          records.push(Buffer.concat(fragments));
          fragments = [];
          recordOffset = null;
          recordBytes = 0;
        }
      }
    }

    if (recordOffset !== null) {
      return corruption(recordOffset, fragments.length, 'incomplete-record');
    }
    /** @type {WALDiagnostics} */
    const diagnostics = {
      corruptedOffset: null,
      droppedFragments: 0,
      recoveredRecords: records.length,
      reason: null,
      validOffset: data.length,
      fileSize: data.length,
    };
    this.lastDiagnostics = diagnostics;
    return makeReadResult(records, diagnostics);
  }

  /**
   * Removes the damaged suffix and fsyncs the truncated file.
   *
   * @returns {Promise<WALDiagnostics & { truncated: boolean, size: number }>}
   */
  async truncateToValid() {
    const result = await this.readAll({ strict: false });
    const diagnostics = result.diagnostics;
    if (diagnostics.reason === null) {
      return { ...diagnostics, truncated: false, size: diagnostics.fileSize };
    }
    const handle = await fs.open(this.path, 'r+');
    try {
      await handle.truncate(diagnostics.validOffset);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return {
      ...diagnostics,
      truncated: true,
      size: diagnostics.validOffset,
    };
  }

  /**
   * @returns {WALDiagnostics & { truncated: boolean, size: number }}
   */
  truncateToValidSync() {
    const result = this.readAllSync({ strict: false });
    const diagnostics = result.diagnostics;
    if (diagnostics.reason === null) {
      return { ...diagnostics, truncated: false, size: diagnostics.fileSize };
    }
    const descriptor = openSync(this.path, 'r+');
    try {
      ftruncateSync(descriptor, diagnostics.validOffset);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    return { ...diagnostics, truncated: true, size: diagnostics.validOffset };
  }

  async *[Symbol.asyncIterator]() {
    const result = await this.readAll();
    yield* result;
  }

  *[Symbol.iterator]() {
    yield* this.readAllSync();
  }
}
