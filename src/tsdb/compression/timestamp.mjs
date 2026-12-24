// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import {
  assertStreamConsumed,
  BitReader,
  BitWriter,
  readSafeInt64,
  writeSafeInt64,
} from './bit-stream.mjs';
import {
  assertBytes,
  MAX_DECODED_VALUES,
  MAX_SAFE_BIGINT,
  validateDecodedCount,
  validateTimestamp,
  wrapInt64,
} from './shared.mjs';

/** @typedef {import('./shared.mjs').Timestamp} Timestamp */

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
export function readTimestamps(reader, count, useBigInt) {
  if (count === 0) {
    return [];
  }
  const minimumBits = count === 1 ? 64 : 128 + count - 2;
  if (reader.remainingBits < minimumBits) {
    throw new RangeError('truncated timestamp stream');
  }
  validateDecodedCount(count, 'timestamp value count');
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
    if (this._count === MAX_DECODED_VALUES) {
      throw new RangeError('timestamp value count exceeds the decoded value limit');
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
