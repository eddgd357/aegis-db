// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';

const EMPTY_BUFFER = Buffer.alloc(0);
const INCOMPLETE = Symbol('incomplete');
const SKIP = Symbol('skip');
const DEFAULT_MAX_BULK_LENGTH = 64 * 1024 * 1024;
const DEFAULT_MAX_ARRAY_LENGTH = 1_000_000;
const DEFAULT_MAX_LINE_LENGTH = 64 * 1024;
const DEFAULT_MAX_DEPTH = 128;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const KIND_SIMPLE = 1;
const KIND_ERROR = 2;
const KIND_BULK = 3;
const KIND_ARRAY = 4;
const KIND_INTEGER = 5;
const KIND_DOUBLE = 6;
const KIND_NULL = 7;
const KIND_BOOLEAN = 8;
const KIND_SET = 9;
const KIND_MAP = 10;
const KIND_PUSH = 11;

/** @type {Uint8Array} */
const MARKER_KIND = new Uint8Array(256);
MARKER_KIND[43] = KIND_SIMPLE;
MARKER_KIND[45] = KIND_ERROR;
MARKER_KIND[36] = KIND_BULK;
MARKER_KIND[42] = KIND_ARRAY;
MARKER_KIND[58] = KIND_INTEGER;
MARKER_KIND[44] = KIND_DOUBLE;
MARKER_KIND[95] = KIND_NULL;
MARKER_KIND[35] = KIND_BOOLEAN;
MARKER_KIND[126] = KIND_SET;
MARKER_KIND[37] = KIND_MAP;
MARKER_KIND[62] = KIND_PUSH;

/**
 * Parses an optionally negative decimal integer without regex or BigInt when
 * the magnitude fits in 15 digits. Returns null for invalid syntax.
 *
 * @param {string} line
 * @returns {number | bigint | null}
 */
function parseIntegerText(line) {
  const length = line.length;
  if (length === 0) return null;
  let index = 0;
  let negative = false;
  if (line.charCodeAt(0) === 45) {
    negative = true;
    index = 1;
    if (length === 1) return null;
  }
  if (length - index <= 15) {
    let value = 0;
    for (; index < length; index += 1) {
      const code = line.charCodeAt(index);
      if (code < 48 || code > 57) return null;
      value = value * 10 + (code - 48);
    }
    return negative && value !== 0 ? -value : value;
  }
  if (!/^-?\d+$/.test(line)) return null;
  const big = BigInt(line);
  if (big >= MIN_SAFE_BIGINT && big <= MAX_SAFE_BIGINT) return Number(big);
  return big;
}

export class RESPProtocolError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'RESPProtocolError';
    this.code = 'ERR_RESP_PROTOCOL';
  }
}

export class RESPError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'RESPError';
  }
}

export class RESPSimpleString {
  /** @param {string} value */
  constructor(value) {
    this.value = String(value);
  }
}

/** @param {string} value */
export function simpleString(value) {
  return new RESPSimpleString(value);
}

