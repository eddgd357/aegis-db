// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { assertBytes, MAX_SAFE_BIGINT } from './shared.mjs';

/**
 * @param {unknown} value
 * @param {string} name
 * @param {boolean} [allowZero=false]
 * @returns {number}
 */
function validateCapacity(value, name, allowZero = false) {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new RangeError(`${name} must be ${allowZero ? 'a non-negative' : 'a positive'} safe integer`);
  }
  return value;
}

export class BitWriter {
  /** @param {number} [initialCapacity=256] Initial capacity in bytes. */
  constructor(initialCapacity = 256) {
    validateCapacity(initialCapacity, 'initialCapacity', true);
    this._bytes = new Uint8Array(initialCapacity);
    this._bitLength = 0;
  }

  /** @returns {number} */
  get bitLength() {
    return this._bitLength;
  }

  /** @returns {number} */
  get byteLength() {
    return Math.ceil(this._bitLength / 8);
  }

  /** @param {number} additionalBits @returns {void} */
  _reserve(additionalBits) {
    const required = Math.ceil((this._bitLength + additionalBits) / 8);
    if (required <= this._bytes.length) return;
    let nextCapacity = this._bytes.length === 0 ? 64 : this._bytes.length;
    while (nextCapacity < required) {
      nextCapacity *= 2;
      if (!Number.isSafeInteger(nextCapacity)) throw new RangeError('bit writer capacity overflow');
    }
    const next = new Uint8Array(nextCapacity);
    next.set(this._bytes);
    this._bytes = next;
  }

  /** @returns {void} */
  _grow() {
    const nextCapacity = this._bytes.length === 0 ? 64 : this._bytes.length * 2;
    if (!Number.isSafeInteger(nextCapacity)) {
      throw new RangeError('bit writer capacity overflow');
    }
    const next = new Uint8Array(nextCapacity);
    next.set(this._bytes);
    this._bytes = next;
  }

  /**
   * @param {number | boolean} bit
   * @returns {BitWriter}
   */
  writeBit(bit) {
    const normalized = typeof bit === 'boolean' ? Number(bit) : bit;
    if (normalized !== 0 && normalized !== 1) {
      throw new RangeError('bit must be 0 or 1');
    }
    if (this._bitLength === this._bytes.length * 8) {
      this._grow();
    }
    if (normalized === 1) {
      const byteIndex = Math.floor(this._bitLength / 8);
      this._bytes[byteIndex] |= 1 << (7 - (this._bitLength & 7));
    }
    this._bitLength += 1;
    return this;
  }

  /**
   * Writes an unsigned number in at most 64 bits. Values above 53 significant
   * bits should be supplied through writeBigIntBits.
   *
   * @param {number} value
   * @param {number} count
   * @returns {BitWriter}
   */
  writeBits(value, count) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError('bit value must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(count) || count < 0 || count > 64) {
      throw new RangeError('bit count must be an integer between 0 and 64');
    }
    if (count < 53 && value >= 2 ** count) {
      throw new RangeError('value does not fit in the requested bit count');
    }
    this._reserve(count);
    let remaining = count;
    if (count <= 32) {
      const unsigned = value >>> 0;
      while (remaining > 0) {
        const bitOffset = this._bitLength & 7;
        const available = 8 - bitOffset;
        const take = remaining < available ? remaining : available;
        const shift = remaining - take;
        this._bytes[this._bitLength >>> 3] |= ((unsigned >>> shift) & ((1 << take) - 1)) << (available - take);
        this._bitLength += take;
        remaining = shift;
      }
      return this;
    }
    while (remaining > 0) {
      const bitOffset = this._bitLength & 7;
      const available = 8 - bitOffset;
      const take = Math.min(available, remaining);
      const shift = remaining - take;
      const chunk = Math.floor(value / 2 ** shift) % 2 ** take;
      this._bytes[this._bitLength >>> 3] |= chunk << (available - take);
      this._bitLength += take;
      remaining = shift;
    }
    return this;
  }

  /**
   * Writes the low count bits of a bigint. Negative values use two's complement.
   *
   * @param {bigint} value
   * @param {number} count
   * @returns {BitWriter}
   */
  writeBigIntBits(value, count) {
    if (typeof value !== 'bigint') {
      throw new TypeError('bigint bit value must be a bigint');
    }
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RangeError('bit count must be a non-negative safe integer');
    }
    let remainingValue = value;
    if (value < 0n) {
      remainingValue = BigInt.asUintN(count, value);
    } else if (BigInt.asUintN(count, value) !== value) {
      throw new RangeError('value does not fit in the requested bit count');
    }

    if (count <= 64 && remainingValue >= 0n && remainingValue <= MAX_SAFE_BIGINT) {
      return this.writeBits(Number(remainingValue), count);
    }

    this._reserve(count);
    let remaining = count;
    while (remaining > 0) {
      const bitOffset = this._bitLength & 7;
      const available = 8 - bitOffset;
      const take = Math.min(available, remaining);
      const shift = BigInt(remaining - take);
      const mask = (1n << BigInt(take)) - 1n;
      const chunk = Number((remainingValue >> shift) & mask);
      const byteIndex = Math.floor(this._bitLength / 8);
      this._bytes[byteIndex] |= chunk << (available - take);
      this._bitLength += take;
      remaining -= take;
    }
    return this;
  }

  /** @returns {Uint8Array} A copy containing exactly the used bytes. */
  toBuffer() {
    return this._bytes.slice(0, this.byteLength);
  }
}

