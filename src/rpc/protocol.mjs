// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { crc32c } from '../storage/crc32.mjs';

export const RPC_MAGIC = 'AGRP';
export const MAGIC = RPC_MAGIC;
export const RPC_VERSION = 1;
export const VERSION = RPC_VERSION;
export const PROTOCOL_VERSION = RPC_VERSION;

export const FLAG_RESPONSE = 0x01;
export const FLAG_ERROR = 0x02;
export const FLAG_COMPRESSED = 0x04;
export const FLAG_CANCEL = 0x08;
export const SUPPORTED_FLAGS = FLAG_RESPONSE | FLAG_ERROR | FLAG_COMPRESSED | FLAG_CANCEL;

export const OP_KV = 1;
export const OP_BATCH = 2;
export const OP_SCAN = 3;
export const OP_PING = 4;
export const OP_STATS = 5;
export const OP_AUTH = 6;
export const OPCODES = Object.freeze({
  KV: OP_KV,
  BATCH: OP_BATCH,
  SCAN: OP_SCAN,
  PING: OP_PING,
  STATS: OP_STATS,
  AUTH: OP_AUTH,
});
export const OP_CODES = OPCODES;

export const LENGTH_SIZE = 4;
export const FRAME_HEADER_SIZE = 20;
export const HEADER_SIZE = FRAME_HEADER_SIZE;
export const CRC_SIZE = 4;
export const MIN_FRAME_SIZE = FRAME_HEADER_SIZE + CRC_SIZE;
export const DEFAULT_MAX_FRAME_SIZE = 16 * 1024 * 1024;

const MAGIC_BYTES = Buffer.from(RPC_MAGIC, 'ascii');
const EMPTY = Buffer.alloc(0);

export class RPCError extends Error {
  /** @param {string} message @param {{ code?: string, cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code ?? 'ERR_RPC';
  }
}

export class RPCProtocolError extends RPCError {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, { ...options, code: 'ERR_RPC_PROTOCOL' });
  }
}

export class RPCFrameSizeError extends RPCProtocolError {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = new.target.name;
    this.code = 'ERR_RPC_FRAME_SIZE';
  }
}

export class RPCChecksumError extends RPCProtocolError {
  constructor() {
    super('RPC frame CRC32C mismatch');
    this.name = new.target.name;
    this.code = 'ERR_RPC_CRC';
  }
}

/** @param {unknown} value @param {string} name @param {number} maximum @returns {number} */
function unsignedInteger(value, name, maximum) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new RangeError(`${name} must be an integer between 0 and ${maximum}`);
  }
  return value;
}

/** @param {unknown} value @returns {Buffer} */
export function payloadBytes(value) {
  if (value === undefined || value === null) return EMPTY;
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError('RPC payload must be a string, Buffer, Uint8Array, null, or undefined');
}

