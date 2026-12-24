// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import {
  assertBytes,
  MAX_DECODED_VALUES,
  MAX_SAFE_BIGINT,
  normalizeUnsigned,
  validateDecodedCount,
} from './shared.mjs';
import { readVarintBigInt, Varint } from './varint.mjs';

const SIMPLE8B_MODES = Object.freeze([
  undefined,
  undefined,
  Object.freeze({ count: 60, width: 1 }),
  Object.freeze({ count: 30, width: 2 }),
  Object.freeze({ count: 20, width: 3 }),
  Object.freeze({ count: 15, width: 4 }),
  Object.freeze({ count: 12, width: 5 }),
  Object.freeze({ count: 10, width: 6 }),
  Object.freeze({ count: 8, width: 7 }),
  Object.freeze({ count: 7, width: 8 }),
  Object.freeze({ count: 6, width: 10 }),
  Object.freeze({ count: 5, width: 12 }),
  Object.freeze({ count: 4, width: 15 }),
  Object.freeze({ count: 3, width: 20 }),
  Object.freeze({ count: 2, width: 30 }),
  Object.freeze({ count: 1, width: 60 }),
]);

/** @param {bigint[]} values @param {number} offset @param {number} count @param {bigint} expected @returns {boolean} */
function isSimple8bRun(values, offset, count, expected) {
  for (let index = 0; index < count; index += 1) {
    if (values[offset + index] !== expected) return false;
  }
  return true;
}

/** @param {Uint8Array[]} chunks @returns {Uint8Array} */
function concatenate(chunks) {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export class Simple8b {
  /**
   * Packs unsigned integers up to 60 bits into selector-based 64-bit words.
   * The binary stream preserves whether the input used bigint values.
   *
   * @param {Iterable<number | bigint>} values
   * @returns {Uint8Array}
   */
  static encode(values) {
    if (values == null || typeof values[Symbol.iterator] !== 'function') {
      throw new TypeError('Simple8b values must be iterable');
    }
    const normalized = [];
    let useBigInt = false;
    for (const value of values) {
      if (normalized.length === MAX_DECODED_VALUES) {
        throw new RangeError('Simple8b value count exceeds the decoded value limit');
      }
      normalized.push(normalizeUnsigned(value, (1n << 60n) - 1n));
      if (typeof value === 'bigint') {
        useBigInt = true;
      }
    }

    const chunks = [Uint8Array.of(useBigInt ? 1 : 0), Varint.encode(normalized.length)];
    let offset = 0;
    while (offset < normalized.length) {
      if (offset + 240 <= normalized.length
        && isSimple8bRun(normalized, offset, 240, 0n)) {
        chunks.push(new Uint8Array(8));
        offset += 240;
        continue;
      }
      if (offset + 120 <= normalized.length
        && isSimple8bRun(normalized, offset, 120, 1n)) {
        const bytes = new Uint8Array(8);
        new DataView(bytes.buffer).setBigUint64(0, 1n << 60n, false);
        chunks.push(bytes);
        offset += 120;
        continue;
      }

      let selected;
      for (let selector = 2; selector < SIMPLE8B_MODES.length; selector += 1) {
        const mode = SIMPLE8B_MODES[selector];
        if (offset + mode.count > normalized.length) {
          continue;
        }
        const limit = 1n << BigInt(mode.width);
        let fits = true;
        for (let index = 0; index < mode.count; index += 1) {
          if (normalized[offset + index] >= limit) {
            fits = false;
            break;
          }
        }
        if (fits) {
          selected = { selector, mode };
          break;
        }
      }
      if (selected === undefined) {
        throw new RangeError('unable to select a Simple8b packing mode');
      }

      let word = BigInt(selected.selector) << 60n;
      for (let index = 0; index < selected.mode.count; index += 1) {
        const shift = BigInt(60 - selected.mode.width * (index + 1));
        word |= normalized[offset + index] << shift;
      }
      const bytes = new Uint8Array(8);
      new DataView(bytes.buffer).setBigUint64(0, word, false);
      chunks.push(bytes);
      offset += selected.mode.count;
    }
    return concatenate(chunks);
  }

  /**
   * @param {Uint8Array} bytes
   * @returns {Array<number | bigint>}
   */
  static decode(bytes) {
    assertBytes(bytes, 'Simple8b input');
    if (bytes.length < 2) {
      throw new RangeError('truncated Simple8b stream');
    }
    if (bytes[0] !== 0 && bytes[0] !== 1) {
      throw new RangeError('invalid Simple8b type flag');
    }
    const useBigInt = bytes[0] === 1;
    const countResult = readVarintBigInt(bytes, 1);
    if (countResult.value > MAX_SAFE_BIGINT) {
      throw new RangeError('Simple8b value count is too large');
    }
    const count = Number(countResult.value);
    const remainingWords = Math.floor((bytes.length - countResult.offset) / 8);
    if (count > remainingWords * 240) {
      throw new RangeError('Truncated Simple8b stream: value count exceeds the available words');
    }
    validateDecodedCount(count, 'Simple8b value count');
    const values = new Array(count);
    let outputOffset = 0;
    let inputOffset = countResult.offset;

    while (outputOffset < count) {
      if (inputOffset + 8 > bytes.length) {
        throw new RangeError('truncated Simple8b word');
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset + inputOffset, 8);
      const word = view.getBigUint64(0, false);
      inputOffset += 8;
      const selector = Number(word >> 60n);
      if (selector < 2) {
        if (word !== BigInt(selector) << 60n) throw new RangeError('invalid Simple8b run payload');
        const runLength = selector === 0 ? 240 : 120;
        const runValue = selector === 0 ? 0 : 1;
        if (outputOffset + runLength > count) {
          throw new RangeError('invalid Simple8b run length');
        }
        values.fill(useBigInt ? BigInt(runValue) : runValue, outputOffset, outputOffset + runLength);
        outputOffset += runLength;
        continue;
      }
      const mode = SIMPLE8B_MODES[selector];
      if (mode === undefined) {
        throw new RangeError(`unsupported Simple8b selector ${selector}`);
      }
      if (mode.count > count - outputOffset) throw new RangeError('Simple8b word exceeds the declared value count');
      const mask = (1n << BigInt(mode.width)) - 1n;
      const take = mode.count;
      for (let index = 0; index < take; index += 1) {
        const shift = BigInt(60 - mode.width * (index + 1));
        const value = (word >> shift) & mask;
        if (!useBigInt && value > MAX_SAFE_BIGINT) {
          throw new RangeError('numeric Simple8b stream contains an unsafe integer');
        }
        values[outputOffset] = useBigInt ? value : Number(value);
        outputOffset += 1;
      }
    }
    if (inputOffset !== bytes.length) {
      throw new RangeError('trailing bytes after Simple8b stream');
    }
    return values;
  }
}

/** @param {Iterable<number | bigint>} values @returns {Uint8Array} */
export function simple8bEncode(values) {
  return Simple8b.encode(values);
}

/** @param {Uint8Array} bytes @returns {Array<number | bigint>} */
export function simple8bDecode(bytes) {
  return Simple8b.decode(bytes);
}
