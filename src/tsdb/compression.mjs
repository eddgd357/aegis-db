import { crc32c } from '../storage/crc32.mjs';

const UINT32_MASK = 0xffffffffn;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const FLOAT64_BUFFER = new ArrayBuffer(8);
const FLOAT64_VIEW = new DataView(FLOAT64_BUFFER);
const FLOAT64_WORDS = new Uint32Array(FLOAT64_BUFFER);
const LOW_WORD = 0;
const HIGH_WORD = 1;
const CHUNK_MAGIC = Object.freeze([0x41, 0x47, 0x52, 0x31]);
const CHUNK_VERSION = 1;
const CHUNK_HEADER_BYTES = 64;
const CHUNK_TRAILER_BYTES = 4;

/** @typedef {number | bigint} Timestamp */
/** @typedef {{ timestamp: Timestamp, value: number }} Sample */
/** @typedef {{ timestamp: Timestamp, value: number } | { ts: Timestamp, value: number } | readonly [Timestamp, number]} SampleInput */

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {asserts value is Uint8Array}
 */
function assertBytes(value, name = 'input') {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError(`${name} must be a Uint8Array or Buffer`);
  }
}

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

/**
 * Validates a timestamp without converting safe integers to BigInt.
 *
 * @param {unknown} value
 * @returns {Timestamp}
 */
