// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';

import { crc32c } from './crc32.mjs';

const MAGIC = 0x4d4c4241;
const VERSION = 1;
const HEADER_SIZE = 24;
const CHECKSUM_SIZE = 4;
const textEncoder = new TextEncoder();
let stringScratch = new Uint8Array(256);

/**
 * @param {Uint8Array} bytes
 * @param {number} length
 * @returns {number}
 */
function fnv1a(bytes, length) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < length; index += 1) {
    hash = Math.imul(hash ^ bytes[index], 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Hashes a key into a reusable two-slot buffer without allocating temporary
 * UTF-8 arrays for string keys.
 *
 * @param {Uint8Array | string} key
 * @param {Uint32Array} target
 * @returns {Uint32Array}
 */
function hashKey(key, target) {
  if (typeof key === 'string') {
    const byteLength = Buffer.byteLength(key, 'utf8');
    if (byteLength > stringScratch.length) {
      stringScratch = new Uint8Array(Math.max(byteLength, stringScratch.length * 2));
    }
    const { written } = textEncoder.encodeInto(key, stringScratch);
    target[0] = fnv1a(stringScratch, written);
    target[1] = crc32c(stringScratch.subarray(0, written));
    return target;
  }
  if (key instanceof Uint8Array) {
    target[0] = fnv1a(key, key.length);
    target[1] = crc32c(key);
    return target;
  }
  throw new TypeError('Bloom filter keys must be Uint8Arrays, Buffers, or strings');
}

/**
 * @param {number} expectedItems
 * @param {number} falsePositiveRate
 * @returns {number}
 */
function optimalBitCount(expectedItems, falsePositiveRate) {
  return Math.ceil(-expectedItems * Math.log(falsePositiveRate) / (Math.LN2 ** 2));
}

/**
 * @param {number} bitCount
 * @param {number} expectedItems
 * @returns {number}
 */
function optimalHashCount(bitCount, expectedItems) {
  return Math.max(1, Math.round(bitCount / expectedItems * Math.LN2));
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {number}
 */
function readUint32(bytes, offset) {
  return (bytes[offset]
    + bytes[offset + 1] * 0x100
    + bytes[offset + 2] * 0x10000
    + bytes[offset + 3] * 0x1000000) >>> 0;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} value
 */
function writeUint32(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

/**
 * A space-efficient probabilistic set using Kirsch-Mitzenmacher double hashing.
 * A negative result is definitive; a positive result may be a false positive.
 */
export class BloomFilter {
  /**
   * @param {number} expectedItems Expected number of inserted keys.
   * @param {number} [falsePositiveRate=0.01] Target false-positive rate.
   */
  constructor(expectedItems, falsePositiveRate = 0.01) {
    if (!Number.isSafeInteger(expectedItems) || expectedItems < 1
      || expectedItems > 0xffffffff) {
      throw new RangeError('expectedItems must be an integer between 1 and 2^32 - 1');
    }
    if (typeof falsePositiveRate !== 'number' || !Number.isFinite(falsePositiveRate)
      || falsePositiveRate <= 0 || falsePositiveRate >= 1) {
      throw new RangeError('falsePositiveRate must be a finite number between 0 and 1');
    }

    const bitCount = optimalBitCount(expectedItems, falsePositiveRate);
    const hashCount = optimalHashCount(bitCount, expectedItems);
    if (!Number.isSafeInteger(bitCount) || bitCount < 1 || bitCount > 0xffffffff) {
      throw new RangeError('Bloom filter bit count must fit in an unsigned 32-bit header');
    }
    if (hashCount > 0xff) {
      throw new RangeError('Bloom filter requires more than 255 hash functions');
    }

    /** @type {number} */
    this._expectedItems = expectedItems;
    /** @type {number} */
    this._falsePositiveRate = falsePositiveRate;
    /** @type {number} */
    this._bitCount = bitCount;
    /** @type {number} */
    this._hashCount = hashCount;
    /** @type {Uint8Array} */
    this._bits = new Uint8Array(Math.ceil(bitCount / 8));
    /** @type {number} */
    this._setBits = 0;
    this._hashValues = new Uint32Array(2);
  }

  /** @returns {number} Number of addressable bits. */
  get bitCount() {
    return this._bitCount;
  }

  /** @returns {number} Number of hash functions. */
  get hashCount() {
    return this._hashCount;
  }

  /** @returns {number} Configured expected item count. */
  get expectedItems() {
    return this._expectedItems;
  }

  /** @returns {number} Configured target false-positive rate. */
  get falsePositiveRate() {
    return this._falsePositiveRate;
  }

  /**
   * @param {Uint8Array | string} key
   * @returns {Uint32Array} Reused pair of unsigned 32-bit hash values.
   */
  _hashes(key) {
    return hashKey(key, this._hashValues);
  }

  /**
   * @param {number} first
   * @param {number} second
   * @param {number} index
   * @returns {number}
   */
  _bitIndex(first, second, index) {
    return ((first + Math.imul(index, second)) >>> 0) % this._bitCount;
  }

  /**
   * Adds a key.
   *
   * @param {Uint8Array | string} key
   * @returns {BloomFilter} This filter, for chaining.
   */
  add(key) {
    const hashes = this._hashes(key);
    const first = hashes[0];
    const increment = hashes[1] | 1;
    const bits = this._bits;
    const bitCount = this._bitCount;
    const hashCount = this._hashCount;
    for (let index = 0; index < hashCount; index += 1) {
      const bitIndex = ((first + Math.imul(index, increment)) >>> 0) % bitCount;
      const byteIndex = bitIndex >>> 3;
      const mask = 1 << (bitIndex & 7);
      if ((bits[byteIndex] & mask) === 0) {
        bits[byteIndex] |= mask;
        this._setBits += 1;
      }
    }
    return this;
  }

  /**
   * Adds every key from an iterable.
   *
   * @param {Iterable<Uint8Array | string>} keys
   * @returns {BloomFilter} This filter, for chaining.
   */
  addMany(keys) {
    if (keys === null || keys === undefined || typeof keys[Symbol.iterator] !== 'function') {
      throw new TypeError('keys must be an iterable');
    }
    for (const key of keys) {
      this.add(key);
    }
    return this;
  }

  /**
   * @param {Uint8Array | string} key
   * @returns {boolean} False when definitely absent, true when possibly present.
   */
  mightContain(key) {
    const hashes = this._hashes(key);
    const first = hashes[0];
    const increment = hashes[1] | 1;
    const bits = this._bits;
    const bitCount = this._bitCount;
    const hashCount = this._hashCount;
    for (let index = 0; index < hashCount; index += 1) {
      const bitIndex = ((first + Math.imul(index, increment)) >>> 0) % bitCount;
      if ((bits[bitIndex >>> 3] & (1 << (bitIndex & 7))) === 0) {
        return false;
      }
    }
    return true;
  }

  /** @returns {number} Fraction of bits currently set, in [0, 1]. */
  estimatedFillRatio() {
    return this._setBits / this._bitCount;
  }

  /** @returns {number} Estimated false-positive rate at the current fill. */
  estimatedFalsePositiveRate() {
    return this.estimatedFillRatio() ** this._hashCount;
  }

  /**
   * Serializes metadata, bits, and a CRC32C checksum into a compact buffer.
   *
   * @returns {Uint8Array} Self-contained binary representation.
   */
  serialize() {
    const output = new Uint8Array(HEADER_SIZE + this._bits.length + CHECKSUM_SIZE);
    const view = new DataView(output.buffer);
    writeUint32(output, 0, MAGIC);
    output[4] = VERSION;
    output[5] = this._hashCount;
    writeUint32(output, 8, this._expectedItems);
    writeUint32(output, 12, this._bitCount);
    view.setFloat64(16, this._falsePositiveRate, true);
    output.set(this._bits, HEADER_SIZE);
    writeUint32(output, output.length - CHECKSUM_SIZE, crc32c(output.subarray(0, -CHECKSUM_SIZE)));
    return output;
  }

  /**
   * Restores a filter and rejects malformed, truncated, or corrupted buffers.
   * The checksum covers both the header and bitset.
   *
   * @param {Uint8Array} buf Serialized filter.
   * @returns {BloomFilter}
   */
  static deserialize(buf) {
    if (!(buf instanceof Uint8Array)) {
      throw new TypeError('Serialized Bloom filter must be a Uint8Array or Buffer');
    }
    if (buf.length < HEADER_SIZE + 1 + CHECKSUM_SIZE) {
      throw new RangeError('Serialized Bloom filter is truncated');
    }

    const checksumOffset = buf.length - CHECKSUM_SIZE;
    const expectedChecksum = readUint32(buf, checksumOffset);
    const actualChecksum = crc32c(buf.subarray(0, checksumOffset));
    if (actualChecksum !== expectedChecksum) {
      throw new Error('Bloom filter checksum mismatch');
    }
    if (readUint32(buf, 0) !== MAGIC || buf[4] !== VERSION || buf[6] !== 0 || buf[7] !== 0) {
      throw new Error('Unsupported or malformed Bloom filter header');
    }

    const expectedItems = readUint32(buf, 8);
    const bitCount = readUint32(buf, 12);
    const hashCount = buf[5];
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const falsePositiveRate = view.getFloat64(16, true);
    if (expectedItems < 1 || bitCount < 1 || hashCount < 1
      || !Number.isFinite(falsePositiveRate)
      || falsePositiveRate <= 0 || falsePositiveRate >= 1) {
      throw new Error('Invalid Bloom filter parameters');
    }

    const byteCount = Math.ceil(bitCount / 8);
    if (buf.length !== HEADER_SIZE + byteCount + CHECKSUM_SIZE) {
      throw new Error('Bloom filter length does not match its bit count');
    }
    if (bitCount !== optimalBitCount(expectedItems, falsePositiveRate)
      || hashCount !== optimalHashCount(bitCount, expectedItems)) {
      throw new Error('Bloom filter parameters are not canonical');
    }
    if ((bitCount & 7) !== 0) {
      const usedMask = (1 << (bitCount & 7)) - 1;
      if ((buf[HEADER_SIZE + byteCount - 1] & ~usedMask) !== 0) {
        throw new Error('Bloom filter has non-zero padding bits');
      }
    }

    const filter = Object.create(BloomFilter.prototype);
    filter._expectedItems = expectedItems;
    filter._falsePositiveRate = falsePositiveRate;
    filter._bitCount = bitCount;
    filter._hashCount = hashCount;
    filter._bits = buf.slice(HEADER_SIZE, HEADER_SIZE + byteCount);
    filter._setBits = 0;
    filter._hashValues = new Uint32Array(2);
    for (const byte of filter._bits) {
      let value = byte;
      while (value !== 0) {
        value &= value - 1;
        filter._setBits += 1;
      }
    }
    return filter;
  }

  /**
   * Builds a filter sized for all keys in an iterable. Empty iterables produce
   * an empty filter with capacity for one item.
   *
   * @param {Iterable<Uint8Array | string>} keys
   * @param {number} [falsePositiveRate=0.01]
   * @returns {BloomFilter}
   */
  static build(keys, falsePositiveRate = 0.01) {
    if (keys === null || keys === undefined || typeof keys[Symbol.iterator] !== 'function') {
      throw new TypeError('keys must be an iterable');
    }
    const materialized = Array.from(keys);
    return new BloomFilter(Math.max(1, materialized.length), falsePositiveRate)
      .addMany(materialized);
  }
}

export default BloomFilter;
