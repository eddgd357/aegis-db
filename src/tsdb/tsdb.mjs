// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import { crc32c } from '../storage/crc32.mjs';
import { PersistentBlock } from './block.mjs';
import { GorillaChunkEncoder } from './compression.mjs';
import {
  InvertedIndex,
  canonicalSeriesKey,
  normalizeLabelSet,
} from './index.mjs';

const DEFAULT_BLOCK_DURATION_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MAX_HEAD_SAMPLES = 100_000;
const DEFAULT_LOOKBACK_MS = 5 * 60 * 1000;
const MAX_WAL_FRAME_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_WAL_FILE_BYTES = 256 * 1024 * 1024;
const ROLLUP_FUNCTIONS = Object.freeze(['avg', 'min', 'max', 'sum', 'count']);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** @typedef {{ timestamp: number, value: number }} Sample */
/** @typedef {{ labels: Record<string, string>, timestamp: number, value: number }} HeadSample */
/** @typedef {{ labels: Record<string, string>, samples: Sample[] }} Series */
/** @typedef {{ key: string, startTs: number, endTs: number }} Tombstone */

/** @param {unknown} value @param {string} name @returns {number} */
function safeInteger(value, name) {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe integer`);
  return value;
}

/** @param {unknown} value @param {string} name @param {boolean} [positive=false] @returns {number} */
function nonNegativeInteger(value, name, positive = false) {
  safeInteger(value, name);
  if (value < (positive ? 1 : 0)) throw new RangeError(`${name} must be ${positive ? 'positive' : 'non-negative'}`);
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function duration(value, name) {
  if (value === Number.POSITIVE_INFINITY) return value;
  return nonNegativeInteger(value, name, true);
}

/** @param {unknown} value @param {string} name @returns {object} */
function objectOption(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value;
}

/** @param {unknown} value @returns {number} */
function sampleValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('sample value must be a finite number');
  }
  return value;
}

/** @param {Record<string, string>} labels @returns {string} */
function legacySeriesKey(labels) {
  return Object.keys(labels).sort()
    .map((name) => `${name}=${JSON.stringify(labels[name])}`)
    .join(',');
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

/** @param {unknown} input @returns {HeadSample} */
function normalizeHeadSample(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('head sample must be an object');
  }
  return {
    labels: normalizeLabelSet(input.labels),
    timestamp: safeInteger(input.timestamp ?? input.ts, 'sample timestamp'),
    value: sampleValue(input.value),
  };
}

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

/** @param {string} path @param {string} data @returns {Promise<void>} */
async function atomicWrite(path, data) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await fs.open(temporary, 'wx');
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, path);
    await syncDirectory(join(path, '..'));
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** @param {unknown} record @returns {Uint8Array} */
function encodeWalPayload(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new TypeError('TSDB WAL record must be an object');
  }
  const json = JSON.stringify(record);
  if (typeof json !== 'string' || !json.startsWith('{')) {
    throw new TypeError('TSDB WAL record must serialize to an object');
  }
  const payload = textEncoder.encode(json);
  if (payload.length > MAX_WAL_FRAME_BYTES) throw new RangeError('TSDB WAL record exceeds the frame size limit');
  return payload;
}

/** @param {unknown} record @returns {Uint8Array} */
function encodeWalFrame(record) {
  const payload = encodeWalPayload(record);
  const frame = new Uint8Array(8 + payload.length);
  writeWalFrame(frame, 0, payload);
  return frame;
}

/** @param {Uint8Array} target @param {number} offset @param {Uint8Array} payload */
function writeWalFrame(target, offset, payload) {
  const view = new DataView(target.buffer, target.byteOffset + offset, 8);
  view.setUint32(0, payload.length, false);
  view.setUint32(4, crc32c(payload), false);
  target.set(payload, offset + 8);
}

/** @param {Uint8Array} bytes @returns {{ records: any[], validBytes: number, discardedBytes: number }} */
function decodeWal(bytes) {
  const records = [];
  let offset = 0;
  while (offset < bytes.length) {
    if (bytes.length - offset < 8) break;
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
    const length = view.getUint32(0, false);
    if (length > MAX_WAL_FRAME_BYTES || length > bytes.length - offset - 8) break;
    const payload = bytes.subarray(offset + 8, offset + 8 + length);
    if (crc32c(payload) !== view.getUint32(4, false)) break;
    try {
      const record = JSON.parse(textDecoder.decode(payload));
      if (record === null || typeof record !== 'object') break;
      records.push(record);
    } catch {
      break;
    }
    offset += 8 + length;
  }
  return { records, validBytes: offset, discardedBytes: bytes.length - offset };
}

export class TSDBWAL {
  /** @param {string} path @param {{ syncOnWrite?: boolean, maxFileSize?: number }} [options={}] */
  constructor(path, options = {}) {
    if (typeof path !== 'string' || path.length === 0) throw new TypeError('WAL path must be non-empty');
    objectOption(options, 'TSDB WAL options');
    this.path = path;
    this.syncOnWrite = options.syncOnWrite ?? true;
    if (typeof this.syncOnWrite !== 'boolean') throw new TypeError('syncOnWrite must be boolean');
    this.maxFileSize = options.maxFileSize ?? DEFAULT_MAX_WAL_FILE_BYTES;
    nonNegativeInteger(this.maxFileSize, 'maxFileSize', true);
    this._handle = null;
    this._opened = false;
    this._queue = Promise.resolve();
    this._rollbackError = null;
    this.recoveredRecords = 0;
    this.discardedBytes = 0;
  }

  open() {
    return this._enqueue(() => this._open());
  }

  async _open() {
    if (this._handle !== null) {
      if (this._opened) return this;
      await this._handle.close();
      this._handle = null;
    }
    let recovered = { records: [], validBytes: 0, discardedBytes: 0 };
    let handle;
    try {
      handle = await fs.open(this.path, 'r+');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (handle !== undefined) {
      this._handle = handle;
      const stat = await handle.stat();
      if (stat.size > this.maxFileSize) throw new RangeError('TSDB WAL exceeds the configured file size limit');
      let bytes = new Uint8Array(Math.min(stat.size, this.maxFileSize) + 1);
      let offset = 0;
      while (offset <= this.maxFileSize) {
        if (offset === bytes.length) {
          const capacity = Math.min(this.maxFileSize + 1, Math.max(64, bytes.length * 2));
          if (capacity === bytes.length) break;
          const expanded = new Uint8Array(capacity);
          expanded.set(bytes);
          bytes = expanded;
        }
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset > this.maxFileSize) throw new RangeError('TSDB WAL exceeds the configured file size limit');
      recovered = decodeWal(bytes.subarray(0, offset));
      if (recovered.discardedBytes > 0) {
        await handle.truncate(recovered.validBytes);
        await handle.sync();
      }
      await handle.close();
      this._handle = null;
    }
    this._handle = await fs.open(this.path, 'a');
    this._opened = true;
    this._rollbackError = null;
    this.recoveredRecords = recovered.records.length;
    this.discardedBytes = recovered.discardedBytes;
    this.records = recovered.records;
    return this;
  }

  /** @template T @param {() => Promise<T>} operation @returns {Promise<T>} */
  _enqueue(operation) {
    const result = this._queue.then(operation, operation);
    this._queue = result.then(() => undefined, () => undefined);
    return result;
  }

  /** @param {Uint8Array} bytes @returns {Promise<void>} */
  async _write(bytes) {
    if (this._handle === null || !this._opened) throw new Error('TSDB WAL is not open');
    if (this._rollbackError !== null) {
      throw new Error('TSDB WAL is poisoned by a failed append rollback', { cause: this._rollbackError });
    }
    if (bytes.length === 0) return;
    const handle = this._handle;
    const { size } = await handle.stat();
    if (size + bytes.length > this.maxFileSize) {
      throw new RangeError('TSDB WAL append exceeds the configured file size limit');
    }
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
        if (bytesWritten === 0) throw new Error('TSDB WAL write made no progress');
        offset += bytesWritten;
      }
      if (this.syncOnWrite) await handle.sync();
    } catch (error) {
      try {
        await fs.truncate(this.path, size);
        await handle.sync();
      } catch (rollbackError) {
        this._rollbackError = rollbackError;
        throw new AggregateError([error, rollbackError], 'TSDB WAL append and rollback both failed', { cause: error });
      }
      throw error;
    }
  }

  /** @param {unknown} record @returns {Promise<void>} */
  append(record) {
    const frame = encodeWalFrame(record);
    return this._enqueue(() => this._write(frame));
  }

  /** @param {Iterable<unknown>} records @returns {Promise<void>} */
  appendBatch(records) {
    if (records == null || typeof records[Symbol.iterator] !== 'function') {
      throw new TypeError('WAL records must be iterable');
    }
    const payloads = [];
    let total = 0;
    for (const record of records) {
      const payload = encodeWalPayload(record);
      payloads.push(payload);
      total += 8 + payload.length;
      if (!Number.isSafeInteger(total) || total > this.maxFileSize) {
        throw new RangeError('TSDB WAL batch exceeds the configured file size limit');
      }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const payload of payloads) {
      writeWalFrame(bytes, offset, payload);
      offset += 8 + payload.length;
    }
    return this._enqueue(() => this._write(bytes));
  }

  async sync() {
    return this._enqueue(async () => {
      if (this._handle === null || !this._opened) throw new Error('TSDB WAL is not open');
      await this._handle.sync();
    });
  }

  async reset() {
    return this._enqueue(async () => {
      if (this._handle === null) throw new Error('TSDB WAL is not open');
      const previous = this._handle;
      let truncated = false;
      try {
        await previous.close();
        this._handle = null;
        this._opened = false;
        const handle = await fs.open(this.path, 'w');
        this._handle = handle;
        truncated = true;
        await handle.sync();
        await handle.close();
        this._handle = null;
        this._handle = await fs.open(this.path, 'a');
        this._opened = true;
        this._rollbackError = null;
        this.records = [];
      } catch (error) {
        if (truncated) error.tsdbWalTruncated = true;
        throw error;
      }
    });
  }

  async close() {
    return this._enqueue(async () => {
      if (this._handle === null) {
        this._opened = false;
        return;
      }
      const handle = this._handle;
      let firstError = null;
      try {
        await handle.sync();
      } catch (error) {
        firstError = error;
      }
      try {
        await handle.close();
        this._handle = null;
        this._opened = false;
      } catch (error) {
        firstError ??= error;
      }
      if (firstError !== null) throw firstError;
    });
  }
}

export class HeadBlock {
  /**
   * @param {{ outOfOrderWindowMs?: number, blockDurationMs?: number, maxSamples?: number, wal?: TSDBWAL | null }} [options={}]
   */
  constructor(options = {}) {
    this.outOfOrderWindowMs = options.outOfOrderWindowMs ?? DEFAULT_BLOCK_DURATION_MS;
    nonNegativeInteger(this.outOfOrderWindowMs, 'outOfOrderWindowMs');
    this.blockDurationMs = options.blockDurationMs ?? DEFAULT_BLOCK_DURATION_MS;
    nonNegativeInteger(this.blockDurationMs, 'blockDurationMs', true);
    this.maxSamples = options.maxSamples ?? DEFAULT_MAX_HEAD_SAMPLES;
    nonNegativeInteger(this.maxSamples, 'maxSamples', true);
    this._wal = options.wal ?? null;
    this._series = new Map();
    this._index = new InvertedIndex();
    this._idToKey = [];
    this.minTime = null;
    this.maxTime = null;
    this.sampleCount = 0;
  }

  /** @returns {number} */
  get numSeries() { return this._series.size; }
  /** @returns {number} */
  get numSamples() { return this.sampleCount; }
  /** @returns {number} */
  get span() { return this.maxTime === null ? 0 : this.maxTime - this.minTime; }
  /** @returns {boolean} */
  get shouldFlush() { return this.sampleCount >= this.maxSamples || this.span >= this.blockDurationMs; }

  /** @param {HeadSample} sample @returns {void} */
  _apply(sample) {
    const key = canonicalSeriesKey(sample.labels);
    let entry = this._series.get(key);
    if (entry === undefined) {
      const id = this._index.getOrCreateSeries(sample.labels);
      this._idToKey[id] = key;
      entry = {
        labels: { ...sample.labels },
        samples: new Map(),
        orderedSamples: [],
        encoder: new GorillaChunkEncoder(),
        minTime: sample.timestamp,
        maxTime: sample.timestamp,
      };
      this._series.set(key, entry);
    }

    const previous = entry.samples.get(sample.timestamp);
    const stored = { timestamp: sample.timestamp, value: sample.value };
    entry.samples.set(sample.timestamp, stored);
    if (previous === undefined) this.sampleCount += 1;
    if (previous !== undefined || sample.timestamp <= entry.maxTime) {
      entry.encoder = new GorillaChunkEncoder();
      entry.orderedSamples = Array.from(entry.samples.values())
        .sort((left, right) => left.timestamp - right.timestamp);
      entry.encoder.appendAll(entry.orderedSamples);
    } else {
      entry.orderedSamples.push(stored);
      entry.encoder.append(sample.timestamp, sample.value);
    }
    entry.minTime = Math.min(entry.minTime, sample.timestamp);
    entry.maxTime = Math.max(entry.maxTime, sample.timestamp);
    this.minTime = this.minTime === null ? sample.timestamp : Math.min(this.minTime, sample.timestamp);
    this.maxTime = this.maxTime === null ? sample.timestamp : Math.max(this.maxTime, sample.timestamp);
  }

  /**
   * @param {unknown} labels
   * @param {number} timestamp
   * @param {number} value
   * @returns {Promise<HeadSample>}
   */
  append(labels, timestamp, value) {
    return this.appendBatch([{ labels, timestamp, value }]).then((samples) => samples[0]);
  }

  /** @param {Iterable<unknown>} samples @returns {Promise<HeadSample[]>} */
  appendBatch(samples) {
    if (samples == null || typeof samples[Symbol.iterator] !== 'function') {
      throw new TypeError('head samples must be iterable');
    }
    const normalized = Array.from(samples, normalizeHeadSample);
    let projectedMaximum = this.maxTime;
    for (const sample of normalized) {
      if (projectedMaximum !== null && sample.timestamp < projectedMaximum - this.outOfOrderWindowMs) {
        throw new RangeError(`sample timestamp ${sample.timestamp} is outside the out-of-order window`);
      }
      projectedMaximum = projectedMaximum === null ? sample.timestamp : Math.max(projectedMaximum, sample.timestamp);
    }
    const records = normalized.map((sample) => ({ type: 'append', ...sample }));
    const written = this._wal !== null && records.length > 0
      ? this._wal.appendBatch(records)
      : Promise.resolve();
    return written.then(() => {
      for (const sample of normalized) this._apply(sample);
      return normalized.map((sample) => ({ ...sample, labels: { ...sample.labels } }));
    });
  }

  /** @param {Iterable<unknown>} matchers @param {number} startTs @param {number} endTs @returns {Series[]} */
  queryRange(matchers, startTs, endTs) {
    safeInteger(startTs, 'query start timestamp');
    safeInteger(endTs, 'query end timestamp');
    if (startTs > endTs) return [];
    const result = [];
    for (const id of this._index.findSeries(matchers)) {
      const entry = this._series.get(this._idToKey[id]);
      const start = timestampBoundary(entry.orderedSamples, startTs, false);
      const end = timestampBoundary(entry.orderedSamples, endTs, true);
      if (start < end) {
        result.push({
          labels: { ...entry.labels },
          samples: entry.orderedSamples.slice(start, end).map((sample) => ({ ...sample })),
        });
      }
    }
    return result;
  }

  /**
   * Internal zero-clone range view for read-only callers (never mutate returned samples).
   * @param {Iterable<unknown>} matchers @param {number} startTs @param {number} endTs @returns {Array<{ key: string, labels: Record<string, string>, samples: Sample[] }>}
   */
  _queryRangeViews(matchers, startTs, endTs) {
    if (startTs > endTs) return [];
    const result = [];
    for (const id of this._index.findSeries(matchers)) {
      const key = this._idToKey[id];
      const entry = this._series.get(key);
      const start = timestampBoundary(entry.orderedSamples, startTs, false);
      const end = timestampBoundary(entry.orderedSamples, endTs, true);
      if (start < end) {
        result.push({
          key,
          labels: entry.labels,
          samples: entry.orderedSamples.slice(start, end),
        });
      }
    }
    return result;
  }

  /** @param {Iterable<unknown>} matchers @param {number} ts @param {number} lookbackMs @param {(key: string, timestamp: number) => boolean} [isVisible] @returns {Series[]} */
  queryInstant(matchers, ts, lookbackMs, isVisible = () => true) {
    safeInteger(ts, 'instant timestamp');
    nonNegativeInteger(lookbackMs, 'lookbackMs');
    const startTs = ts - lookbackMs;
    safeInteger(startTs, 'lookback start timestamp');
    if (typeof isVisible !== 'function') throw new TypeError('isVisible must be a function');
    const result = [];
    for (const id of this._index.findSeries(matchers)) {
      const entry = this._series.get(this._idToKey[id]);
      const end = timestampBoundary(entry.orderedSamples, ts, true);
      for (let index = end - 1; index >= 0; index -= 1) {
        const sample = entry.orderedSamples[index];
        if (sample.timestamp < startTs) break;
        if (isVisible(this._idToKey[id], sample.timestamp)) {
          result.push({ labels: { ...entry.labels }, samples: [{ ...sample }] });
          break;
        }
      }
    }
    return result;
  }

  /** @returns {Series[]} */
  seriesData() {
    const keyed = [];
    for (const [key, entry] of this._series) {
      keyed.push({
        key,
        series: {
          labels: { ...entry.labels },
          samples: entry.orderedSamples.map((sample) => ({ ...sample })),
        },
      });
    }
    keyed.sort((left, right) => left.key.localeCompare(right.key));
    return keyed.map((entry) => entry.series);
  }

  clear() {
    this._series.clear();
    this._index = new InvertedIndex();
    this._idToKey = [];
    this.minTime = null;
    this.maxTime = null;
    this.sampleCount = 0;
  }
}

export class TSDB {
  /** @param {string} directory @param {Record<string, any>} [options={}] */
  constructor(directory, options = {}) {
    if (typeof directory !== 'string' || directory.length === 0) {
      throw new TypeError('TSDB directory must be a non-empty string');
    }
    objectOption(options, 'TSDB options');
    this.directory = directory;
    this.options = {
      blockDurationMs: options.blockDurationMs ?? DEFAULT_BLOCK_DURATION_MS,
      outOfOrderWindowMs: options.outOfOrderWindowMs ?? options.blockDurationMs ?? DEFAULT_BLOCK_DURATION_MS,
      maxHeadSamples: options.maxHeadSamples ?? options.maxSamples ?? options.sampleLimit ?? DEFAULT_MAX_HEAD_SAMPLES,
      retentionMs: options.retentionMs ?? Number.POSITIVE_INFINITY,
      lookbackMs: options.lookbackMs ?? DEFAULT_LOOKBACK_MS,
      maxWalFileSize: options.maxWalFileSize ?? DEFAULT_MAX_WAL_FILE_BYTES,
      syncOnWrite: options.syncOnWrite ?? true,
      retentionTiers: options.retentionTiers ?? [],
    };
    nonNegativeInteger(this.options.blockDurationMs, 'blockDurationMs', true);
    nonNegativeInteger(this.options.outOfOrderWindowMs, 'outOfOrderWindowMs');
    nonNegativeInteger(this.options.maxHeadSamples, 'maxHeadSamples', true);
    duration(this.options.retentionMs, 'retentionMs');
    nonNegativeInteger(this.options.lookbackMs, 'lookbackMs');
    nonNegativeInteger(this.options.maxWalFileSize, 'maxWalFileSize', true);
    if (typeof this.options.syncOnWrite !== 'boolean') throw new TypeError('syncOnWrite must be boolean');
    if (!Array.isArray(this.options.retentionTiers)) throw new TypeError('retentionTiers must be an array');
    for (const tier of this.options.retentionTiers) {
      objectOption(tier, 'retention tier');
      nonNegativeInteger(tier.resolutionMs ?? 0, 'retention tier resolutionMs');
      duration(tier.retentionMs, 'retention tier retentionMs');
    }

    this.head = new HeadBlock({
      blockDurationMs: this.options.blockDurationMs,
      outOfOrderWindowMs: this.options.outOfOrderWindowMs,
      maxSamples: this.options.maxHeadSamples,
    });
    /** @type {PersistentBlock[]} */
    this.blocks = [];
    /** @type {Tombstone[]} */
    this._tombstones = [];
    this._wal = new TSDBWAL(join(directory, 'head.wal'), {
      syncOnWrite: this.options.syncOnWrite,
      maxFileSize: this.options.maxWalFileSize,
    });
    this._queue = Promise.resolve();
    this._closed = true;
  }

  /** @param {string} directory @param {Record<string, any>} [options={}] @returns {Promise<TSDB>} */
  static async open(directory, options = {}) {
    const db = new TSDB(directory, options);
    try {
      await db._open();
      return db;
    } catch (error) {
      await db._wal.close().catch(() => undefined);
      db._closed = true;
      throw error;
    }
  }

  async _open() {
    await fs.mkdir(this.directory, { recursive: true });
    const entries = await fs.readdir(this.directory, { withFileTypes: true });
    const loadedBlocks = [];
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.isDirectory() && entry.name.startsWith('block-')) {
        const block = await PersistentBlock.open(join(this.directory, entry.name));
        if (entry.name !== `block-${block.id}`) throw new RangeError('TSDB block directory does not match its metadata id');
        loadedBlocks.push(block);
      }
    }
    const blocksById = new Map();
    const inDegree = new Map();
    const children = new Map();
    for (const block of loadedBlocks) {
      if (blocksById.has(block.id)) throw new RangeError(`duplicate TSDB block id: ${block.id}`);
      blocksById.set(block.id, block);
      inDegree.set(block.id, 0);
      children.set(block.id, []);
    }
    for (const block of loadedBlocks) {
      for (const parent of block.parents) {
        if (blocksById.has(parent)) {
          inDegree.set(block.id, inDegree.get(block.id) + 1);
          children.get(parent).push(block);
        }
      }
    }
    const ready = loadedBlocks.filter((block) => inDegree.get(block.id) === 0);
    let visited = 0;
    for (let index = 0; index < ready.length; index += 1) {
      const block = ready[index];
      visited += 1;
      for (const child of children.get(block.id)) {
        const degree = inDegree.get(child.id) - 1;
        inDegree.set(child.id, degree);
        if (degree === 0) ready.push(child);
      }
    }
    if (visited !== loadedBlocks.length) throw new RangeError('TSDB block parent graph contains a cycle');
    const superseded = new Set(loadedBlocks.flatMap((block) => block.parents));
    const obsolete = loadedBlocks.filter((block) => superseded.has(block.id));
    this.blocks.push(...loadedBlocks.filter((block) => !superseded.has(block.id)));
    this.blocks.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
    await Promise.all(obsolete.map((block) => fs.rm(block.directory, { recursive: true, force: true })));
    try {
      const tombstones = JSON.parse(await fs.readFile(join(this.directory, 'tombstones.json'), 'utf8'));
      if (!Array.isArray(tombstones)) throw new RangeError('tombstones file must contain an array');
      for (const tombstone of tombstones) {
        if (typeof tombstone.key !== 'string') throw new TypeError('tombstone key must be a string');
        safeInteger(tombstone.startTs, 'tombstone startTs');
        safeInteger(tombstone.endTs, 'tombstone endTs');
        if (tombstone.startTs > tombstone.endTs) throw new RangeError('tombstone startTs exceeds endTs');
        this._tombstones.push({ key: tombstone.key, startTs: tombstone.startTs, endTs: tombstone.endTs });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await this._wal.open();
    for (const record of this._wal.records) {
      if (record.type !== 'append') throw new RangeError('unsupported TSDB WAL record type');
      this.head._apply(normalizeHeadSample(record));
    }
    this._migrateTombstoneKeys();
    this.head._wal = this._wal;
    this._closed = false;
  }

  _migrateTombstoneKeys() {
    if (this._tombstones.length === 0) return;
    const aliases = new Map();
    const add = (labels) => {
      const legacy = legacySeriesKey(labels);
      const canonical = canonicalSeriesKey(labels);
      let keys = aliases.get(legacy);
      if (keys === undefined) {
        keys = new Set();
        aliases.set(legacy, keys);
      }
      keys.add(canonical);
    };
    for (const block of this.blocks) {
      for (const series of block._series.values()) add(series.labels);
    }
    for (const series of this.head._series.values()) add(series.labels);
    const migrated = [];
    const seen = new Set();
    for (const tombstone of this._tombstones) {
      for (const key of aliases.get(tombstone.key) ?? [tombstone.key]) {
        const identity = JSON.stringify([key, tombstone.startTs, tombstone.endTs]);
        if (seen.has(identity)) continue;
        seen.add(identity);
        migrated.push({ key, startTs: tombstone.startTs, endTs: tombstone.endTs });
      }
    }
    this._tombstones = migrated;
  }

  _requireOpen() {
    if (this._closed) throw new Error('TSDB is closed');
  }

  /** @template T @param {() => Promise<T>} operation @returns {Promise<T>} */
  _enqueue(operation) {
    const result = this._queue.then(() => {
      this._requireOpen();
      return operation();
    });
    this._queue = result.then(() => undefined, () => undefined);
    return result;
  }

  /** @param {Tombstone[]} tombstones @returns {Promise<void>} */
  async _persistTombstones(tombstones) {
    await atomicWrite(join(this.directory, 'tombstones.json'), `${JSON.stringify(tombstones, null, 2)}\n`);
  }

  /**
   * @param {string} metric
   * @param {unknown} labels
   * @param {number} ts
   * @param {number} value
   * @returns {Promise<HeadSample>}
   */
  ingest(metric, labels, ts, value) {
    return this._enqueue(async () => {
      if (typeof metric !== 'string' || metric.length === 0) throw new TypeError('metric must be a non-empty string');
      const normalizedLabels = normalizeLabelSet(labels);
      normalizedLabels.__name__ = metric;
      const samples = await this.head.append(normalizedLabels, ts, value);
      if (this.head.shouldFlush) await this._flush();
      return samples;
    });
  }

  /** @param {Iterable<unknown>} records @returns {Promise<number>} */
  ingestBatch(records) {
    if (records == null || typeof records[Symbol.iterator] !== 'function') {
      throw new TypeError('ingest records must be iterable');
    }
    return this._enqueue(async () => {
      const normalized = Array.from(records, (record) => {
        if (record === null || typeof record !== 'object') throw new TypeError('ingest record must be an object');
        if (typeof record.metric !== 'string' || record.metric.length === 0) {
          throw new TypeError('metric must be a non-empty string');
        }
        const labels = normalizeLabelSet(record.labels ?? {});
        labels.__name__ = record.metric;
        return { labels, timestamp: record.timestamp ?? record.ts, value: record.value };
      });
      await this.head.appendBatch(normalized);
      if (this.head.shouldFlush) await this._flush();
      return normalized.length;
    });
  }

  /**
   * @param {Series[]} series
   * @param {Record<string, any>} options
   * @returns {Promise<PersistentBlock>}
   */
  async _createBlock(series, options) {
    let createdAt = options.createdAt ?? Date.now();
    if (options.createdAt === undefined) {
      for (const block of this.blocks) createdAt = Math.max(createdAt, block.createdAt + 1);
    }
    safeInteger(createdAt, 'block createdAt');
    return PersistentBlock.create(this.directory, series, { ...options, createdAt });
  }

  /** @param {PersistentBlock} block */
  _trackBlock(block) {
    let low = 0;
    let high = this.blocks.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      const candidate = this.blocks[middle];
      const comparison = candidate.createdAt - block.createdAt || candidate.id.localeCompare(block.id);
      if (comparison <= 0) low = middle + 1;
      else high = middle;
    }
    this.blocks.splice(low, 0, block);
  }

  /** @returns {Promise<PersistentBlock | null>} */
  async _flush() {
    const series = this.head.seriesData();
    if (series.length === 0) return null;
    const block = await this._createBlock(series, {
      compactionLevel: 0,
      resolutionMs: 0,
    });
    try {
      await this._wal.reset();
    } catch (error) {
      if (error.tsdbWalTruncated === true) {
        this._trackBlock(block);
        this.head.clear();
      } else {
        await fs.rm(block.directory, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }
    this._trackBlock(block);
    this.head.clear();
    return block;
  }

  async flush() { return this._enqueue(() => this._flush()); }

  /**
   * @param {Iterable<unknown>} matchers
   * @param {number} startTs
   * @param {number} endTs
   * @param {{ resolutionMs?: number, includeRollups?: boolean }} [options={}]
   * @returns {Series[]}
   */
  _collect(matchers, startTs, endTs, options = {}, readOnly = false) {
    const resolutionMs = options.resolutionMs ?? 0;
    nonNegativeInteger(resolutionMs, 'query resolutionMs');
    const includeRollups = options.includeRollups ?? false;
    if (typeof includeRollups !== 'boolean') throw new TypeError('includeRollups must be boolean');
    const matchingBlocks = this.blocks.filter((block) => block.resolutionMs === resolutionMs || includeRollups);
    const includeHead = resolutionMs === 0 || includeRollups;

    // Fast path: head-only, no tombstones — entries are already deduplicated and sorted by timestamp.
    if (matchingBlocks.length === 0 && includeHead && this._tombstones.length === 0) {
      const keyed = this.head._queryRangeViews(matchers, startTs, endTs);
      keyed.sort((left, right) => left.key.localeCompare(right.key));
      return keyed.map((entry) => ({
        labels: readOnly ? entry.labels : { ...entry.labels },
        samples: readOnly ? entry.samples : entry.samples.map((sample) => ({ ...sample })),
      }));
    }

    const merged = new Map();
    const add = (series) => {
      for (const entry of series) {
        const key = canonicalSeriesKey(entry.labels);
        let target = merged.get(key);
        if (target === undefined) {
          target = { labels: readOnly ? entry.labels : { ...entry.labels }, samples: new Map() };
          merged.set(key, target);
        }
        for (const sample of entry.samples) target.samples.set(sample.timestamp, sample);
      }
    };
    for (const block of matchingBlocks) add(block.queryRange(matchers, startTs, endTs));
    if (includeHead) add(readOnly ? this.head._queryRangeViews(matchers, startTs, endTs) : this.head.queryRange(matchers, startTs, endTs));
    const keyed = [];
    for (const [key, entry] of merged) {
      const samples = Array.from(entry.samples.values())
        .filter((sample) => !this._isDeleted(key, sample.timestamp))
        .sort((left, right) => left.timestamp - right.timestamp);
      if (samples.length > 0) {
        keyed.push({ key, series: { labels: entry.labels, samples } });
      }
    }
    keyed.sort((left, right) => left.key.localeCompare(right.key));
    return keyed.map((entry) => entry.series);
  }

  /**
   * Internal zero-clone range view for read-only callers such as PromQL range aggregations.
   * Callers must never mutate returned labels or sample objects.
   */
  _queryRangeViews(matchers, startTs, endTs, options = {}) {
    this._requireOpen();
    safeInteger(startTs, 'query start timestamp');
    safeInteger(endTs, 'query end timestamp');
    objectOption(options, 'query options');
    if (startTs > endTs) return [];
    return this._collect(matchers, startTs, endTs, options, true);
  }

  query(matchers, startTs, endTs, options = {}) {
    this._requireOpen();
    safeInteger(startTs, 'query start timestamp');
    safeInteger(endTs, 'query end timestamp');
    objectOption(options, 'query options');
    if (startTs > endTs) return [];
    return this._collect(matchers, startTs, endTs, options);
  }

  /**
   * Collects only the newest visible sample per series in [startTs, endTs]
   * without materializing or sorting full lookback windows.
   *
   * @param {Iterable<unknown>} matchers
   * @param {number} startTs
   * @param {number} endTs
   * @param {{ resolutionMs?: number, includeRollups?: boolean }} [options={}]
   * @returns {Series[]}
   */
  _collectLatest(matchers, startTs, endTs, options = {}) {
    const resolutionMs = options.resolutionMs ?? 0;
    nonNegativeInteger(resolutionMs, 'query resolutionMs');
    const includeRollups = options.includeRollups ?? false;
    if (typeof includeRollups !== 'boolean') throw new TypeError('includeRollups must be boolean');
    const merged = new Map();
    const add = (series) => {
      for (const entry of series) {
        const key = canonicalSeriesKey(entry.labels);
        let target = merged.get(key);
        if (target === undefined) {
          target = { labels: { ...entry.labels }, sample: null };
          merged.set(key, target);
        }
        for (const sample of entry.samples) {
          if (this._isDeleted(key, sample.timestamp)) continue;
          if (target.sample === null || sample.timestamp >= target.sample.timestamp) {
            target.sample = sample;
          }
        }
      }
    };
    for (const block of this.blocks) {
      if (block.resolutionMs === resolutionMs || includeRollups) {
        add(block.queryInstant(matchers, endTs, endTs - startTs, (key, sampleTimestamp) => !this._isDeleted(key, sampleTimestamp)));
      }
    }
    if (resolutionMs === 0 || includeRollups) {
      add(this.head.queryInstant(matchers, endTs, endTs - startTs, (key, sampleTimestamp) => !this._isDeleted(key, sampleTimestamp)));
    }
    const keyed = [];
    for (const [key, entry] of merged) {
      if (entry.sample !== null) keyed.push({ key, series: { labels: entry.labels, samples: [entry.sample] } });
    }
    keyed.sort((left, right) => left.key.localeCompare(right.key));
    return keyed.map((entry) => entry.series);
  }

  /** @param {Iterable<unknown>} matchers @param {{ ts?: number, timestamp?: number, lookbackMs?: number, resolutionMs?: number, includeRollups?: boolean }} [options={}] @returns {Series[]} */
  queryLatest(matchers, options = {}) {
    this._requireOpen();
    objectOption(options, 'queryLatest options');
    const ts = options.ts ?? options.timestamp ?? Date.now();
    const lookbackMs = options.lookbackMs ?? this.options.lookbackMs;
    safeInteger(ts, 'instant timestamp');
    nonNegativeInteger(lookbackMs, 'lookbackMs');
    const startTs = ts - lookbackMs;
    safeInteger(startTs, 'lookback start timestamp');
    return this._collectLatest(matchers, startTs, ts, options);
  }

  /** @param {string} key @param {number} timestamp @returns {boolean} */
  _isDeleted(key, timestamp) {
    return this._tombstones.some((tombstone) => tombstone.key === key
      && timestamp >= tombstone.startTs && timestamp <= tombstone.endTs);
  }

  /** @param {Iterable<unknown>} matchers @param {number} startTs @param {number} endTs @returns {Promise<number>} */
  deleteSeries(matchers, startTs, endTs) {
    return this._enqueue(async () => {
      safeInteger(startTs, 'delete start timestamp');
      safeInteger(endTs, 'delete end timestamp');
      if (startTs > endTs) throw new RangeError('delete startTs must not exceed endTs');
      const keys = new Set();
      for (const block of this.blocks) {
        for (const id of block.index.findSeries(matchers)) keys.add(block._idToKey[id]);
      }
      for (const id of this.head._index.findSeries(matchers)) keys.add(this.head._idToKey[id]);
      const additions = Array.from(keys, (key) => ({ key, startTs, endTs }));
      if (additions.length === 0) return 0;
      const next = [...this._tombstones, ...additions];
      await this._persistTombstones(next);
      this._tombstones = next;
      return keys.size;
    });
  }

  /** @param {PersistentBlock} block @returns {boolean} */
  _needsTombstoneGC(block) {
    return this._tombstones.some((tombstone) => tombstone.endTs >= block.minTime && tombstone.startTs <= block.maxTime
      && block._series.has(tombstone.key));
  }

  /** @param {PersistentBlock[]} group @returns {Promise<PersistentBlock | null>} */
  async _compactGroup(group) {
    const members = new Set(group);
    const ordered = this.blocks.filter((block) => members.has(block))
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
    const merged = new Map();
    for (const block of ordered) {
      for (const series of block.allSeries()) {
        const key = canonicalSeriesKey(series.labels);
        let target = merged.get(key);
        if (target === undefined) {
          target = { labels: series.labels, samples: new Map() };
          merged.set(key, target);
        }
        for (const sample of series.samples) {
          if (!this._isDeleted(key, sample.timestamp)) target.samples.set(sample.timestamp, sample);
        }
      }
    }
    const series = Array.from(merged.values(), (entry) => ({
      labels: entry.labels,
      samples: Array.from(entry.samples.values()).sort((left, right) => left.timestamp - right.timestamp),
    })).filter((entry) => entry.samples.length > 0);
    let replacement = null;
    if (series.length > 0) {
      let compactionLevel = group[0].compactionLevel;
      let createdAt = group[0].createdAt;
      for (let index = 1; index < group.length; index += 1) {
        compactionLevel = Math.max(compactionLevel, group[index].compactionLevel);
        createdAt = Math.max(createdAt, group[index].createdAt);
      }
      replacement = await this._createBlock(series, {
        compactionLevel: group.length === 1 ? group[0].compactionLevel : compactionLevel + 1,
        resolutionMs: group[0].resolutionMs,
        parents: group.map((block) => block.id),
        createdAt,
      });
    }
    if (replacement !== null) {
      this.blocks = this.blocks.filter((block) => !members.has(block));
      this._trackBlock(replacement);
    }
    const removals = await Promise.allSettled(group.map((block) => (
      fs.rm(block.directory, { recursive: true, force: true })
    )));
    if (replacement === null) {
      const removed = new Set(group.filter((_block, index) => removals[index].status === 'fulfilled'));
      this.blocks = this.blocks.filter((block) => !removed.has(block));
    }
    const failed = removals.find((result) => result.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
    return replacement;
  }

  async compact() {
    return this._enqueue(async () => {
      const groups = [];
      const selected = new Set();
      const resolutions = new Set(this.blocks.map((block) => block.resolutionMs));
      for (const resolutionMs of resolutions) {
        const levels = new Set(this.blocks.filter((block) => block.resolutionMs === resolutionMs).map((block) => block.compactionLevel));
        for (const level of levels) {
          const candidates = this.blocks
            .filter((block) => block.resolutionMs === resolutionMs && block.compactionLevel === level)
            .sort((left, right) => left.minTime - right.minTime || left.maxTime - right.maxTime);
          let run = [];
          const adjacency = Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, this.options.blockDurationMs * 2 ** level));
          for (const block of candidates) {
            if (run.length > 0 && block.minTime > run.at(-1).maxTime + adjacency) {
              if (run.length > 1) {
                groups.push(run);
                run.forEach((item) => selected.add(item));
              }
              run = [];
            }
            run.push(block);
          }
          if (run.length > 1) {
            groups.push(run);
            run.forEach((item) => selected.add(item));
          }
        }
      }
      for (const block of this.blocks) {
        if (!selected.has(block) && this._needsTombstoneGC(block)) groups.push([block]);
      }
      const replacements = [];
      for (const group of groups) replacements.push(await this._compactGroup(group));
      return replacements.filter((block) => block !== null);
    });
  }

  /** @param {number} nowMs @returns {Promise<string[]>} */
  applyRetention(nowMs) {
    safeInteger(nowMs, 'retention nowMs');
    return this._enqueue(async () => {
      const expired = this.blocks.filter((block) => {
        const tier = this.options.retentionTiers.find((candidate) => (candidate.resolutionMs ?? 0) === block.resolutionMs);
        const retentionMs = tier?.retentionMs ?? this.options.retentionMs;
        return retentionMs !== Number.POSITIVE_INFINITY && block.maxTime < nowMs - retentionMs;
      });
      const removals = await Promise.allSettled(expired.map((block) => (
        fs.rm(block.directory, { recursive: true, force: true })
      )));
      const removed = new Set(expired.filter((_block, index) => removals[index].status === 'fulfilled'));
      const failed = removals.find((result) => result.status === 'rejected');
      if (failed === undefined && removed.size > 0) await syncDirectory(this.directory);
      this.blocks = this.blocks.filter((block) => !removed.has(block));
      if (failed !== undefined) throw failed.reason;
      return expired.map((block) => block.id);
    });
  }

  /** @param {Record<string, any>} rule @returns {Promise<PersistentBlock | null>} */
  downsample(rule) {
    objectOption(rule, 'downsample rule');
    const resolutionMs = rule.resolutionMs ?? rule.intervalMs;
    nonNegativeInteger(resolutionMs, 'downsample resolutionMs', true);
    const sourceResolutionMs = rule.sourceResolutionMs ?? 0;
    nonNegativeInteger(sourceResolutionMs, 'downsample sourceResolutionMs');
    const aggregations = rule.aggregations ?? rule.functions ?? ROLLUP_FUNCTIONS;
    if (!Array.isArray(aggregations) || aggregations.length === 0
      || new Set(aggregations).size !== aggregations.length
      || aggregations.some((aggregation) => !ROLLUP_FUNCTIONS.includes(aggregation))) {
      throw new RangeError('downsample aggregations must contain unique avg, min, max, sum, or count functions');
    }
    return this._enqueue(async () => {
      const startTs = rule.startTs ?? rule.start ?? Number.MIN_SAFE_INTEGER;
      const endTs = rule.endTs ?? rule.end ?? Number.MAX_SAFE_INTEGER;
      safeInteger(startTs, 'downsample startTs');
      safeInteger(endTs, 'downsample endTs');
      if (startTs > endTs) throw new RangeError('downsample startTs must not exceed endTs');
      const alignOrigin = rule.alignOrigin ?? 0;
      safeInteger(alignOrigin, 'downsample alignOrigin');
      const source = this._collect(rule.matchers ?? [], startTs, endTs, { resolutionMs: sourceResolutionMs });
      const output = [];
      for (const series of source) {
        const buckets = new Map();
        for (const sample of series.samples) {
          const bucketStart = Math.floor((sample.timestamp - alignOrigin) / resolutionMs) * resolutionMs + alignOrigin;
          safeInteger(bucketStart, 'downsample bucket timestamp');
          let bucket = buckets.get(bucketStart);
          if (bucket === undefined) {
            bucket = { count: 0, sum: 0, mean: 0, min: Number.POSITIVE_INFINITY, max: Number.NEGATIVE_INFINITY };
            buckets.set(bucketStart, bucket);
          }
          bucket.count += 1;
          bucket.sum += sample.value;
          const difference = sample.value - bucket.mean;
          bucket.mean = Number.isFinite(difference)
            ? bucket.mean + difference / bucket.count
            : bucket.mean * ((bucket.count - 1) / bucket.count) + sample.value / bucket.count;
          bucket.min = Math.min(bucket.min, sample.value);
          bucket.max = Math.max(bucket.max, sample.value);
        }
        for (const aggregation of aggregations) {
          const samples = Array.from(buckets, ([timestamp, bucket]) => ({
            timestamp,
            value: aggregation === 'count' ? bucket.count
              : aggregation === 'avg' ? (Number.isFinite(bucket.sum) ? bucket.sum / bucket.count : bucket.mean)
                : bucket[aggregation],
          })).sort((left, right) => left.timestamp - right.timestamp);
          if (samples.length > 0) {
            output.push({ labels: { ...series.labels, __rollup__: aggregation }, samples });
          }
        }
      }
      if (output.length === 0) return null;
      const block = await this._createBlock(output, {
        resolutionMs,
        compactionLevel: rule.compactionLevel ?? 0,
      });
      this._trackBlock(block);
      return block;
    });
  }

  stats() {
    let blockSamples = 0;
    let blockSeries = 0;
    for (const block of this.blocks) {
      blockSamples += block.numSamples;
      blockSeries += block.numSeries;
    }
    const visible = this._collect([], Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, { includeRollups: true });
    return {
      seriesCount: visible.length,
      numSamples: visible.reduce((total, series) => total + series.samples.length, 0),
      headSeries: this.head.numSeries,
      headSamples: this.head.numSamples,
      headMinTime: this.head.minTime,
      headMaxTime: this.head.maxTime,
      blockCount: this.blocks.length,
      numBlocks: this.blocks.length,
      blockSeries,
      blockSamples,
      tombstones: this._tombstones.length,
      walRecoveredRecords: this._wal.recoveredRecords,
      walDiscardedBytes: this._wal.discardedBytes,
      retentionMs: this.options.retentionMs,
      closed: this._closed,
    };
  }

  async close() {
    const result = this._queue.then(async () => {
      if (this._closed) return;
      await this._wal.close();
      this._closed = true;
    });
    this._queue = result.then(() => undefined, () => undefined);
    return result;
  }
}

/** @param {string} directory @param {Record<string, any>} [options={}] @returns {Promise<TSDB>} */
export async function open(directory, options = {}) {
  return TSDB.open(directory, options);
}

export default TSDB;
