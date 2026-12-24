// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import {
  assertBytes,
  MAX_SAFE_BIGINT,
  normalizeUnsigned,
  outputUnsigned,
} from './shared.mjs';

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ value: bigint, offset: number }}
 */
export function readVarintBigInt(bytes, offset) {
  assertBytes(bytes, 'varint input');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) {
    throw new RangeError('varint offset is out of range');
  }
  let value = 0n;
  let shift = 0n;
  let position = offset;
  while (position < bytes.length) {
    const byte = bytes[position];
    position += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      if (position - offset > 1 && (byte & 0x7f) === 0) {
        throw new RangeError('non-canonical varint');
      }
      return { value, offset: position };
    }
    shift += 7n;
  }
  throw new RangeError('truncated varint');
}

export class Varint {
  /**
   * Encodes an unsigned integer using LEB128.
   *
   * @param {number | bigint} value
   * @returns {Uint8Array}
   */
  static encode(value) {
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError('unsigned integer must be a non-negative safe integer');
      }
      const bytes = new Uint8Array(8);
      let offset = 0;
      let remaining = value;
      do {
        const byte = remaining % 128;
        remaining = Math.floor(remaining / 128);
        bytes[offset] = byte | (remaining === 0 ? 0 : 0x80);
        offset += 1;
      } while (remaining !== 0);
      return bytes.subarray(0, offset);
    }
    let remaining = normalizeUnsigned(value);
    const bytes = [];
    do {
      const byte = Number(remaining & 0x7fn);
      remaining >>= 7n;
      bytes.push(byte | (remaining === 0n ? 0 : 0x80));
    } while (remaining !== 0n);
    return Uint8Array.from(bytes);
  }

  /**
   * @param {Uint8Array} bytes
   * @param {number} [offset=0]
   * @returns {{ value: number | bigint, offset: number, bytesRead: number }}
   */
  static read(bytes, offset = 0) {
    const result = readVarintBigInt(bytes, offset);
    return {
      value: outputUnsigned(result.value),
      offset: result.offset,
      bytesRead: result.offset - offset,
    };
  }

  /**
   * @param {Uint8Array} bytes
   * @returns {number | bigint} A number when exactly representable, otherwise bigint.
   */
  static decode(bytes) {
    const result = readVarintBigInt(bytes, 0);
    if (result.offset !== bytes.length) {
      throw new RangeError('trailing bytes after varint');
    }
    return outputUnsigned(result.value);
  }

  /**
   * @param {Uint8Array} bytes
   * @returns {bigint}
   */
  static decodeBigInt(bytes) {
    const result = readVarintBigInt(bytes, 0);
    if (result.offset !== bytes.length) {
      throw new RangeError('trailing bytes after varint');
    }
    return result.value;
  }

  /**
   * Encodes a signed integer using arbitrary-width ZigZag plus LEB128.
   *
   * @param {number | bigint} value
   * @returns {Uint8Array}
   */
  static encodeSigned(value) {
    let normalized;
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value)) {
        throw new RangeError('signed integer must be a safe integer');
      }
      normalized = BigInt(value);
    } else if (typeof value === 'bigint') {
      normalized = value;
    } else {
      throw new TypeError('signed integer must be a number or bigint');
    }
    return Varint.encode(normalized < 0n ? -2n * normalized - 1n : 2n * normalized);
  }

  /**
   * @param {Uint8Array} bytes
   * @returns {number | bigint}
   */
  static decodeSigned(bytes) {
    const encoded = Varint.decodeBigInt(bytes);
    const decoded = (encoded >> 1n) ^ -(encoded & 1n);
    return decoded >= -MAX_SAFE_BIGINT && decoded <= MAX_SAFE_BIGINT ? Number(decoded) : decoded;
  }
}

/** @param {number | bigint} value @returns {Uint8Array} */
export function varintEncode(value) {
  return Varint.encode(value);
}

/** @param {Uint8Array} bytes @returns {number | bigint} */
export function varintDecode(bytes) {
  return Varint.decode(bytes);
}

export const encodeVarint = varintEncode;
export const decodeVarint = varintDecode;
