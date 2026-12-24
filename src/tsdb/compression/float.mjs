// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { assertStreamConsumed, BitReader, BitWriter } from './bit-stream.mjs';
import { assertBytes, MAX_DECODED_VALUES, validateDecodedCount } from './shared.mjs';

const UINT32_MASK = 0xffffffffn;
const FLOAT64_BUFFER = new ArrayBuffer(8);
const FLOAT64_VIEW = new DataView(FLOAT64_BUFFER);
const FLOAT64_WORDS = new Uint32Array(FLOAT64_BUFFER);
const LOW_WORD = 0;
const HIGH_WORD = 1;

/**
 * Writes the low `blockLength` bits of `xor >> trailing` using exact numeric
 * arithmetic when the significant block fits in 53 bits.
 *
 * @param {BitWriter} writer
 * @param {number} highXor Unsigned 32-bit high XOR word.
 * @param {number} lowXor Unsigned 32-bit low XOR word.
 * @param {number} blockLength
 * @param {number} trailing
 */
function writeSignificantBits(writer, highXor, lowXor, blockLength, trailing) {
  if (blockLength <= 53) {
    writer.writeBits(
      trailing >= 32
        ? highXor >>> (trailing - 32)
        : highXor * 2 ** (32 - trailing) + (lowXor >>> trailing),
      blockLength,
    );
    return;
  }
  const xor = (BigInt(highXor) << 32n) | BigInt(lowXor);
  writer.writeBigIntBits(xor >> BigInt(trailing), blockLength);
}

/**
 * Reads a significant block and shifts it left by `trailing` bits into two
 * unsigned 32-bit words.
 *
 * @param {BitReader} reader
 * @param {number} blockLength
 * @param {number} trailing
 * @returns {[number, number]}
 */
function readSignificantBits(reader, blockLength, trailing) {
  if (blockLength <= 53) {
    const significant = reader.readBits(blockLength);
    if (trailing >= 32) {
      return [(significant * 2 ** (trailing - 32)) >>> 0, 0];
    }
    const lowFactor = 2 ** (32 - trailing);
    const high = Math.floor(significant / lowFactor);
    return [high >>> 0, ((significant - high * lowFactor) * 2 ** trailing) >>> 0];
  }
  const xor = reader.readBigIntBits(blockLength) << BigInt(trailing);
  return [Number((xor >> 32n) & UINT32_MASK), Number(xor & UINT32_MASK)];
}

/**
 * @param {BitReader} reader
 * @param {number} count
 * @returns {number[]}
 */
export function readFloats(reader, count) {
  if (count === 0) {
    return [];
  }
  if (reader.remainingBits < 64 + count - 1) {
    throw new RangeError('truncated float stream');
  }
  validateDecodedCount(count, 'float value count');
  const values = new Array(count);
  let previousHigh = reader.readBits(32);
  let previousLow = reader.readBits(32);
  let previousLeading = 64;
  let previousTrailing = 0;
  FLOAT64_WORDS[HIGH_WORD] = previousHigh;
  FLOAT64_WORDS[LOW_WORD] = previousLow;
  values[0] = FLOAT64_VIEW.getFloat64(0, true);

  for (let index = 1; index < count; index += 1) {
    if (reader.readBit() === 0) {
      values[index] = FLOAT64_VIEW.getFloat64(0, true);
      continue;
    }

    let xorHigh;
    let xorLow;
    if (reader.readBit() === 0) {
      if (previousLeading + previousTrailing >= 64) {
        throw new RangeError('invalid Gorilla reuse window');
      }
      [xorHigh, xorLow] = readSignificantBits(
        reader,
        64 - previousLeading - previousTrailing,
        previousTrailing,
      );
    } else {
      const leading = reader.readBits(6);
      const encodedLength = reader.readBits(6);
      const blockLength = encodedLength === 0 ? 64 : encodedLength;
      if (leading + blockLength > 64) {
        throw new RangeError('invalid Gorilla XOR block');
      }
      const trailing = 64 - leading - blockLength;
      [xorHigh, xorLow] = readSignificantBits(reader, blockLength, trailing);
      previousLeading = leading;
      previousTrailing = trailing;
    }
    previousHigh = (previousHigh ^ xorHigh) >>> 0;
    previousLow = (previousLow ^ xorLow) >>> 0;
    FLOAT64_WORDS[HIGH_WORD] = previousHigh;
    FLOAT64_WORDS[LOW_WORD] = previousLow;
    values[index] = FLOAT64_VIEW.getFloat64(0, true);
  }
  return values;
}