/** @param {unknown} value @param {string} name @param {number} minimum @returns {number} */
function sizeOption(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer of at least ${minimum}`);
  }
  return value;
}

/** @param {number} maxFrameSize @param {number} payloadLength */
function assertFrameSize(maxFrameSize, payloadLength) {
  if (payloadLength > maxFrameSize - MIN_FRAME_SIZE) {
    throw new RPCFrameSizeError(
      `RPC frame payload of ${payloadLength} bytes exceeds the ${maxFrameSize} byte frame limit`,
    );
  }
}

/**
 * Encodes one frame. The four-byte prefix is the number of following bytes;
 * CRC32C covers magic through payload, including every header field after the
 * prefix. Compression uses DEFLATE and covers only the payload.
 *
 * @param {number | { streamId: number, opCode: number, payload?: Uint8Array | string,
 *   flags?: number, response?: boolean, error?: boolean, cancel?: boolean,
 *   compress?: boolean, maxFrameSize?: number }} frame
 * @param {number} [opCode]
 * @param {Uint8Array | string} [payload]
 * @param {{ flags?: number, response?: boolean, error?: boolean, cancel?: boolean,
 *   compress?: boolean, maxFrameSize?: number }} [options]
 * @returns {Buffer}
 */
export function encodeFrame(frame, opCode, payload = EMPTY, options = {}) {
  if (frame !== null && typeof frame === 'object' && !(frame instanceof Uint8Array)) {
    options = frame;
    payload = frame.payload ?? EMPTY;
    opCode = frame.opCode;
    frame = frame.streamId;
  }
  const streamId = unsignedInteger(frame, 'streamId', 0xffffffff);
  const operation = unsignedInteger(opCode, 'opCode', 0xffff);
  let flags = unsignedInteger(options.flags ?? 0, 'flags', 0xff);
  if (options.response) flags |= FLAG_RESPONSE;
  if (options.error) flags |= FLAG_RESPONSE | FLAG_ERROR;
  if (options.cancel) flags |= FLAG_CANCEL;
  if ((flags & ~SUPPORTED_FLAGS) !== 0) {
    throw new RPCProtocolError(`Unsupported RPC frame flags: 0x${flags.toString(16)}`);
  }
  const compress = options.compress ?? ((flags & FLAG_COMPRESSED) !== 0);
  if (typeof compress !== 'boolean') throw new TypeError('compress must be a boolean');
  if (compress) flags |= FLAG_COMPRESSED;
  else flags &= ~FLAG_COMPRESSED;
  const maxFrameSize = sizeOption(
    options.maxFrameSize ?? DEFAULT_MAX_FRAME_SIZE,
    'maxFrameSize',
    MIN_FRAME_SIZE,
  );
  const source = payloadBytes(payload);
  let encoded = source;
  if (compress) encoded = deflateRawSync(source);
  assertFrameSize(maxFrameSize, encoded.length);

  const output = Buffer.allocUnsafe(MIN_FRAME_SIZE + encoded.length);
  output.writeUInt32BE(FRAME_HEADER_SIZE - LENGTH_SIZE + CRC_SIZE + encoded.length, 0);
  MAGIC_BYTES.copy(output, LENGTH_SIZE);
  output[8] = RPC_VERSION;
  output[9] = flags;
  output.writeUInt32BE(streamId, 10);
  output.writeUInt16BE(operation, 14);
  output.writeUInt32BE(encoded.length, 16);
  encoded.copy(output, FRAME_HEADER_SIZE);
  output.writeUInt32BE(crc32c(output.subarray(LENGTH_SIZE, FRAME_HEADER_SIZE + encoded.length)),
    FRAME_HEADER_SIZE + encoded.length);
  return output;
}

/** @param {number} maxFrameSize @param {number} payloadLength @param {Buffer} header */
function validateHeader(maxFrameSize, payloadLength, header) {
  if (payloadLength > maxFrameSize - MIN_FRAME_SIZE) {
    throw new RPCFrameSizeError(
      `Declared RPC payload of ${payloadLength} bytes exceeds the ${maxFrameSize} byte frame limit`,
    );
  }
  if (!header.subarray(4, 8).equals(MAGIC_BYTES)) {
    throw new RPCProtocolError('Invalid RPC frame magic');
  }
  if (header[8] !== RPC_VERSION) {
    throw new RPCProtocolError(`Unsupported RPC protocol version: ${header[8]}`);
  }
  if ((header[9] & ~SUPPORTED_FLAGS) !== 0) {
    throw new RPCProtocolError(`Unsupported RPC frame flags: 0x${header[9].toString(16)}`);
  }
}

/**
 * Incremental frame decoder. Only the fixed header and the currently declared,
 * size-checked frame are buffered, so one-byte TCP chunks do not cause repeated
 * copying of a large partial payload.
 */
export class FrameDecoder {
  /** @param {{ maxFrameSize?: number, maxPayloadSize?: number }} [options] */
  constructor(options = {}) {
    this.maxFrameSize = sizeOption(
      options.maxFrameSize ?? DEFAULT_MAX_FRAME_SIZE,
      'maxFrameSize',
      MIN_FRAME_SIZE,
    );
    this.maxPayloadSize = sizeOption(
      options.maxPayloadSize ?? this.maxFrameSize - MIN_FRAME_SIZE,
      'maxPayloadSize',
    );
    this._header = Buffer.allocUnsafe(FRAME_HEADER_SIZE);
    this._headerLength = 0;
    /** @type {Buffer | null} */
    this._frame = null;
    this._frameLength = 0;
  }

  get bufferedBytes() {
    return this._frame === null ? this._headerLength : this._frameLength;
  }

  reset() {
    this._headerLength = 0;
    this._frame = null;
    this._frameLength = 0;
  }

  /** @param {Buffer} header */
  _startFrame(header) {
    const followingLength = header.readUInt32BE(0);
    const payloadLength = header.readUInt32BE(16);
    if (followingLength !== FRAME_HEADER_SIZE - LENGTH_SIZE + CRC_SIZE + payloadLength) {
      throw new RPCProtocolError('RPC length prefix does not match payloadLen');
    }
    validateHeader(this.maxFrameSize, payloadLength, header);
    this._frame = Buffer.allocUnsafe(MIN_FRAME_SIZE + payloadLength);
    header.copy(this._frame, 0, 0, FRAME_HEADER_SIZE);
    this._frameLength = FRAME_HEADER_SIZE;
    this._headerLength = 0;
  }

  /** @param {Buffer} frame @returns {{ streamId: number, opCode: number, flags: number,
   *   payload: Buffer, payloadLen: number, encodedPayloadLength: number,
   *   uncompressedLength: number, compressed: boolean, response: boolean,
   *   error: boolean, cancel: boolean, length: number, crc32c: number }} */
  _decode(frame) {
    const encodedLength = frame.readUInt32BE(16);
    const checksumOffset = FRAME_HEADER_SIZE + encodedLength;
    const expected = frame.readUInt32BE(checksumOffset);
    const actual = crc32c(frame.subarray(LENGTH_SIZE, checksumOffset));
    if (actual !== expected) throw new RPCChecksumError();
    const flags = frame[9];
    const encoded = frame.subarray(FRAME_HEADER_SIZE, checksumOffset);
    let payload;
    if ((flags & FLAG_COMPRESSED) !== 0) {
      try {
        payload = inflateRawSync(encoded, { maxOutputLength: this.maxPayloadSize });
      } catch (error) {
        throw new RPCProtocolError('Invalid or oversized compressed RPC payload', { cause: error });
      }
    } else {
      if (encoded.length > this.maxPayloadSize) {
        throw new RPCFrameSizeError('RPC payload exceeds maxPayloadSize');
      }
      payload = encoded;
    }
    return {
      streamId: frame.readUInt32BE(10),
      opCode: frame.readUInt16BE(14),
      flags,
      payload,
      payloadLen: encodedLength,
      encodedPayloadLength: encodedLength,
      uncompressedLength: payload.length,
      compressed: (flags & FLAG_COMPRESSED) !== 0,
      response: (flags & FLAG_RESPONSE) !== 0,
      error: (flags & FLAG_ERROR) !== 0,
      cancel: (flags & FLAG_CANCEL) !== 0,
      length: frame.length,
      crc32c: expected,
    };
  }

  /** @param {Uint8Array} chunk @returns {ReturnType<FrameDecoder['_decode'>][]} */
  push(chunk) {
    if (!(chunk instanceof Uint8Array)) {
      throw new TypeError('RPC chunk must be a Buffer or Uint8Array');
    }
    const input = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const frames = [];
    let offset = 0;
    try {
      while (offset < input.length) {
        if (this._frame === null) {
          const copied = Math.min(FRAME_HEADER_SIZE - this._headerLength, input.length - offset);
          input.copy(this._header, this._headerLength, offset, offset + copied);
          this._headerLength += copied;
          offset += copied;
          if (this._headerLength < FRAME_HEADER_SIZE) break;
          this._startFrame(this._header);
        }
        const copied = Math.min(this._frame.length - this._frameLength, input.length - offset);
        input.copy(this._frame, this._frameLength, offset, offset + copied);
        this._frameLength += copied;
        offset += copied;
        if (this._frameLength === this._frame.length) {
          const frame = this._frame;
          this._frame = null;
          this._frameLength = 0;
          frames.push(this._decode(frame));
        }
      }
      return frames;
    } catch (error) {
      this.reset();
      throw error;
    }
  }

  feed(chunk) {
    return this.push(chunk);
  }

  write(chunk) {
    return this.push(chunk);
  }
}

/**
 * Decodes exactly one complete frame and rejects trailing bytes.
 * @param {Uint8Array} bytes
 * @param {{ maxFrameSize?: number, maxPayloadSize?: number }} [options]
 */
export function decodeFrame(bytes, options = {}) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('RPC frame must be a Buffer or Uint8Array');
  }
  const decoder = new FrameDecoder(options);
  const frames = decoder.push(bytes);
  if (frames.length !== 1 || decoder.bufferedBytes !== 0) {
    throw new RPCProtocolError('Expected exactly one complete RPC frame');
  }
  return frames[0];
}

export const createFrameDecoder = (options = {}) => new FrameDecoder(options);
export { FrameDecoder as RPCFrameDecoder, RPCChecksumError as RPCCrcError };
export default FrameDecoder;
