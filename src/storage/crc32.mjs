const IEEE_POLYNOMIAL = 0xedb88320;
const CASTAGNOLI_POLYNOMIAL = 0x82f63b78;
const MASK_DELTA = 0xa282ead8;
const textEncoder = new TextEncoder();
const BYTE_SCRATCH = new Uint8Array(1);

/**
 * @param {number} polynomial Reflected CRC polynomial.
 * @returns {Uint32Array}
 */
function createTable(polynomial) {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let crc = index;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1
        ? (crc >>> 1) ^ polynomial
        : crc >>> 1;
    }
    table[index] = crc >>> 0;
  }
  return table;
}

const IEEE_TABLE = createTable(IEEE_POLYNOMIAL);
const CASTAGNOLI_TABLE = createTable(CASTAGNOLI_POLYNOMIAL);

/**
 * @param {Uint8Array | string} input
 * @returns {Uint8Array}
 */
function toBytes(input) {
  if (typeof input === 'string') {
    return textEncoder.encode(input);
  }
  if (input instanceof Uint8Array) {
    return input;
  }
  throw new TypeError('CRC input must be a Uint8Array, Buffer, or string');
}

/**
 * @param {number} seed
 * @returns {number}
 */
function validateCrc(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new RangeError('CRC seed must be an unsigned 32-bit integer');
  }
  return seed >>> 0;
}

/**
 * @param {Uint8Array | string} input
 * @param {number} seed
 * @param {Uint32Array} table
 * @returns {number}
 */
function calculate(input, seed, table) {
  const bytes = toBytes(input);
  let crc = (validateCrc(seed) ^ 0xffffffff) >>> 0;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = (table[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Computes CRC32-IEEE. Passing a previous digest as the seed continues a hash.
 *
 * @param {Uint8Array | string} buf Input bytes or UTF-8 text.
 * @param {number} [seed=0] Previous CRC32-IEEE digest.
 * @returns {number} Unsigned 32-bit checksum.
 */
export function crc32(buf, seed = 0) {
  return calculate(buf, seed, IEEE_TABLE);
}

/**
 * Computes CRC32C (Castagnoli). Passing a previous digest as the seed continues
 * a hash. CRC32C is suitable for WAL and SSTable frame checksums.
 *
 * @param {Uint8Array | string} buf Input bytes or UTF-8 text.
 * @param {number} [seed=0] Previous CRC32C digest.
 * @returns {number} Unsigned 32-bit checksum.
 */
export function crc32c(buf, seed = 0) {
  return calculate(buf, seed, CASTAGNOLI_TABLE);
}

/**
 * Computes CRC32C for one byte using shared synchronous scratch storage.
 *
 * @param {number} byte Unsigned byte value.
 * @param {number} [seed=0] Previous CRC32C digest.
 * @returns {number} Unsigned 32-bit CRC32C digest.
 */
export function crc32cByte(byte, seed = 0) {
  if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) {
    throw new RangeError('CRC byte must be an unsigned 8-bit integer');
  }
  BYTE_SCRATCH[0] = byte;
  return calculate(BYTE_SCRATCH, seed, CASTAGNOLI_TABLE);
}

class Crc32cHasher {
  constructor() {
    /** @type {number} */
    this._crc = 0;
  }

  /**
   * Adds a chunk to the running checksum.
   *
   * @param {Uint8Array | string} chunk Input bytes or UTF-8 text.
   * @returns {Crc32cHasher} This hasher, for chaining.
   */
  update(chunk) {
    this._crc = crc32c(chunk, this._crc);
    return this;
  }

  /**
   * Returns the current checksum without changing the hasher state.
   *
   * @returns {number} Unsigned 32-bit CRC32C digest.
   */
  digest() {
    return this._crc;
  }

  /**
   * Restores the initial state.
   *
   * @returns {Crc32cHasher} This hasher, for chaining.
   */
  reset() {
    this._crc = 0;
    return this;
  }
}

/**
 * Creates an incremental CRC32C hasher.
 *
 * @returns {Crc32cHasher}
 */
export function createCrc32cHasher() {
  return new Crc32cHasher();
}

/**
 * Applies the LevelDB/RocksDB CRC mask.
 *
 * @param {number} crc Unsigned 32-bit checksum.
 * @returns {number} Masked unsigned 32-bit checksum.
 */
export function maskCrc(crc) {
  const value = validateCrc(crc);
  return ((((value >>> 15) | (value << 17)) >>> 0) + MASK_DELTA) >>> 0;
}

/**
 * Reverses the LevelDB/RocksDB CRC mask.
 *
 * @param {number} masked Masked unsigned 32-bit checksum.
 * @returns {number} Original unsigned 32-bit checksum.
 */
export function unmaskCrc(masked) {
  const value = (validateCrc(masked) - MASK_DELTA) >>> 0;
  return ((value >>> 17) | (value << 15)) >>> 0;
}