/** @param {unknown} value @param {string} name */
function sizeOption(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

/**
 * Incremental RESP2/RESP3 decoder. Bulk strings are returned as Buffers,
 * simple strings as strings, errors as RESPError values, maps as Maps, and
 * sets as Sets. Inline commands are returned as arrays of Buffers.
 */
export class RESPParser {
  /**
   * @param {object} [options]
   * @param {number} [options.maxBulkLength]
   * @param {number} [options.maxArrayLength]
   * @param {number} [options.maxLineLength]
   * @param {number} [options.maxBufferLength]
   * @param {number} [options.maxDepth]
   */
  constructor(options = {}) {
    this.maxBulkLength = sizeOption(
      options.maxBulkLength ?? DEFAULT_MAX_BULK_LENGTH,
      'maxBulkLength',
    );
    this.maxArrayLength = sizeOption(
      options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH,
      'maxArrayLength',
    );
    this.maxLineLength = sizeOption(
      options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH,
      'maxLineLength',
    );
    this.maxBufferLength = sizeOption(
      options.maxBufferLength ?? Math.max(this.maxBulkLength + 65536, this.maxLineLength + 1024),
      'maxBufferLength',
    );
    this.maxDepth = sizeOption(options.maxDepth ?? DEFAULT_MAX_DEPTH, 'maxDepth');
    if (this.maxBufferLength < this.maxLineLength) {
      throw new RangeError('maxBufferLength must be at least maxLineLength');
    }
    this._buffer = EMPTY_BUFFER;
    this._offset = 0;
    this._end = 0;
    this._lineStart = -1;
    this._lineOffset = 0;
  }

  get bufferedBytes() {
    return this._end - this._offset;
  }

  reset() {
    this._buffer = EMPTY_BUFFER;
    this._offset = 0;
    this._end = 0;
    this._lineStart = -1;
    this._lineOffset = 0;
  }

  /** @param {string | Uint8Array} chunk @returns {unknown[]} */
  push(chunk) {
    if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) {
      throw new TypeError('RESP chunk must be a string, Buffer, or Uint8Array');
    }
    const incoming = typeof chunk === 'string'
      ? Buffer.from(chunk)
      : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (incoming.length > this.maxBufferLength - this.bufferedBytes) {
      this.reset();
      throw new RESPProtocolError('Input buffer limit exceeded');
    }

    if (this._offset === this._end) {
      this._offset = 0;
      this._end = 0;
      this._lineStart = -1;
      if (incoming.length > this._buffer.length) {
        const doubled = this._buffer.length === 0 ? 64 : this._buffer.length * 2;
        this._buffer = Buffer.allocUnsafe(Math.max(incoming.length, Math.min(this.maxBufferLength, doubled)));
      }
      incoming.copy(this._buffer, 0);
      this._end = incoming.length;
    } else if (incoming.length > 0) {
      const unread = this._end - this._offset;
      const required = unread + incoming.length;
      if (incoming.length > this._buffer.length - this._end) {
        if (required > this._buffer.length) {
          const doubled = this._buffer.length === 0 ? 64 : this._buffer.length * 2;
          const expanded = Buffer.allocUnsafe(Math.max(required, Math.min(this.maxBufferLength, doubled)));
          this._buffer.copy(expanded, 0, this._offset, this._end);
          this._buffer = expanded;
        } else {
          this._buffer.copyWithin(0, this._offset, this._end);
        }
        this._offset = 0;
        this._end = unread;
        this._lineStart = -1;
      }
      incoming.copy(this._buffer, this._end);
      this._end += incoming.length;
    }

    const values = [];
    try {
      while (this._offset < this._end) {
        const value = this._parseValue(0);
        if (value === INCOMPLETE) break;
        if (value !== SKIP) values.push(value);
      }
    } catch (error) {
      this.reset();
      throw error;
    }
    if (this._offset === this._end) {
      this._offset = 0;
      this._end = 0;
      this._lineStart = -1;
    } else if (this._offset > 65536) {
      this._buffer.copyWithin(0, this._offset, this._end);
      this._end -= this._offset;
      this._offset = 0;
      this._lineStart = -1;
    }
    return values;
  }

  feed(chunk) {
    return this.push(chunk);
  }

  write(chunk) {
    return this.push(chunk);
  }

  _fail(message) {
    throw new RESPProtocolError(message);
  }

  _readLine(start) {
    let end = -1;
    const buffer = this._buffer;
    const limit = this._end - 1;
    const scanStart = this._lineStart === start ? this._lineOffset : start;
    for (let index = scanStart; index < limit; index += 1) {
      if (buffer[index] === 13 && buffer[index + 1] === 10) {
        end = index;
        break;
      }
    }
    if (end === -1) {
      this._lineStart = start;
      this._lineOffset = Math.max(start, limit);
      if (this._end - start > this.maxLineLength) {
        this._fail('Line length limit exceeded');
      }
      return null;
    }
    this._lineStart = -1;
    if (end - start > this.maxLineLength) {
      this._fail('Line length limit exceeded');
    }
    this._offset = end + 2;
    return buffer.toString('utf8', start, end);
  }

  _length(line, kind) {
    const length = parseIntegerText(line);
    if (typeof length !== 'number' || !Number.isSafeInteger(length)) {
      this._fail(`Invalid ${kind} length`);
    }
    return length;
  }

  _parseValue(depth) {
    if (depth > this.maxDepth) {
      this._fail('Nesting depth limit exceeded');
    }
    const start = this._offset;
    if (start >= this._end) {
      return INCOMPLETE;
    }
    const marker = this._buffer[start];
    const kind = MARKER_KIND[marker];
    if (kind === 0) {
      if (depth > 0) {
        this._fail('Expected RESP type marker');
      }
      if (marker === 13 && start + 1 < this._end && this._buffer[start + 1] === 10) {
        this._offset = start + 2;
        return SKIP;
      }
      const line = this._readLine(start + 1);
      if (line === null) {
        this._offset = start;
        return INCOMPLETE;
      }
      const text = `${String.fromCharCode(marker)}${line}`.trim();
      if (text.length === 0) {
        return SKIP;
      }
      return text.split(/[\t ]+/u).map((part) => Buffer.from(part));
    }

    this._offset = start + 1;
    const line = this._readLine(start + 1);
    if (line === null) {
      this._offset = start;
      return INCOMPLETE;
    }

    switch (kind) {
      case KIND_SIMPLE:
        return line;
      case KIND_ERROR:
        return new RESPError(line);
      case KIND_INTEGER: {
        const value = parseIntegerText(line);
        if (value === null) this._fail('Invalid integer');
        return value;
      }
      case KIND_DOUBLE: {
        const lower = line.toLowerCase();
        if (lower === 'inf' || lower === '+inf') return Number.POSITIVE_INFINITY;
        if (lower === '-inf') return Number.NEGATIVE_INFINITY;
        if (lower === 'nan') return Number.NaN;
        if (line.trim() !== line || line.length === 0 || !Number.isFinite(Number(line))) {
          this._fail('Invalid double');
        }
        return Number(line);
      }
      case KIND_NULL:
        if (line.length !== 0) this._fail('Invalid null');
        return null;
      case KIND_BOOLEAN:
        if (line === 't') return true;
        if (line === 'f') return false;
        this._fail('Invalid boolean');
        break;
      case KIND_BULK: {
        const length = this._length(line, 'bulk');
        if (length === -1) return null;
        if (length < -1) this._fail('Invalid bulk length');
        if (length > this.maxBulkLength) this._fail('Bulk length limit exceeded');
        const bodyStart = this._offset;
        const bodyEnd = bodyStart + length;
        if (bodyEnd + 2 > this._end) {
          this._offset = start;
          return INCOMPLETE;
        }
        if (this._buffer[bodyEnd] !== 13 || this._buffer[bodyEnd + 1] !== 10) {
          this._fail('Bulk string is not terminated by CRLF');
        }
        this._offset = bodyEnd + 2;
        return Buffer.from(this._buffer.subarray(bodyStart, bodyEnd));
      }
      case KIND_ARRAY:
      case KIND_SET:
      case KIND_PUSH: {
        const length = this._length(line, 'array');
        if (length === -1 && kind === KIND_ARRAY) return null;
        if (length < 0) this._fail('Invalid array length');
        if (length > this.maxArrayLength) this._fail('Array length limit exceeded');
        const values = [];
        for (let index = 0; index < length; index += 1) {
          const value = this._parseValue(depth + 1);
          if (value === INCOMPLETE || value === SKIP) {
            this._offset = start;
            return INCOMPLETE;
          }
          values.push(value);
        }
        return kind === KIND_SET ? new Set(values) : values;
      }
      case KIND_MAP: {
        const length = this._length(line, 'map');
        if (length < 0 || length > this.maxArrayLength) {
          this._fail(length < 0 ? 'Invalid map length' : 'Map length limit exceeded');
        }
        const values = new Map();
        for (let index = 0; index < length; index += 1) {
          const key = this._parseValue(depth + 1);
          if (key === INCOMPLETE || key === SKIP) {
            this._offset = start;
            return INCOMPLETE;
          }
          const value = this._parseValue(depth + 1);
          if (value === INCOMPLETE || value === SKIP) {
            this._offset = start;
            return INCOMPLETE;
          }
          values.set(key, value);
        }
        return values;
      }
      default:
        this._fail('Unknown RESP type marker');
    }
  }
}