export class FloatCodec {
  /** @param {Iterable<number>} [values=[]] */
  constructor(values = []) {
    this._writer = new BitWriter();
    this._count = 0;
    this._previousHigh = 0;
    this._previousLow = 0;
    this._previousLeading = 0;
    this._previousTrailing = 0;
    this.appendAll(values);
  }

  /** @returns {number} */
  get count() {
    return this._count;
  }

  /** @returns {number} */
  get bitLength() {
    return this._writer.bitLength;
  }

  /**
   * @param {number} value
   * @returns {FloatCodec}
   */
  append(value) {
    if (typeof value !== 'number') {
      throw new TypeError('float value must be a number');
    }
    if (this._count === MAX_DECODED_VALUES) {
      throw new RangeError('float value count exceeds the decoded value limit');
    }
    FLOAT64_VIEW.setFloat64(0, value, true);
    const high = FLOAT64_WORDS[HIGH_WORD];
    const low = FLOAT64_WORDS[LOW_WORD];
    const writer = this._writer;
    if (this._count === 0) {
      writer.writeBits(high, 32).writeBits(low, 32);
      this._previousLeading = 64;
      this._previousTrailing = 0;
    } else {
      const highXor = (high ^ this._previousHigh) >>> 0;
      const lowXor = (low ^ this._previousLow) >>> 0;
      if ((highXor | lowXor) === 0) {
        writer.writeBit(0);
      } else {
        let leading;
        let trailing;
        if (highXor === 0) {
          leading = 32 + Math.clz32(lowXor);
          trailing = 31 - Math.clz32((lowXor & -lowXor) >>> 0);
        } else {
          leading = Math.clz32(highXor);
          trailing = lowXor === 0
            ? 32 + (31 - Math.clz32((highXor & -highXor) >>> 0))
            : 31 - Math.clz32((lowXor & -lowXor) >>> 0);
        }
        if (this._previousLeading <= leading && this._previousTrailing <= trailing
          && this._previousLeading + this._previousTrailing < 64) {
          writer.writeBits(0b10, 2);
          writeSignificantBits(
            writer,
            highXor,
            lowXor,
            64 - this._previousLeading - this._previousTrailing,
            this._previousTrailing,
          );
        } else {
          const clampedLeading = Math.min(leading, 63);
          const blockLength = 64 - clampedLeading - trailing;
          writer.writeBits(0b11, 2);
          writer.writeBits(clampedLeading, 6);
          writer.writeBits(blockLength === 64 ? 0 : blockLength, 6);
          writeSignificantBits(writer, highXor, lowXor, blockLength, trailing);
          this._previousLeading = clampedLeading;
          this._previousTrailing = trailing;
        }
      }
    }
    this._previousHigh = high;
    this._previousLow = low;
    this._count += 1;
    return this;
  }

  /**
   * @param {number} value
   * @returns {FloatCodec}
   */
  encode(value) {
    return this.append(value);
  }

  /**
   * @param {Iterable<number>} values
   * @returns {FloatCodec}
   */
  appendAll(values) {
    if (values == null || typeof values[Symbol.iterator] !== 'function') {
      throw new TypeError('float values must be iterable');
    }
    for (const value of values) {
      this.append(value);
    }
    return this;
  }

  /** @returns {Uint8Array} */
  toBuffer() {
    const payload = this._writer.toBuffer();
    const result = new Uint8Array(4 + payload.length);
    new DataView(result.buffer).setUint32(0, this._count, false);
    result.set(payload, 4);
    return result;
  }

  /** @returns {Uint8Array} */
  finish() {
    return this.toBuffer();
  }

  /**
   * @param {Iterable<number>} values
   * @returns {Uint8Array}
   */
  static encode(values) {
    return new FloatCodec(values).toBuffer();
  }

  /**
   * @param {Uint8Array} bytes
   * @returns {number[]}
   */
  static decode(bytes) {
    assertBytes(bytes, 'encoded floats');
    if (bytes.length < 4) {
      throw new RangeError('truncated float stream');
    }
    const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
    const reader = new BitReader(bytes.subarray(4));
    const values = readFloats(reader, count);
    assertStreamConsumed(reader, 'float');
    return values;
  }
}
