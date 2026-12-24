// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { crc32c } from '../../storage/crc32.mjs';
import { assertStreamConsumed, BitReader } from './bit-stream.mjs';
import { FloatCodec, readFloats } from './float.mjs';
import {
  assertBytes,
  normalizeTimestamp,
  outputTimestamp,
  validateDecodedCount,
  validateTimestamp,
} from './shared.mjs';
import { readTimestamps, TimestampCodec } from './timestamp.mjs';

/** @typedef {import('./shared.mjs').Timestamp} Timestamp */
/** @typedef {import('./shared.mjs').Sample} Sample */
/** @typedef {import('./shared.mjs').SampleInput} SampleInput */

const CHUNK_MAGIC = Object.freeze([0x41, 0x47, 0x52, 0x31]);
const CHUNK_VERSION = 1;
const CHUNK_HEADER_BYTES = 64;
const CHUNK_TRAILER_BYTES = 4;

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
    validateDecodedCount(this._count, 'Gorilla sample count');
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
    const bigIntBounds = this._useBigInt || typeof minTs === 'bigint' || typeof maxTs === 'bigint';
    const lower = bigIntBounds || minimum === undefined ? minimum : Number(minimum);
    const upper = bigIntBounds || maximum === undefined ? maximum : Number(maximum);
    const samples = [];
    for (let index = 0; index < timestamps.length; index += 1) {
      const timestamp = bigIntBounds ? BigInt(timestamps[index]) : timestamps[index];
      if ((lower === undefined || (inclusiveStart ? timestamp >= lower : timestamp > lower))
        && (upper === undefined || (inclusiveEnd ? timestamp <= upper : timestamp < upper))) {
        samples.push({ timestamp: timestamps[index], value: values[index] });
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

export const GORILLA_CHUNK_MAGIC = Uint8Array.from(CHUNK_MAGIC);
export const GORILLA_CHUNK_HEADER_BYTES = CHUNK_HEADER_BYTES;