/** @param {number | object | undefined} options */
function protocolVersion(options) {
  if (options === undefined) return 2;
  if (typeof options === 'number') options = { protocol: options };
  if (options === null || typeof options !== 'object') {
    throw new TypeError('Encoding options must be an object or protocol number');
  }
  const protocol = options.protocol ?? options.version ?? 2;
  if (protocol !== 2 && protocol !== 3) {
    throw new RangeError('RESP protocol must be 2 or 3');
  }
  return protocol;
}

/** @param {string} value */
function cleanError(value) {
  return value.replace(/[\r\n]+/gu, ' ');
}

/** @param {unknown} value @param {number} protocol @returns {Buffer} */
function encodeValue(value, protocol) {
  if (value instanceof RESPSimpleString) {
    if (/[\r\n]/u.test(value.value)) {
      throw new TypeError('Simple strings cannot contain CR or LF');
    }
    return Buffer.from(`+${value.value}\r\n`);
  }
  if (value instanceof Error) {
    return Buffer.from(`-${cleanError(value.message)}\r\n`);
  }
  if (value === null || value === undefined) {
    return Buffer.from(protocol === 3 ? '_\r\n' : '$-1\r\n');
  }
  if (typeof value === 'boolean') {
    return Buffer.from(protocol === 3 ? `#${value ? 't' : 'f'}\r\n` : `:${value ? 1 : 0}\r\n`);
  }
  if (typeof value === 'bigint') {
    return Buffer.from(`:${value}\r\n`);
  }
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) {
      return Buffer.from(`:${value}\r\n`);
    }
    if (protocol === 2) {
      const text = Number.isNaN(value) ? 'nan' : String(value).replace('Infinity', 'inf');
      return Buffer.from(`$${Buffer.byteLength(text)}\r\n${text}\r\n`);
    }
    const text = Number.isNaN(value)
      ? 'nan'
      : value === Number.POSITIVE_INFINITY
        ? 'inf'
        : value === Number.NEGATIVE_INFINITY
          ? '-inf'
          : String(value);
    return Buffer.from(`,${text}\r\n`);
  }
  if (typeof value === 'string' || value instanceof Uint8Array) {
    const bytes = typeof value === 'string'
      ? Buffer.from(value)
      : Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    const header = Buffer.from(`$${bytes.length}\r\n`);
    const output = Buffer.allocUnsafe(header.length + bytes.length + 2);
    output.set(header, 0);
    output.set(bytes, header.length);
    output[output.length - 2] = 13;
    output[output.length - 1] = 10;
    return output;
  }
  if (Array.isArray(value)) {
    const parts = [Buffer.from(`*${value.length}\r\n`)];
    for (const entry of value) parts.push(encodeValue(entry, protocol));
    return Buffer.concat(parts);
  }
  if (value instanceof Set) {
    const entries = [...value];
    const parts = [Buffer.from(`${protocol === 3 ? '~' : '*'}${entries.length}\r\n`)];
    for (const entry of entries) parts.push(encodeValue(entry, protocol));
    return Buffer.concat(parts);
  }
  if (value instanceof Map) {
    const entries = [...value];
    if (protocol === 2) {
      return encodeValue(entries.flat(), 2);
    }
    const parts = [Buffer.from(`%${entries.length}\r\n`)];
    for (const [key, entry] of entries) {
      parts.push(encodeValue(key, protocol), encodeValue(entry, protocol));
    }
    return Buffer.concat(parts);
  }
  if (typeof value === 'object') {
    return encodeValue(new Map(Object.entries(value)), protocol);
  }
  throw new TypeError(`Cannot encode ${typeof value} as RESP`);
}