function validateTimestamp(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError('numeric timestamps must be safe integers');
    }
    return value;
  }
  if (typeof value !== 'bigint') {
    throw new TypeError('timestamp must be a safe integer or bigint');
  }
  if (BigInt.asIntN(64, value) !== value) {
    throw new RangeError('timestamp must fit in a signed 64-bit integer');
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {bigint}
 */
function normalizeTimestamp(value) {
  return BigInt(validateTimestamp(value));
}

/** @param {bigint} value @returns {bigint} */
function wrapInt64(value) {
  return BigInt.asIntN(64, value);
}

/**
 * @param {bigint} value
 * @param {boolean} useBigInt
 * @returns {Timestamp}
 */
function outputTimestamp(value, useBigInt) {
  return useBigInt ? value : Number(value);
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
function assertStreamConsumed(reader, kind) {
  if (reader.remainingBits >= 8) throw new RangeError(`trailing bytes after ${kind} stream`);
  while (reader.remainingBits > 0) {
    if (reader.readBit() !== 0) throw new RangeError(`${kind} stream has non-zero padding bits`);
  }
}

/**
 * @param {BitWriter} writer
 * @param {number} value Safe integer encoded as 64-bit two's complement.
 */
function writeSafeInt64(writer, value) {
  const high = Math.floor(value / 0x100000000);
  writer.writeBits(high >>> 0, 32).writeBits(value - high * 0x100000000, 32);
}

/**
 * @param {BitReader} reader
 * @returns {number} Signed 64-bit integer rounded identically to Number(bigint).
 */
function readSafeInt64(reader) {
  const high = reader.readBits(32);
  const low = reader.readBits(32);
  return (high >= 0x80000000 ? high - 0x100000000 : high) * 0x100000000 + low;
}

/**
 * @param {BitWriter} writer
 * @param {bigint} timestamp
 * @param {bigint | undefined} previous
 * @param {bigint | undefined} previousDelta
 */
function writeTimestamp(writer, timestamp, previous, previousDelta) {
  if (previous === undefined) {
    writer.writeBigIntBits(BigInt.asUintN(64, timestamp), 64);
    return 0n;
  }
  const delta = wrapInt64(timestamp - previous);
  if (previousDelta === undefined) {
    writer.writeBigIntBits(BigInt.asUintN(64, delta), 64);
    return delta;
  }

  const deltaOfDelta = wrapInt64(delta - previousDelta);
  if (deltaOfDelta === 0n) {
    writer.writeBit(0);
  } else if (deltaOfDelta >= -63n && deltaOfDelta <= 64n) {
    writer.writeBits(0b10, 2).writeBigIntBits(deltaOfDelta + 63n, 7);
  } else if (deltaOfDelta >= -255n && deltaOfDelta <= 256n) {
    writer.writeBits(0b110, 3).writeBigIntBits(deltaOfDelta + 255n, 9);
  } else if (deltaOfDelta >= -2047n && deltaOfDelta <= 2048n) {
    writer.writeBits(0b1110, 4).writeBigIntBits(deltaOfDelta + 2047n, 12);
  } else {
    writer.writeBits(0b1111, 4).writeBigIntBits(BigInt.asUintN(64, deltaOfDelta), 64);
  }
  return delta;
}

/**
 * @param {BitReader} reader
 * @param {number} count
 * @param {boolean} useBigInt
 * @returns {Timestamp[]}
 */
function readTimestamps(reader, count, useBigInt) {
  if (count === 0) {
    return [];
  }
  const minimumBits = count === 1 ? 64 : 128 + count - 2;
  if (reader.remainingBits < minimumBits) {
    throw new RangeError('truncated timestamp stream');
  }
  const timestamps = new Array(count);
  if (!useBigInt) {
    let timestamp = readSafeInt64(reader);
    timestamps[0] = timestamp;
    if (count === 1) return timestamps;

    const finishExact = (start, previousTimestamp, previousDelta) => {
      let bigTimestamp = wrapInt64(BigInt(previousTimestamp));
      let bigDelta = wrapInt64(BigInt(previousDelta));
      for (let position = start; position < count; position += 1) {
        let deltaOfDelta;
        if (reader.readBit() === 0) {
          deltaOfDelta = 0n;
        } else if (reader.readBit() === 0) {
          deltaOfDelta = reader.readBigIntBits(7) - 63n;
        } else if (reader.readBit() === 0) {
          deltaOfDelta = reader.readBigIntBits(9) - 255n;
        } else if (reader.readBit() === 0) {
          deltaOfDelta = reader.readBigIntBits(12) - 2047n;
        } else {
          deltaOfDelta = wrapInt64(reader.readBigIntBits(64));
        }
        bigDelta = wrapInt64(bigDelta + deltaOfDelta);
        bigTimestamp = wrapInt64(bigTimestamp + bigDelta);
        timestamps[position] = Number(bigTimestamp);
      }
      return timestamps;
    };

    let previousDelta = readSafeInt64(reader);
    const secondTimestamp = timestamp + previousDelta;
    if (!Number.isSafeInteger(previousDelta) || !Number.isSafeInteger(secondTimestamp)) {
      reader._position = 64;
      const exactDelta = wrapInt64(reader.readBigIntBits(64));
      timestamps[1] = Number(wrapInt64(BigInt(timestamps[0]) + exactDelta));
      return count === 2 ? timestamps : finishExact(2, timestamps[1], exactDelta);
    }
    timestamp = secondTimestamp;
    timestamps[1] = timestamp;
    for (let index = 2; index < count; index += 1) {
      const samplePosition = reader.position;
      let deltaOfDelta;
      if (reader.readBit() === 0) {
        deltaOfDelta = 0;
      } else if (reader.readBit() === 0) {
        deltaOfDelta = reader.readBits(7) - 63;
      } else if (reader.readBit() === 0) {
        deltaOfDelta = reader.readBits(9) - 255;
      } else if (reader.readBit() === 0) {
        deltaOfDelta = reader.readBits(12) - 2047;
      } else {
        deltaOfDelta = readSafeInt64(reader);
      }
      const nextDelta = previousDelta + deltaOfDelta;
      const nextTimestamp = timestamp + nextDelta;
      if (!Number.isSafeInteger(nextDelta) || !Number.isSafeInteger(nextTimestamp)) {
        reader._position = samplePosition;
        return finishExact(index, timestamps[index - 1], previousDelta);
      }
      previousDelta = nextDelta;
      timestamp = nextTimestamp;
      timestamps[index] = timestamp;
    }
    return timestamps;
  }

  let timestamp = wrapInt64(reader.readBigIntBits(64));
  timestamps[0] = timestamp;
  if (count === 1) {
    return timestamps;
  }

  let previousDelta = wrapInt64(reader.readBigIntBits(64));
  timestamp = wrapInt64(timestamp + previousDelta);
  timestamps[1] = timestamp;
  for (let index = 2; index < count; index += 1) {
    let deltaOfDelta;
    if (reader.readBit() === 0) {
      deltaOfDelta = 0n;
    } else if (reader.readBit() === 0) {
      deltaOfDelta = reader.readBigIntBits(7) - 63n;
    } else if (reader.readBit() === 0) {
      deltaOfDelta = reader.readBigIntBits(9) - 255n;
    } else if (reader.readBit() === 0) {
      deltaOfDelta = reader.readBigIntBits(12) - 2047n;
    } else {
      deltaOfDelta = wrapInt64(reader.readBigIntBits(64));
    }
    previousDelta = wrapInt64(previousDelta + deltaOfDelta);
    timestamp = wrapInt64(timestamp + previousDelta);
    timestamps[index] = timestamp;
  }
  return timestamps;
}

export class TimestampCodec {
  /** @param {Iterable<Timestamp>} [values=[]] */
  constructor(values = []) {
    this._writer = new BitWriter();
    this._count = 0;
    this._useBigInt = false;
    /** @type {bigint | undefined} */
    this._previous = undefined;
    /** @type {bigint | undefined} */
    this._previousDelta = undefined;
    /** @type {number | undefined} */
    this._previousNumber = undefined;
    /** @type {number | undefined} */
    this._previousDeltaNumber = undefined;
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

  /** @param {number} timestamp @returns {boolean} */
  _appendNumber(timestamp) {
    const writer = this._writer;
    if (this._count === 0) {
      writeSafeInt64(writer, timestamp);
      this._previousNumber = timestamp;
      this._previousDeltaNumber = undefined;
      return true;
    }
    if (this._previousNumber === undefined) return false;
    const delta = timestamp - this._previousNumber;
    if (!Number.isSafeInteger(delta)) return false;
    if (this._count === 1) {
      writeSafeInt64(writer, delta);
      this._previousDeltaNumber = delta;
      this._previousNumber = timestamp;
      return true;
    }
    if (this._previousDeltaNumber === undefined) return false;
    const deltaOfDelta = delta - this._previousDeltaNumber;
    if (!Number.isSafeInteger(deltaOfDelta)) return false;
    if (deltaOfDelta === 0) {
      writer.writeBit(0);
    } else if (deltaOfDelta >= -63 && deltaOfDelta <= 64) {
      writer.writeBits(0b10, 2).writeBits(deltaOfDelta + 63, 7);
    } else if (deltaOfDelta >= -255 && deltaOfDelta <= 256) {
      writer.writeBits(0b110, 3).writeBits(deltaOfDelta + 255, 9);
    } else if (deltaOfDelta >= -2047 && deltaOfDelta <= 2048) {
      writer.writeBits(0b1110, 4).writeBits(deltaOfDelta + 2047, 12);
    } else {
      writer.writeBits(0b1111, 4);
      writeSafeInt64(writer, deltaOfDelta);
    }
    this._previousDeltaNumber = delta;
    this._previousNumber = timestamp;
    return true;
  }

  /**
   * @param {Timestamp} value
   * @returns {TimestampCodec}
   */
  append(value) {
    if (this._count === 0xffffffff) {
      throw new RangeError('timestamp codec supports at most 2^32 - 1 values');
    }
    const validated = validateTimestamp(value);
    if (typeof validated === 'number' && !this._useBigInt && this._appendNumber(validated)) {
      this._previous = undefined;
      this._previousDelta = undefined;
      this._count += 1;
      return this;
    }
    const timestamp = BigInt(validated);
    if (typeof value === 'bigint') {
      this._useBigInt = true;
    }
    const previous = this._previousNumber === undefined ? this._previous : BigInt(this._previousNumber);
    const previousDelta = this._previousDeltaNumber === undefined
      ? this._previousDelta
      : BigInt(this._previousDeltaNumber);
    const delta = writeTimestamp(this._writer, timestamp, previous, previousDelta);
    if (this._count > 0) {
      const numericDelta = delta <= MAX_SAFE_BIGINT && delta >= -MAX_SAFE_BIGINT ? Number(delta) : undefined;
      this._previousDeltaNumber = numericDelta;
      this._previousDelta = numericDelta === undefined ? delta : undefined;
    }
    const numericTimestamp = timestamp <= MAX_SAFE_BIGINT && timestamp >= -MAX_SAFE_BIGINT
      ? Number(timestamp)
      : undefined;
    this._previousNumber = numericTimestamp;
    this._previous = numericTimestamp === undefined ? timestamp : undefined;
    this._count += 1;
    return this;
  }

  /**
   * Alias for append, useful for streaming encoder pipelines.
   *
   * @param {Timestamp} value
   * @returns {TimestampCodec}
   */
  encode(value) {
    return this.append(value);
  }

  /**
   * @param {Iterable<Timestamp>} values
   * @returns {TimestampCodec}
   */
  appendAll(values) {
    if (values == null || typeof values[Symbol.iterator] !== 'function') {
      throw new TypeError('timestamps must be iterable');
    }
    for (const value of values) {
      this.append(value);
    }
    return this;
  }

  /** @returns {Uint8Array} */
  toBuffer() {
    const payload = this._writer.toBuffer();
    const result = new Uint8Array(5 + payload.length);
    result[0] = this._useBigInt ? 1 : 0;
    new DataView(result.buffer).setUint32(1, this._count, false);
    result.set(payload, 5);
    return result;
  }

  /** @returns {Uint8Array} */
  finish() {
    return this.toBuffer();
  }

  /**
   * @param {Iterable<Timestamp>} values
   * @returns {Uint8Array}
   */
  static encode(values) {
    return new TimestampCodec(values).toBuffer();
  }

  /**
   * @param {Uint8Array} bytes
   * @returns {Timestamp[]}
   */
  static decode(bytes) {
    assertBytes(bytes, 'encoded timestamps');
    if (bytes.length < 5) {
      throw new RangeError('truncated timestamp stream');
    }
    if (bytes[0] !== 0 && bytes[0] !== 1) {
      throw new RangeError('invalid timestamp type flag');
    }
    const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1, false);
    const reader = new BitReader(bytes.subarray(5));
    const timestamps = readTimestamps(reader, count, bytes[0] === 1);
    assertStreamConsumed(reader, 'timestamp');
    if (bytes[0] === 0) {
      for (const timestamp of timestamps) {
        if (!Number.isSafeInteger(timestamp)) throw new RangeError('numeric timestamps must be safe integers');
      }
    }
    return timestamps;
  }
}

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
function readFloats(reader, count) {
  if (count === 0) {
    return [];
  }
  if (reader.remainingBits < 64 + count - 1) {
    throw new RangeError('truncated float stream');
  }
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
    if (this._count === 0xffffffff) {
      throw new RangeError('float codec supports at most 2^32 - 1 values');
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

export class GorillaChunkEncoder {
  constructor() {
    this._timestamps = new TimestampCodec();
    this._values = new FloatCodec();
    /** @type {bigint | undefined} */
    this._minTimestamp = undefined;
    /** @type {bigint | undefined} */
    this._maxTimestamp = undefined;
  }

  /** @returns {number} */
  get count() {
    return this._timestamps.count;
  }

  /** @returns {number} */
  get sampleCount() {
    return this.count;
  }

  /** @returns {number} */
  get size() {
    return this.count;
  }

  /** @returns {Timestamp | null} */
  get minTs() {
    return this._minTimestamp === undefined
      ? null
      : outputTimestamp(this._minTimestamp, this._timestamps._useBigInt);
  }

  /** @returns {Timestamp | null} */
  get maxTs() {
    return this._maxTimestamp === undefined
      ? null
      : outputTimestamp(this._maxTimestamp, this._timestamps._useBigInt);
  }

  /** @returns {Timestamp | null} */
  get minTimestamp() {
    return this.minTs;
  }

  /** @returns {Timestamp | null} */
  get maxTimestamp() {
    return this.maxTs;
  }

  /** @returns {number} */
  get rawByteSize() {
    return this.count * 16;
  }

  /** @returns {number} */
  get rawSize() {
    return this.rawByteSize;
  }

  /** @returns {number} */
  get compressedByteSize() {
    return this._timestamps._writer.byteLength + this._values._writer.byteLength;
  }

  /** @returns {number} */
  get compressedSize() {
    return this.compressedByteSize;
  }

  /** @returns {number} */
  get compressionRatio() {
    return this.compressedByteSize === 0 ? 1 : this.rawByteSize / this.compressedByteSize;
  }

  /** @returns {number} */
  get ratio() {
    return this.compressionRatio;
  }

  /**
   * @param {Timestamp | SampleInput} timestamp
   * @param {number} [value]
   * @returns {GorillaChunkEncoder}
   */
  append(timestamp, value) {
    let ts = timestamp;
    let val = value;
    if (Array.isArray(ts)) {
      if (ts.length !== 2) {
        throw new TypeError('sample pair must contain timestamp and value');
      }
      val = ts[1];
      ts = ts[0];
    } else if (typeof ts === 'object' && ts !== null) {
      const sample = /** @type {{ timestamp?: Timestamp, ts?: Timestamp, value?: number }} */ (ts);
      const sampleTimestamp = 'timestamp' in sample ? sample.timestamp : sample.ts;
      if (sampleTimestamp === undefined || !('value' in sample)) {
        throw new TypeError('sample object must contain timestamp and value');
      }
      val = sample.value;
      ts = sampleTimestamp;
    }
    const validated = validateTimestamp(ts);
    if (typeof val !== 'number') {
      throw new TypeError('sample value must be a number');
    }
    this._timestamps.append(ts);
    this._values.append(val);
    if (this._minTimestamp === undefined || validated < this._minTimestamp) {
      this._minTimestamp = BigInt(validated);
    }
    if (this._maxTimestamp === undefined || validated > this._maxTimestamp) {
      this._maxTimestamp = BigInt(validated);
    }
    return this;
  }

  /**
   * @param {Iterable<SampleInput>} samples
   * @returns {GorillaChunkEncoder}
   */
  appendAll(samples) {
    if (samples == null || typeof samples[Symbol.iterator] !== 'function') {
      throw new TypeError('samples must be iterable');
    }
    for (const sample of samples) {
      if (Array.isArray(sample)) {
        this.append(sample);
      } else if (typeof sample === 'object' && sample !== null) {
        this.append(sample);
      } else {
        throw new TypeError('each sample must be a pair or object');
      }
    }
    return this;
  }

  /** @returns {Uint8Array} An immutable snapshot independent of later appends. */
  snapshot() {
    const timestampBytes = this._timestamps._writer.toBuffer();
    const valueBytes = this._values._writer.toBuffer();
    const compressedByteSize = timestampBytes.length + valueBytes.length;
    const result = new Uint8Array(CHUNK_HEADER_BYTES + compressedByteSize + CHUNK_TRAILER_BYTES);
    result.set(CHUNK_MAGIC, 0);
    result[4] = CHUNK_VERSION;
    result[5] = this._timestamps._useBigInt ? 1 : 0;
    const view = new DataView(result.buffer);
    view.setUint16(6, CHUNK_HEADER_BYTES, false);
    view.setUint32(8, this.count, false);
    view.setBigInt64(16, this._minTimestamp ?? 0n, false);
    view.setBigInt64(24, this._maxTimestamp ?? 0n, false);
    view.setBigUint64(32, BigInt(this.rawByteSize), false);
    view.setBigUint64(40, BigInt(compressedByteSize), false);
    view.setFloat64(48, compressedByteSize === 0 ? 1 : this.rawByteSize / compressedByteSize, false);
    view.setUint32(56, timestampBytes.length, false);
    view.setUint32(60, valueBytes.length, false);
    result.set(timestampBytes, CHUNK_HEADER_BYTES);
    result.set(valueBytes, CHUNK_HEADER_BYTES + timestampBytes.length);
    view.setUint32(result.length - 4, crc32c(result.subarray(0, -4)), false);
    return result;
  }

  /** @returns {Uint8Array} */
  freeze() {
    return this.snapshot();
  }

  /** @returns {Uint8Array} */
  toBuffer() {
    return this.snapshot();
  }

  /**
   * @param {Iterable<SampleInput>} samples
   * @returns {Uint8Array}
   */
  static encode(samples) {
    return new GorillaChunkEncoder().appendAll(samples).snapshot();
  }
}

export class GorillaChunkDecoder {
  /** @param {Uint8Array} bytes */
  constructor(bytes) {
    assertBytes(bytes, 'encoded chunk');
    if (bytes.length < CHUNK_HEADER_BYTES + CHUNK_TRAILER_BYTES) {
      throw new RangeError('truncated Gorilla chunk');
    }
    for (let index = 0; index < CHUNK_MAGIC.length; index += 1) {
      if (bytes[index] !== CHUNK_MAGIC[index]) {
        throw new RangeError('invalid Gorilla chunk magic header');
      }
    }
    if (bytes[4] !== CHUNK_VERSION) {
      throw new RangeError(`unsupported Gorilla chunk version ${bytes[4]}`);
    }
    if (bytes[5] !== 0 && bytes[5] !== 1) {
      throw new RangeError('invalid Gorilla chunk timestamp flag');
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint16(6, false) !== CHUNK_HEADER_BYTES) {
      throw new RangeError('invalid Gorilla chunk header size');
    }
    this._count = view.getUint32(8, false);
    this._useBigInt = bytes[5] === 1;
    this._minTimestamp = view.getBigInt64(16, false);
    this._maxTimestamp = view.getBigInt64(24, false);
    this._rawByteSize = Number(view.getBigUint64(32, false));
    this._compressedByteSize = Number(view.getBigUint64(40, false));
    this._compressionRatio = view.getFloat64(48, false);
    this._timestampByteSize = view.getUint32(56, false);
    this._valueByteSize = view.getUint32(60, false);
    const expectedLength = CHUNK_HEADER_BYTES + this._compressedByteSize + CHUNK_TRAILER_BYTES;
    if (this._timestampByteSize + this._valueByteSize !== this._compressedByteSize
      || bytes.length !== expectedLength) {
      throw new RangeError('inconsistent Gorilla chunk lengths');
    }
    if (this._rawByteSize !== this._count * 16) {
      throw new RangeError('inconsistent Gorilla chunk raw size');
    }
    this._checksum = view.getUint32(bytes.length - 4, false);
    const actualChecksum = crc32c(bytes.subarray(0, bytes.length - 4));
    if (actualChecksum !== this._checksum) {
      throw new RangeError(`Gorilla chunk checksum mismatch: expected ${this._checksum}, got ${actualChecksum}`);
    }
    if (this._count === 0 && (this._minTimestamp !== 0n || this._maxTimestamp !== 0n)) {
      throw new RangeError('empty Gorilla chunk must have zero timestamp bounds');
    }
    if (this._count > 0 && this._minTimestamp > this._maxTimestamp) {
      throw new RangeError('invalid Gorilla chunk timestamp bounds');
    }

    this._bytes = bytes.slice();
    /** @type {{ timestamps: Timestamp[], values: number[] } | undefined} */
    this._decodedColumns = undefined;
    /** @type {Sample[] | undefined} */
    this._samples = undefined;
  }

  /** @returns {number} */
  get count() {
    return this._count;
  }

  /** @returns {number} */
  get sampleCount() {
    return this.count;
  }

  /** @returns {number} */
  get size() {
    return this.count;
  }

  /** @returns {Timestamp | null} */
  get minTs() {
    return this.count === 0 ? null : outputTimestamp(this._minTimestamp, this._useBigInt);
  }

  /** @returns {Timestamp | null} */
  get maxTs() {
    return this.count === 0 ? null : outputTimestamp(this._maxTimestamp, this._useBigInt);
  }

  /** @returns {Timestamp | null} */
  get minTimestamp() {
    return this.minTs;
  }

  /** @returns {Timestamp | null} */
  get maxTimestamp() {
    return this.maxTs;
  }

  /** @returns {number} */
  get rawByteSize() {
    return this._rawByteSize;
  }

  /** @returns {number} */
  get rawSize() {
    return this.rawByteSize;
  }

  /** @returns {number} */
  get compressedByteSize() {
    return this._compressedByteSize;
  }

  /** @returns {number} */
  get compressedSize() {
    return this.compressedByteSize;
  }

  /** @returns {number} */
  get serializedByteSize() {
    return this._bytes.length;
  }

  /** @returns {number} */
  get compressionRatio() {
    return this._compressionRatio;
  }

  /** @returns {number} */
  get ratio() {
    return this.compressionRatio;
  }

  /** @returns {number} */
  get checksum() {
    return this._checksum;
  }

  /** @returns {Uint8Array} */
  toBuffer() {
    return this._bytes.slice();
  }

  /** @returns {{ timestamps: Timestamp[], values: number[] }} */
  _decodeColumns() {
    if (this._decodedColumns !== undefined) return this._decodedColumns;
    const timestampStart = CHUNK_HEADER_BYTES;
    const valueStart = timestampStart + this._timestampByteSize;
    const valueEnd = valueStart + this._valueByteSize;
    const timestampReader = new BitReader(this._bytes.subarray(timestampStart, valueStart));
    const valueReader = new BitReader(this._bytes.subarray(valueStart, valueEnd));
    const timestamps = readTimestamps(timestampReader, this.count, this._useBigInt);
    const values = readFloats(valueReader, this.count);
    assertStreamConsumed(timestampReader, 'timestamp');
    assertStreamConsumed(valueReader, 'float');
    if (this.count > 0) {
      let actualMin = timestamps[0];
      let actualMax = actualMin;
      for (let index = 0; index < timestamps.length; index += 1) {
        const timestamp = timestamps[index];
        if (!this._useBigInt && !Number.isSafeInteger(timestamp)) {
          throw new RangeError('numeric timestamps must be safe integers');
        }
        if (timestamp < actualMin) actualMin = timestamp;
        if (timestamp > actualMax) actualMax = timestamp;
      }
      if (normalizeTimestamp(actualMin) !== this._minTimestamp || normalizeTimestamp(actualMax) !== this._maxTimestamp) {
        throw new RangeError('Gorilla chunk timestamp bounds do not match its samples');
      }
    }
    this._decodedColumns = { timestamps, values };
    return this._decodedColumns;
  }

  /** @returns {Sample[]} */
  _decodeSamples() {
    if (this._samples === undefined) {
      const { timestamps, values } = this._decodeColumns();
      this._samples = timestamps.map((timestamp, index) => ({ timestamp, value: values[index] }));
    }
    return this._samples;
  }

  /**
   * Decodes all samples, or one sample when an index is supplied.
   *
   * @param {number} [index]
   * @returns {Sample[] | Sample}
   */
  decode(index) {
    if (index !== undefined) {
      return this.get(index);
    }
    return this._decodeSamples().map((sample) => ({ ...sample }));
  }

  /**
   * @param {number} index
   * @returns {Sample}
   */
  get(index) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.count) {
      throw new RangeError('sample index is out of range');
    }
    return { ...this._decodeSamples()[index] };
  }

  /**
   * @param {number} index Supports negative indexes like Array.prototype.at.
   * @returns {Sample | undefined}
   */
  at(index) {
    if (!Number.isSafeInteger(index)) {
      throw new RangeError('sample index must be a safe integer');
    }
    const normalized = index < 0 ? this.count + index : index;
    return normalized < 0 || normalized >= this.count ? undefined : this.get(normalized);
  }

  /** @returns {Array<[Timestamp, number]>} */
  decodePairs() {
    return this._decodeSamples().map(({ timestamp, value }) => [timestamp, value]);
  }

  /**
   * @param {Timestamp | undefined} [minTs]
   * @param {Timestamp | undefined} [maxTs]
   * @param {{ inclusiveStart?: boolean, inclusiveEnd?: boolean }} [options={}]
   * @returns {Sample[]}
   */
  decodeRange(minTs = undefined, maxTs = undefined, options = {}) {
    if (typeof options !== 'object' || options === null) {
      throw new TypeError('range options must be an object');
    }
    const { inclusiveStart = true, inclusiveEnd = true } = options;
    if (typeof inclusiveStart !== 'boolean' || typeof inclusiveEnd !== 'boolean') {
      throw new TypeError('range inclusivity options must be booleans');
    }
    const minimum = minTs === undefined ? undefined : normalizeTimestamp(minTs);
    const maximum = maxTs === undefined ? undefined : normalizeTimestamp(maxTs);
    if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
      return [];
    }
    const { timestamps, values } = this._decodeColumns();
    const lower = this._useBigInt || minimum === undefined ? minimum : Number(minimum);
    const upper = this._useBigInt || maximum === undefined ? maximum : Number(maximum);
    const samples = [];
    for (let index = 0; index < timestamps.length; index += 1) {
      const timestamp = timestamps[index];
      if ((lower === undefined || (inclusiveStart ? timestamp >= lower : timestamp > lower))
        && (upper === undefined || (inclusiveEnd ? timestamp <= upper : timestamp < upper))) {
        samples.push({ timestamp, value: values[index] });
      }
    }
    return samples;
  }

  /**
   * @param {Timestamp | undefined} [minTs]
   * @param {Timestamp | undefined} [maxTs]
   * @param {{ inclusiveStart?: boolean, inclusiveEnd?: boolean }} [options={}]
   * @returns {Sample[]}
   */
  range(minTs = undefined, maxTs = undefined, options = {}) {
    return this.decodeRange(minTs, maxTs, options);
  }

  /** @returns {Iterator<Sample>} */
  [Symbol.iterator]() {
    return this.decode()[Symbol.iterator]();
  }

  /**
   * @param {Uint8Array} bytes
   * @returns {Sample[]}
   */
  static decode(bytes) {
    return /** @type {Sample[]} */ (new GorillaChunkDecoder(bytes).decode());
  }
}

/**
 * @param {unknown} value
 * @param {bigint} [maximum]
 * @returns {bigint}
 */
function normalizeUnsigned(value, maximum = undefined) {
  let normalized;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError('unsigned integer must be a non-negative safe integer');
    }
    normalized = BigInt(value);
  } else if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new RangeError('unsigned integer must be non-negative');
    }
    normalized = value;
  } else {
    throw new TypeError('unsigned integer must be a number or bigint');
  }
  if (maximum !== undefined && normalized > maximum) {
    throw new RangeError('unsigned integer exceeds the configured maximum');
  }
  return normalized;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ value: bigint, offset: number }}
 */
function readVarintBigInt(bytes, offset) {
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
      return { value, offset: position };
    }
    shift += 7n;
  }
  throw new RangeError('truncated varint');
}

/** @param {bigint} value @returns {number | bigint} */
function outputUnsigned(value) {
  return value <= MAX_SAFE_BIGINT ? Number(value) : value;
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
      const mask = (1n << BigInt(mode.width)) - 1n;
      const take = Math.min(mode.count, count - outputOffset);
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
export const GORILLA_CHUNK_MAGIC = Uint8Array.from(CHUNK_MAGIC);
export const GORILLA_CHUNK_HEADER_BYTES = CHUNK_HEADER_BYTES;
