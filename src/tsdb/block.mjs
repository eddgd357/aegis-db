// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import { crc32c } from '../storage/crc32.mjs';
import { GorillaChunkDecoder, GorillaChunkEncoder } from './compression.mjs';
import {
  InvertedIndex,
  canonicalSeriesKey,
  normalizeLabelSet,
} from './index.mjs';

const INDEX_MAGIC = Object.freeze([0x41, 0x47, 0x54, 0x42]);
const INDEX_VERSION = 1;
const INDEX_HEADER_BYTES = 16;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** @typedef {{ timestamp: number, value: number }} Sample */
/** @typedef {{ labels: Record<string, string>, samples: Sample[] }} Series */
/** @typedef {{ id: string, minTime: number, maxTime: number, numSeries: number, numSamples: number, compactionLevel: number, resolutionMs: number, createdAt: number, parents: string[] }} BlockMetadata */

/** @param {unknown} value @param {string} name @returns {number} */
function safeInteger(value, name) {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe integer`);
  return value;
}

/** @param {unknown} value @returns {number} */
function finiteSampleValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError('decoded sample value must be a finite number');
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function nonNegativeInteger(value, name) {
  safeInteger(value, name);
  if (value < 0) throw new RangeError(`${name} must be non-negative`);
  return value;
}

/** @param {Sample[]} samples @param {number} timestamp @param {boolean} includeEqual @returns {number} */
function timestampBoundary(samples, timestamp, includeEqual) {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (samples[middle].timestamp < timestamp || (includeEqual && samples[middle].timestamp === timestamp)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/** @param {unknown} value @param {string} name @returns {string} */
function blockId(value, name) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9-]+$/u.test(value)) {
    throw new TypeError(`${name} must contain only letters, digits, and hyphens`);
  }
  return value;
}

/** @param {unknown} samples @returns {Sample[]} */
function normalizeSamples(samples) {
  if (samples == null || typeof samples[Symbol.iterator] !== 'function') {
    throw new TypeError('series samples must be iterable');
  }
  const byTimestamp = new Map();
  for (const input of samples) {
    if (input === null || typeof input !== 'object') {
      throw new TypeError('each sample must be an object');
    }
    const timestamp = input.timestamp ?? input.ts;
    safeInteger(timestamp, 'sample timestamp');
    if (typeof input.value !== 'number' || !Number.isFinite(input.value)) {
      throw new TypeError('sample value must be a finite number');
    }
    byTimestamp.set(timestamp, { timestamp, value: input.value });
  }
  return Array.from(byTimestamp.values()).sort((left, right) => left.timestamp - right.timestamp);
}

/** @param {Iterable<Series>} input @returns {Series[]} */
function normalizeSeries(input) {
  if (input == null || typeof input[Symbol.iterator] !== 'function') {
    throw new TypeError('block series must be iterable');
  }
  const byKey = new Map();
  for (const series of input) {
    if (series === null || typeof series !== 'object') throw new TypeError('each series must be an object');
    const labels = normalizeLabelSet(series.labels);
    const key = canonicalSeriesKey(labels);
    const samples = normalizeSamples(series.samples);
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, { labels, samples });
    } else {
      const merged = new Map(existing.samples.map((sample) => [sample.timestamp, sample]));
      for (const sample of samples) merged.set(sample.timestamp, sample);
      existing.samples = Array.from(merged.values()).sort((left, right) => left.timestamp - right.timestamp);
    }
  }
  return Array.from(byKey.values())
    .filter((series) => series.samples.length > 0)
    .sort((left, right) => canonicalSeriesKey(left.labels).localeCompare(canonicalSeriesKey(right.labels)));
}

/** @param {Uint8Array[]} chunks @returns {Uint8Array} */
function concatenate(chunks) {
  const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/** @param {Record<string, PostingListLike>} postings @returns {Record<string, Record<string, number[]>>} */
function serializeInverted(postings) {
  const inverted = Object.create(null);
  for (const [postingKey, posting] of postings) {
    const [name, value] = JSON.parse(postingKey);
    inverted[name] ??= Object.create(null);
    inverted[name][value] = posting.toArray();
  }
  return inverted;
}

/** @typedef {{ toArray(): number[] }} PostingListLike */

/** @param {string} path @returns {Promise<void>} */
async function syncDirectory(path) {
  let handle;
  try {
    handle = await fs.open(path, 'r');
    await handle.sync();
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EINVAL' && error?.code !== 'EISDIR') throw error;
  } finally {
    await handle?.close();
  }
}

/** @param {string} path @param {Uint8Array | string} data @returns {Promise<void>} */
async function writeSynced(path, data) {
  const handle = await fs.open(path, 'wx');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** @param {Uint8Array} bytes @returns {Record<string, any>} */
function decodeIndex(bytes) {
  if (bytes.length < INDEX_HEADER_BYTES + 4) throw new RangeError('truncated TSDB block index');
  for (let index = 0; index < INDEX_MAGIC.length; index += 1) {
    if (bytes[index] !== INDEX_MAGIC[index]) throw new RangeError('invalid TSDB block index magic');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[4] !== INDEX_VERSION) throw new RangeError(`unsupported TSDB block index version ${bytes[4]}`);
  if (bytes[5] !== 0 || view.getUint16(6, false) !== INDEX_HEADER_BYTES) {
    throw new RangeError('invalid TSDB block index flags or header size');
  }
  const payloadLength = view.getUint32(8, false);
  if (bytes.length !== INDEX_HEADER_BYTES + payloadLength + 4) {
    throw new RangeError('TSDB block index length mismatch');
  }
  const expected = view.getUint32(bytes.length - 4, false);
  const actual = crc32c(bytes.subarray(0, -4));
  if (expected !== actual) throw new RangeError(`TSDB block index checksum mismatch: expected ${expected}, got ${actual}`);
  const payload = JSON.parse(textDecoder.decode(bytes.subarray(INDEX_HEADER_BYTES, -4)));
  if (!Array.isArray(payload.series) || typeof payload.inverted !== 'object' || payload.inverted === null) {
    throw new RangeError('invalid TSDB block index payload');
  }
  return payload;
}

/** @param {Record<string, any>} metadata @returns {BlockMetadata} */
function validateMetadata(metadata) {
  blockId(metadata.id, 'block id');
  safeInteger(metadata.minTime, 'block minTime');
  safeInteger(metadata.maxTime, 'block maxTime');
  if (metadata.minTime > metadata.maxTime) throw new RangeError('block minTime exceeds maxTime');
  nonNegativeInteger(metadata.numSeries, 'block numSeries');
  nonNegativeInteger(metadata.numSamples, 'block numSamples');
  nonNegativeInteger(metadata.compactionLevel, 'block compactionLevel');
  nonNegativeInteger(metadata.resolutionMs, 'block resolutionMs');
  nonNegativeInteger(metadata.createdAt, 'block createdAt');
  if (!Array.isArray(metadata.parents)) throw new TypeError('block parents must be an array of strings');
  for (const parent of metadata.parents) blockId(parent, 'block parent id');
  if (new Set(metadata.parents).size !== metadata.parents.length || metadata.parents.includes(metadata.id)) {
    throw new RangeError('block parents must be unique and must not include the block itself');
  }
  return {
    id: metadata.id,
    minTime: metadata.minTime,
    maxTime: metadata.maxTime,
    numSeries: metadata.numSeries,
    numSamples: metadata.numSamples,
    compactionLevel: metadata.compactionLevel,
    resolutionMs: metadata.resolutionMs,
    createdAt: metadata.createdAt,
    parents: [...metadata.parents],
  };
}

export class PersistentBlock {
  /**
   * @param {string} directory
   * @param {BlockMetadata} metadata
   * @param {Series[]} series
   * @param {InvertedIndex} index
   * @param {string[]} idToKey
   */
  constructor(directory, metadata, series, index, idToKey) {
    this.directory = directory;
    this.meta = Object.freeze({ ...metadata, parents: Object.freeze([...metadata.parents]) });
    this._series = new Map(series.map((entry) => [canonicalSeriesKey(entry.labels), {
      labels: { ...entry.labels },
      samples: entry.samples.map((sample) => ({ ...sample })),
    }]));
    this._index = index;
    this._idToKey = [...idToKey];
  }

  /** @returns {string} */
  get id() { return this.meta.id; }
  /** @returns {number} */
  get minTime() { return this.meta.minTime; }
  /** @returns {number} */
  get maxTime() { return this.meta.maxTime; }
  /** @returns {number} */
  get numSeries() { return this.meta.numSeries; }
  /** @returns {number} */
  get numSamples() { return this.meta.numSamples; }
  /** @returns {number} */
  get compactionLevel() { return this.meta.compactionLevel; }
  /** @returns {number} */
  get resolutionMs() { return this.meta.resolutionMs; }
  /** @returns {number} */
  get createdAt() { return this.meta.createdAt; }
  /** @returns {string[]} */
  get parents() { return [...this.meta.parents]; }
  /** @returns {InvertedIndex} */
  get index() { return this._index; }

  /**
   * @param {string} parentDirectory
   * @param {Iterable<Series>} input
   * @param {Partial<BlockMetadata>} [options={}]
   * @returns {Promise<PersistentBlock>}
   */
  static async create(parentDirectory, input, options = {}) {
    if (typeof parentDirectory !== 'string' || parentDirectory.length === 0) {
      throw new TypeError('block parent directory must be a non-empty string');
    }
    const series = normalizeSeries(input);
    if (series.length === 0) throw new RangeError('cannot create an empty persistent block');
    const id = options.id === undefined ? randomUUID().replaceAll('-', '') : blockId(options.id, 'block id');
    let minTime = Number.POSITIVE_INFINITY;
    let maxTime = Number.NEGATIVE_INFINITY;
    for (const entry of series) {
      minTime = Math.min(minTime, entry.samples[0].timestamp);
      maxTime = Math.max(maxTime, entry.samples.at(-1).timestamp);
    }
    const metadata = validateMetadata({
      id,
      minTime,
      maxTime,
      numSeries: series.length,
      numSamples: series.reduce((total, entry) => total + entry.samples.length, 0),
      compactionLevel: options.compactionLevel ?? 0,
      resolutionMs: options.resolutionMs ?? 0,
      createdAt: options.createdAt ?? Date.now(),
      parents: options.parents ?? [],
    });

    const index = new InvertedIndex();
    const chunkParts = [];
    const chunkTable = [];
    const idToKey = [];
    let offset = 0;
    for (const entry of series) {
      const seriesId = index.getOrCreateSeries(entry.labels);
      const key = canonicalSeriesKey(entry.labels);
      idToKey[seriesId] = key;
      const encoder = new GorillaChunkEncoder();
      encoder.appendAll(entry.samples);
      const bytes = encoder.snapshot();
      chunkParts.push(bytes);
      chunkTable.push({ id: seriesId, labels: entry.labels, offset, length: bytes.length });
      offset += bytes.length;
    }
    const chunks = concatenate(chunkParts);
    const payload = textEncoder.encode(JSON.stringify({
      series: chunkTable,
      inverted: serializeInverted(index.postings),
    }));
    const indexBytes = new Uint8Array(INDEX_HEADER_BYTES + payload.length + 4);
    indexBytes.set(INDEX_MAGIC, 0);
    indexBytes[4] = INDEX_VERSION;
    const indexView = new DataView(indexBytes.buffer);
    indexView.setUint16(6, INDEX_HEADER_BYTES, false);
    indexView.setUint32(8, payload.length, false);
    indexView.setUint32(12, crc32c(chunks), false);
    indexBytes.set(payload, INDEX_HEADER_BYTES);
    indexView.setUint32(indexBytes.length - 4, crc32c(indexBytes.subarray(0, -4)), false);

    await fs.mkdir(parentDirectory, { recursive: true });
    const directory = join(parentDirectory, `block-${id}`);
    const temporary = join(parentDirectory, `.block-${id}-${randomUUID()}.tmp`);
    await fs.mkdir(temporary);
    try {
      await writeSynced(join(temporary, 'chunks.bin'), chunks);
      await writeSynced(join(temporary, 'index.bin'), indexBytes);
      await writeSynced(join(temporary, 'meta.json'), `${JSON.stringify(metadata, null, 2)}\n`);
      await syncDirectory(temporary);
      await fs.rename(temporary, directory);
      await syncDirectory(parentDirectory);
    } catch (error) {
      await fs.rm(temporary, { recursive: true, force: true });
      throw error;
    }
    return new PersistentBlock(directory, metadata, series, index, idToKey);
  }

  /** @param {string} directory @returns {Promise<PersistentBlock>} */
  static async open(directory) {
    if (typeof directory !== 'string' || directory.length === 0) {
      throw new TypeError('block directory must be a non-empty string');
    }
    const [metadataBytes, indexBytes, chunks] = await Promise.all([
      fs.readFile(join(directory, 'meta.json')),
      fs.readFile(join(directory, 'index.bin')),
      fs.readFile(join(directory, 'chunks.bin')),
    ]);
    const metadata = validateMetadata(JSON.parse(metadataBytes.toString('utf8')));
    const payload = decodeIndex(indexBytes);
    const indexView = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
    const expectedChunksCrc = indexView.getUint32(12, false);
    const actualChunksCrc = crc32c(chunks);
    if (expectedChunksCrc !== actualChunksCrc) {
      throw new RangeError(`TSDB chunks checksum mismatch: expected ${expectedChunksCrc}, got ${actualChunksCrc}`);
    }

    const index = new InvertedIndex();
    const idToKey = [];
    const series = [];
    for (const entry of payload.series) {
      if (!Number.isInteger(entry.id) || entry.id !== series.length
        || !Number.isSafeInteger(entry.offset) || !Number.isSafeInteger(entry.length)
        || entry.offset < 0 || entry.length < 0 || entry.offset + entry.length > chunks.length) {
        throw new RangeError('invalid TSDB series chunk table');
      }
      const labels = normalizeLabelSet(entry.labels);
      const id = index.getOrCreateSeries(labels);
      if (id !== entry.id) throw new RangeError('non-contiguous TSDB series IDs');
      const key = canonicalSeriesKey(labels);
      idToKey[id] = key;
      const bytes = chunks.subarray(entry.offset, entry.offset + entry.length);
      const decoder = new GorillaChunkDecoder(bytes);
      const samples = decoder.decode().map((sample) => ({
        timestamp: safeInteger(sample.timestamp, 'decoded sample timestamp'),
        value: finiteSampleValue(sample.value),
      }));
      series.push({ labels, samples });
    }
    const normalized = normalizeSeries(series);
    let actualMinTime = Number.POSITIVE_INFINITY;
    let actualMaxTime = Number.NEGATIVE_INFINITY;
    for (const entry of normalized) {
      actualMinTime = Math.min(actualMinTime, entry.samples[0].timestamp);
      actualMaxTime = Math.max(actualMaxTime, entry.samples.at(-1).timestamp);
    }
    if (normalized.length !== metadata.numSeries
      || normalized.reduce((total, entry) => total + entry.samples.length, 0) !== metadata.numSamples
      || actualMinTime !== metadata.minTime
      || actualMaxTime !== metadata.maxTime) {
      throw new RangeError('TSDB block metadata does not match its chunks');
    }
    return new PersistentBlock(directory, metadata, normalized, index, idToKey);
  }

  /** @param {string} directory @returns {Promise<PersistentBlock>} */
  static load(directory) { return PersistentBlock.open(directory); }

  /** @returns {Series[]} */
  allSeries() {
    return Array.from(this._series.values(), (entry) => ({
      labels: { ...entry.labels },
      samples: entry.samples.map((sample) => ({ ...sample })),
    }));
  }

  /**
   * @param {Iterable<unknown>} matchers
   * @param {number} startTs
   * @param {number} endTs
   * @returns {Series[]}
   */
  queryRange(matchers, startTs, endTs) {
    safeInteger(startTs, 'query start timestamp');
    safeInteger(endTs, 'query end timestamp');
    if (startTs > endTs) return [];
    const result = [];
    for (const id of this._index.findSeries(matchers)) {
      const entry = this._series.get(this._idToKey[id]);
      const start = timestampBoundary(entry.samples, startTs, false);
      const end = timestampBoundary(entry.samples, endTs, true);
      if (start < end) {
        result.push({ labels: { ...entry.labels }, samples: entry.samples.slice(start, end).map((sample) => ({ ...sample })) });
      }
    }
    return result;
  }

  /**
   * @param {Iterable<unknown>} matchers
   * @param {number} ts
   * @param {number} lookbackMs
   * @param {(key: string, timestamp: number) => boolean} [isVisible]
   * @returns {Series[]}
   */
  queryInstant(matchers, ts, lookbackMs, isVisible = () => true) {
    safeInteger(ts, 'instant timestamp');
    nonNegativeInteger(lookbackMs, 'lookbackMs');
    safeInteger(ts - lookbackMs, 'lookback start timestamp');
    if (typeof isVisible !== 'function') throw new TypeError('isVisible must be a function');
    const result = [];
    for (const id of this._index.findSeries(matchers)) {
      const entry = this._series.get(this._idToKey[id]);
      const end = timestampBoundary(entry.samples, ts, true);
      for (let index = end - 1; index >= 0; index -= 1) {
        const sample = entry.samples[index];
        if (sample.timestamp < ts - lookbackMs) break;
        if (isVisible(this._idToKey[id], sample.timestamp)) {
          result.push({ labels: { ...entry.labels }, samples: [{ ...sample }] });
          break;
        }
      }
    }
    return result;
  }

  /** @returns {BlockMetadata} */
  toJSON() { return { ...this.meta, parents: [...this.meta.parents] }; }
}

export { PersistentBlock as Block };