export class BitReader {
  /**
   * @param {Uint8Array} bytes
   * @param {number} [bitLength] Number of readable bits; defaults to all bits.
   */
  constructor(bytes, bitLength = bytes?.length * 8) {
    assertBytes(bytes, 'bit reader input');
    if (!Number.isSafeInteger(bitLength) || bitLength < 0 || bitLength > bytes.length * 8) {
      throw new RangeError('bit length must fit within the input bytes');
    }
    this._bytes = bytes;
    this._bitLength = bitLength;
    this._position = 0;
  }

  /** @returns {number} */
  get position() {
    return this._position;
  }

  /** @returns {number} */
  get bitLength() {
    return this._bitLength;
  }

  /** @returns {number} */
  get remainingBits() {
    return this._bitLength - this._position;
  }

  /** @returns {boolean} */
  get eof() {
    return this._position === this._bitLength;
  }

  /** @returns {number} */
  readBit() {
    if (this._position >= this._bitLength) {
      throw new RangeError('unexpected end of bitstream');
    }
    const byteIndex = Math.floor(this._position / 8);
    const bit = (this._bytes[byteIndex] >>> (7 - (this._position & 7))) & 1;
    this._position += 1;
    return bit;
  }

  /**
   * @param {number} count At most 53 bits.
   * @returns {number}
   */
  readBits(count) {
    if (!Number.isSafeInteger(count) || count < 0 || count > 53) {
      throw new RangeError('numeric read count must be an integer between 0 and 53');
    }
    if (count > this.remainingBits) throw new RangeError('unexpected end of bitstream');
    if (count > 32) {
      const high = this.readBits(count - 32);
      return high * 0x100000000 + this.readBits(32);
    }
    let value = 0;
    let remaining = count;
    while (remaining > 0) {
      const bitOffset = this._position & 7;
      const available = 8 - bitOffset;
      const take = remaining < available ? remaining : available;
      const shift = available - take;
      const byte = this._bytes[this._position >>> 3];
      value = (value << take) | ((byte >>> shift) & ((1 << take) - 1));
      this._position += take;
      remaining -= take;
    }
    return value >>> 0;
  }

  /**
   * @param {number} count
   * @returns {bigint} Unsigned bigint containing exactly count bits.
   */
  readBigIntBits(count) {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RangeError('bit count must be a non-negative safe integer');
    }
    if (count <= 53) return BigInt(this.readBits(count));
    if (count > this.remainingBits) {
      throw new RangeError('unexpected end of bitstream');
    }

    let value = 0n;
    let remaining = count;
    while (remaining > 0) {
      const bitOffset = this._position & 7;
      const available = 8 - bitOffset;
      const take = Math.min(available, remaining);
      const byte = this._bytes[Math.floor(this._position / 8)];
      const shift = available - take;
      const mask = (1 << take) - 1;
      const chunk = (byte >>> shift) & mask;
      value = (value << BigInt(take)) | BigInt(chunk);
      this._position += take;
      remaining -= take;
    }
    return value;
  }

  /**
   * @param {number} count
   * @returns {BitReader}
   */
  skipBits(count) {
    if (!Number.isSafeInteger(count) || count < 0 || count > this.remainingBits) {
      throw new RangeError('invalid bit skip count');
    }
    this._position += count;
    return this;
  }
}

/** @param {BitReader} reader @param {string} kind */
export function assertStreamConsumed(reader, kind) {
  if (reader.remainingBits >= 8) throw new RangeError(`trailing bytes after ${kind} stream`);
  while (reader.remainingBits > 0) {
    if (reader.readBit() !== 0) throw new RangeError(`${kind} stream has non-zero padding bits`);
  }
}

/**
 * @param {BitWriter} writer
 * @param {number} value Safe integer encoded as 64-bit two's complement.
 */
export function writeSafeInt64(writer, value) {
  const high = Math.floor(value / 0x100000000);
  writer.writeBits(high >>> 0, 32).writeBits(value - high * 0x100000000, 32);
}

/**
 * @param {BitReader} reader
 * @returns {number} Signed 64-bit integer rounded identically to Number(bigint).
 */
export function readSafeInt64(reader) {
  const high = reader.readBits(32);
  const low = reader.readBits(32);
  return (high >= 0x80000000 ? high - 0x100000000 : high) * 0x100000000 + low;
}