/**
 * Encode a JavaScript value. Use simpleString() for RESP simple strings;
 * ordinary strings and Buffers are encoded as binary-safe bulk strings.
 * @param {unknown} value @param {number | { protocol?: 2 | 3, version?: 2 | 3 }} [options]
 */
export function encodeRESP(value, options = {}) {
  return encodeValue(value, protocolVersion(options));
}

export const encode = encodeRESP;

/** @param {readonly (string | Uint8Array)[]} args */
export function encodeCommand(args) {
  if (!Array.isArray(args)) {
    throw new TypeError('Command arguments must be an array');
  }
  const parts = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    if (typeof arg !== 'string' && !(arg instanceof Uint8Array)) {
      throw new TypeError('Command arguments must be strings or binary values');
    }
    parts.push(encodeValue(arg, 2));
  }
  return Buffer.concat(parts);
}

export class RESPEncoder {
  /** @param {number | object} [options] */
  constructor(options = {}) {
    this.protocol = protocolVersion(options);
  }

  encode(value) {
    return encodeRESP(value, this.protocol);
  }

  static encode(value, options = {}) {
    return encodeRESP(value, options);
  }
}

export { RESPParser as RespParser, RESPEncoder as RespEncoder, RESPSimpleString as SimpleString };
export default RESPParser;
