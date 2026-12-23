import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BPlusTree } from '../src/btree/btree.mjs';
import { CDCLog } from '../src/cdc/cdc-log.mjs';
import { MaterializedView } from '../src/cdc/materialized-view.mjs';
import { formatPromQL, parsePromQL } from '../src/query/promql-parser.mjs';
import { astToSql, parse as parseSql } from '../src/query/sql-parser.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { WALReader, WALWriter, encodePut } from '../src/storage/wal.mjs';
import { canonicalSeriesKey } from '../src/tsdb/index.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import { SeededRandom } from './lib.mjs';

export { SeededRandom } from './lib.mjs';

export const FUZZ_DOMAINS = Object.freeze(['lsm', 'btree', 'tsdb', 'cdc', 'query', 'fault']);
const ALL_TIMESTAMP = Number.MAX_SAFE_INTEGER;
const QUIET_STORE_OPTIONS = Object.freeze({
  backgroundFlush: false,
  backgroundCompaction: false,
  closeFlush: false,
  syncOnWrite: false,
});

/** @typedef {{ domain: string, type: string, [key: string]: any }} FuzzAction */
/** @typedef {(actions: FuzzAction[]) => boolean | Promise<boolean>} FailurePredicate */

/** @param {unknown} value @param {string} name @returns {number} */
function safeInteger(value, name) {
  if (!Number.isSafeInteger(value)) throw new TypeError(`${name} must be a safe integer`);
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function nonNegativeInteger(value, name) {
  safeInteger(value, name);
  if (value < 0) throw new RangeError(`${name} must be non-negative`);
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function positiveInteger(value, name) {
  nonNegativeInteger(value, name);
  if (value === 0) throw new RangeError(`${name} must be positive`);
  return value;
}

/** @param {unknown} value @param {string} name */
function assertObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {SeededRandom} random @param {number} minimum @param {number} maximum */
function integer(random, minimum, maximum) {
  return minimum + random.int(maximum - minimum + 1);
}

/** @template T @param {SeededRandom} random @param {T[]} values @returns {T} */
function pick(random, values) {
  return values[random.int(values.length)];
}

/** @param {number} seed @param {string} domain */
function domainSeed(seed, domain) {
  safeInteger(seed, 'seed');
  let hash = seed >>> 0;
  for (const character of domain) {
    hash = Math.imul(hash ^ character.codePointAt(0), 0x45d9f3b) >>> 0;
    hash = (hash ^ (hash >>> 16)) >>> 0;
  }
  return hash;
}

/** @param {string[]} domains */
function normalizeDomains(domains) {
  if (!Array.isArray(domains) || domains.length === 0) {
    throw new RangeError('domains must be a non-empty array');
  }
  const selected = new Set();
  for (const candidate of domains) {
    const domain = String(candidate).toLowerCase();
    if (domain === 'all') {
      for (const name of FUZZ_DOMAINS) selected.add(name);
    } else if (domain === 'kv') {
      selected.add('lsm');
      selected.add('btree');
    } else if (FUZZ_DOMAINS.includes(domain)) {
      selected.add(domain);
    } else {
      throw new RangeError(`Unknown fuzz domain: ${candidate}`);
    }
  }
  return FUZZ_DOMAINS.filter((domain) => selected.has(domain));
}

export class LsmActionGenerator {
  /** @param {number} [seed=1] */
  constructor(seed = 1) {
    this.random = new SeededRandom(domainSeed(seed, 'lsm'));
    this.index = 0;
  }

  /** @returns {FuzzAction} */
  next() {
    const kind = ['put', 'transaction', 'delete', 'delayFlush', 'flush', 'compact', 'reopen'][this.index % 7];
    this.index += 1;
    const key = `key-${this.random.int(8)}`;
    const value = `value-${this.random.nextUint32().toString(16)}`;
    if (kind === 'put') return { domain: 'lsm', type: 'put', key, value };
    if (kind === 'delete') return { domain: 'lsm', type: 'delete', key };
    if (kind === 'transaction') {
      const otherKey = `key-${this.random.int(8)}`;
      return {
        domain: 'lsm',
        type: 'transaction',
        commit: this.random.chance(0.8),
        operations: [
          { type: 'put', key, value },
          ...(otherKey === key ? [] : [{ type: 'put', key: otherKey, value: `tx-${value}` }]),
          ...(this.random.chance(0.25) ? [{ type: 'delete', key: `key-${this.random.int(8)}` }] : []),
        ],
      };
    }
    return { domain: 'lsm', type: kind, ...(kind === 'delayFlush' ? { delayMs: this.random.int(3) } : {}) };
  }

  generate() { return this.next(); }
}

export class BTreeActionGenerator {
  /** @param {number} [seed=1] */
  constructor(seed = 1) {
    this.random = new SeededRandom(domainSeed(seed, 'btree'));
    this.index = 0;
  }

  /** @returns {FuzzAction} */
  next() {
    const kind = ['put', 'put', 'delete', 'reopen', 'flush'][this.index % 5];
    this.index += 1;
    const action = {
      domain: 'btree',
      type: kind,
      key: `node-${this.random.int(12)}`,
      value: `leaf-${this.random.nextUint32().toString(16)}`,
    };
    return action;
  }

  generate() { return this.next(); }
}

export class TSDBActionGenerator {
  /** @param {number} [seed=1] */
  constructor(seed = 1) {
    this.random = new SeededRandom(domainSeed(seed, 'tsdb'));
    this.index = 0;
    this.timestamp = 1_000;
  }

  /** @returns {FuzzAction} */
  next() {
    const kind = ['ingest', 'ingest', 'delete', 'flush', 'compact', 'rollup', 'reopen'][this.index % 7];
    this.index += 1;
    if (kind === 'ingest') {
      if (this.random.chance(0.8)) this.timestamp += integer(this.random, 1, 5);
      return {
        domain: 'tsdb',
        type: 'ingest',
        metric: pick(this.random, ['cpu_usage', 'memory_usage']),
        labels: { host: `host-${this.random.int(3)}`, zone: `zone-${this.random.int(2)}` },
        timestamp: this.timestamp,
        value: integer(this.random, -100, 10_000) / 4,
      };
    }
    if (kind === 'delete') {
      return {
        domain: 'tsdb',
        type: 'delete',
        metric: pick(this.random, ['cpu_usage', 'memory_usage']),
        labels: { host: `host-${this.random.int(3)}` },
        startTs: Math.max(0, this.timestamp - integer(this.random, 1, 20)),
        endTs: this.timestamp + this.random.int(5),
      };
    }
    if (kind === 'rollup') {
      const aggregations = pick(this.random, [
        ['avg', 'min', 'max', 'sum', 'count'],
        ['avg', 'count'],
        ['min', 'max'],
      ]);
      return {
        domain: 'tsdb',
        type: 'rollup',
        resolutionMs: pick(this.random, [5, 10, 20]),
        aggregations,
      };
    }
    return { domain: 'tsdb', type: kind };
  }

  generate() { return this.next(); }
}

export class CDCActionGenerator {
  /** @param {number} [seed=1] */
  constructor(seed = 1) {
    this.random = new SeededRandom(domainSeed(seed, 'cdc'));
    this.index = 0;
  }

  /** @returns {FuzzAction} */
  next() {
    const kind = ['put', 'put', 'delete', 'duplicate', 'commit', 'reopen'][this.index % 6];
    this.index += 1;
    const key = `row-${this.random.int(6)}`;
    const value = {
      group: `group-${this.random.int(3)}`,
      amount: integer(this.random, -20, 100),
      enabled: this.random.chance(0.75),
    };
    if (kind === 'put' || kind === 'duplicate') {
      return { domain: 'cdc', type: 'put', key, value, duplicate: kind === 'duplicate' };
    }
    if (kind === 'delete') return { domain: 'cdc', type: 'delete', key };
    return { domain: 'cdc', type: kind, transactionId: `tx-${this.index}` };
  }

  generate() { return this.next(); }
}

export class QueryActionGenerator {
  /** @param {number} [seed=1] */
  constructor(seed = 1) {
    this.random = new SeededRandom(domainSeed(seed, 'query'));
    this.index = 0;
  }

  /** @returns {FuzzAction} */
  next() {
    const sql = this.index % 2 === 0;
    this.index += 1;
    const number = integer(this.random, 1, 100);
    const host = this.random.int(3);
    if (sql) {
      const sources = [
        `SELECT id, name FROM users WHERE id >= ${number} ORDER BY id DESC LIMIT ${number % 10 + 1}`,
        `SELECT host, COUNT(*) AS n, AVG(value) AS mean FROM metrics WHERE value > ${number} GROUP BY host HAVING COUNT(*) >= 1 ORDER BY host`,
        `INSERT INTO users (id, name) VALUES (${number}, 'name${number}')`,
        `UPDATE users SET name = 'updated${number}' WHERE id = ${number}`,
        `CREATE TABLE IF NOT EXISTS metrics_${host} (id INTEGER PRIMARY KEY, value DOUBLE NOT NULL)`,
        `SELECT u.id, m.value FROM users AS u INNER JOIN metrics AS m ON u.id = m.id WHERE m.value <= ${number} ORDER BY u.id`,
      ];
      return { domain: 'query', type: 'sql', source: pick(this.random, sources) };
    }
    const sources = [
      `cpu_usage{host="host${host}",zone=~"zone[ab]"}`,
      `rate(http_requests_total{method="GET"}[${number % 5 + 1}m])`,
      `sum by (host) (avg_over_time(cpu_usage{host="host${host}"}[10m]))`,
      'cpu_usage + on(host) group_left(zone) memory_usage',
      'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))',
      `topk(${number % 5 + 1}, node_cpu_seconds_total)`,
      `cpu_usage{host="host${host}"} offset ${number % 4 + 1}m`,
    ];
    return { domain: 'query', type: 'promql', source: pick(this.random, sources) };
  }

  generate() { return this.next(); }
}

export class FaultActionGenerator {
  /** @param {number} [seed=1] */
  constructor(seed = 1) {
    this.random = new SeededRandom(domainSeed(seed, 'fault'));
    this.index = 0;
  }

  /** @returns {FuzzAction} */
  next() {
    const truncate = this.index % 2 === 0;
    this.index += 1;
    return truncate
      ? { domain: 'fault', type: 'truncateWal', bytes: integer(this.random, 1, 8) }
      : { domain: 'fault', type: 'flipBytes', count: integer(this.random, 1, 3), seed: this.random.nextUint32() };
  }

  generate() { return this.next(); }
}

export const LSMActionGenerator = LsmActionGenerator;
export const KVActionGenerator = LsmActionGenerator;

/** @param {number} seed @param {string[]} [domains] */
export function createActionGenerators(seed, domains = FUZZ_DOMAINS) {
  const selected = normalizeDomains(domains);
  const constructors = {
    lsm: LsmActionGenerator,
    btree: BTreeActionGenerator,
    tsdb: TSDBActionGenerator,
    cdc: CDCActionGenerator,
    query: QueryActionGenerator,
    fault: FaultActionGenerator,
  };
  return Object.fromEntries(selected.map((domain) => [domain, new constructors[domain](seed)]));
}

/**
 * @param {number | { seed?: number, steps?: number, domains?: string[] }} [options={}]
 * @param {number} [steps]
 * @param {string[]} [domains]
 * @returns {FuzzAction[]}
 */
export function generateActionSequence(options = {}, steps, domains) {
  if (typeof options === 'number') options = { seed: options, steps, domains };
  assertObject(options, 'fuzz options');
  const seed = options.seed ?? 1;
  const count = nonNegativeInteger(options.steps ?? 100, 'steps');
  const selected = normalizeDomains(options.domains ?? [...FUZZ_DOMAINS]);
  safeInteger(seed, 'seed');
  const generators = createActionGenerators(seed, selected);
  const selector = new SeededRandom(domainSeed(seed, 'selector'));
  return Array.from({ length: count }, () => {
    const domain = selected[selector.int(selected.length)];
    return generators[domain].next();
  });
}

export const generateActions = generateActionSequence;

/** @param {string} path @param {number | { bytes?: number }} [options=1] */
export async function truncateWalSuffix(path, options = 1) {
  if (typeof path !== 'string' || path.length === 0) throw new TypeError('path must be a non-empty string');
  const bytes = positiveInteger(typeof options === 'number' ? options : options.bytes ?? 1, 'bytes');
  const originalSize = (await fs.stat(path)).size;
  if (bytes > originalSize) throw new RangeError('bytes cannot exceed the WAL size');
  const truncatedSize = originalSize - bytes;
  const handle = await fs.open(path, 'r+');
  try {
    await handle.truncate(truncatedSize);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return { path, originalSize, truncatedSize, removedBytes: bytes };
}

export const truncateWALSuffix = truncateWalSuffix;

/**
 * @param {string} path
 * @param {number | number[] | { offset?: number, offsets?: number[], count?: number,
 *   mask?: number, seed?: number }} [options={}]
 */
export async function flipBytes(path, options = {}) {
  if (typeof path !== 'string' || path.length === 0) throw new TypeError('path must be a non-empty string');
  if (typeof options === 'number') options = { offset: options };
  if (Array.isArray(options)) options = { offsets: options };
  assertObject(options, 'flip options');
  const bytes = await fs.readFile(path);
  const mask = options.mask ?? 1;
  if (!Number.isSafeInteger(mask) || mask < 1 || mask > 255) {
    throw new RangeError('mask must be an integer between 1 and 255');
  }
  let offsets;
  if (options.offsets !== undefined || options.offset !== undefined) {
    offsets = options.offsets ?? [options.offset];
    if (!Array.isArray(offsets)) throw new TypeError('offsets must be an array');
    for (const offset of offsets) {
      nonNegativeInteger(offset, 'offset');
      if (offset >= bytes.length) throw new RangeError('offset exceeds the file size');
    }
  } else {
    const count = nonNegativeInteger(options.count ?? 1, 'count');
    if (count > bytes.length) throw new RangeError('count cannot exceed the file size');
    const available = Array.from({ length: bytes.length }, (_, index) => index);
    const random = new SeededRandom(options.seed ?? 1);
    offsets = [];
    for (let index = 0; index < count; index += 1) {
      const selected = random.int(available.length);
      offsets.push(available[selected]);
      available.splice(selected, 1);
    }
  }
  const flips = offsets.map((offset) => {
    const before = bytes[offset];
    bytes[offset] ^= mask;
    return { offset, before, after: bytes[offset], mask };
  });
  await fs.writeFile(path, bytes);
  return { path, size: bytes.length, flips };
}

export const flipFileBytes = flipBytes;

/**
 * @template {{ close: () => any, open?: () => any }} T
 * @param {T} resource
 * @param {(resource: T) => any} [reopen]
 */
export async function unexpectedReopen(resource, reopen) {
  if (resource === null || typeof resource !== 'object' || typeof resource.close !== 'function') {
    throw new TypeError('resource must provide close()');
  }
  if (reopen !== undefined && typeof reopen !== 'function') throw new TypeError('reopen must be a function');
  if (reopen === undefined && typeof resource.open !== 'function') {
    throw new TypeError('reopen is required when resource has no open()');
  }
  await resource.close();
  return reopen === undefined ? resource.open() : reopen(resource);
}

export const reopenUnexpectedly = unexpectedReopen;

/**
 * Delays calls to a flush function or temporarily wraps an object's flush method.
 * The returned object wrapper is restored by calling the returned function.
 * @param {Function | { flush: Function }} target
 * @param {number} [delayMs=0]
 * @param {{ sleep?: (milliseconds: number) => Promise<void> }} [options={}]
 */
export function delayFlush(target, delayMs = 0, options = {}) {
  nonNegativeInteger(delayMs, 'delayMs');
  const sleep = options.sleep ?? ((milliseconds) => new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  }));
  if (typeof sleep !== 'function') throw new TypeError('sleep must be a function');
  const wrap = (flush) => async function delayedFlushCall(...args) {
    await sleep(delayMs);
    return flush.apply(this, args);
  };
  if (typeof target === 'function') return wrap(target);
  if (target === null || typeof target !== 'object' || typeof target.flush !== 'function') {
    throw new TypeError('target must be a flush function or provide flush()');
  }
  const original = target.flush;
  const wrapped = wrap(original);
  target.flush = wrapped;
  let restored = false;
  return () => {
    if (!restored && target.flush === wrapped) target.flush = original;
    restored = true;
  };
}

export const delayedFlush = delayFlush;

export class FaultInjector {
  /** @param {{ seed?: number }} [options={}] */
  constructor(options = {}) {
    this.seed = options.seed ?? 1;
    safeInteger(this.seed, 'seed');
  }

  truncateWalSuffix(path, bytes = 1) { return truncateWalSuffix(path, bytes); }
  flipBytes(path, options = {}) {
    if (typeof options === 'number' || Array.isArray(options)) return flipBytes(path, options);
    return flipBytes(path, { seed: this.seed, ...options });
  }
  unexpectedReopen(resource, reopen) { return unexpectedReopen(resource, reopen); }
  delayFlush(target, delayMs = 0, options = {}) { return delayFlush(target, delayMs, options); }
}

/** @param {string} source */
export function verifySqlRoundTrip(source) {
  const ast = parseSql(source);
  const canonical = astToSql(ast);
  assert.deepEqual(parseSql(canonical), ast);
  return { ast, canonical };
}

/** @param {string} source */
export function verifyPromQLRoundTrip(source) {
  const ast = parsePromQL(source);
  const canonical = formatPromQL(ast);
  assert.deepEqual(parsePromQL(canonical), ast);
  return { ast, canonical };
}

/**
 * Delta-debug contiguous chunks, then prove that no single remaining action can
 * be removed. Exceptions from the predicate count as reproduced failures.
 * @param {FuzzAction[]} actions
 * @param {FailurePredicate} predicate
 * @param {{ maxEvaluations?: number, onEvaluation?: (actions: FuzzAction[], failing: boolean) => void }} [options={}]
 * @returns {Promise<FuzzAction[]>}
 */
export async function shrinkActions(actions, predicate, options = {}) {
  if (!Array.isArray(actions)) throw new TypeError('actions must be an array');
  if (typeof predicate !== 'function') throw new TypeError('predicate must be a function');
  const maxEvaluations = positiveInteger(options.maxEvaluations ?? 10_000, 'maxEvaluations');
  let evaluations = 0;
  const fails = async (candidate) => {
    if (evaluations >= maxEvaluations) return false;
    evaluations += 1;
    let failing;
    try {
      failing = (await predicate(candidate)) === true;
    } catch {
      failing = true;
    }
    options.onEvaluation?.(candidate, failing);
    return failing;
  };
  if (!await fails(actions)) throw new RangeError('The original action sequence does not reproduce the failure');

  let result = actions.slice();
  let granularity = 2;
  while (result.length > 1 && evaluations < maxEvaluations) {
    const chunkSize = Math.ceil(result.length / granularity);
    let reduced = false;
    for (let start = 0; start < result.length; start += chunkSize) {
      const candidate = [...result.slice(0, start), ...result.slice(start + chunkSize)];
      if (candidate.length === result.length) continue;
      if (await fails(candidate)) {
        result = candidate;
        granularity = Math.max(2, granularity - 1);
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (granularity >= result.length) break;
      granularity = Math.min(result.length, granularity * 2);
    }
  }

  let index = 0;
  while (index < result.length && evaluations < maxEvaluations) {
    const candidate = [...result.slice(0, index), ...result.slice(index + 1)];
    if (await fails(candidate)) result = candidate;
    else index += 1;
  }
  return result;
}

export const shrinkSequence = shrinkActions;
export const shrink = shrinkActions;

/** @param {FuzzAction[]} actions @param {FailurePredicate} predicate @param {object} [options={}] */
export async function shrinkWithStats(actions, predicate, options = {}) {
  let evaluations = 0;
  const minimized = await shrinkActions(actions, async (candidate) => {
    evaluations += 1;
    return predicate(candidate);
  }, options);
  return { actions: minimized, evaluations, originalLength: actions.length };
}

export const minimizeReproducer = shrinkWithStats;

export class FuzzOracleError extends Error {
  /** @param {string} message @param {{ seed: number, actionIndex: number, action: FuzzAction, cause?: unknown }} details */
  constructor(message, details) {
    super(message, { cause: details.cause });
    this.name = 'FuzzOracleError';
    this.seed = details.seed;
    this.actionIndex = details.actionIndex;
    this.action = details.action;
    this.replay = `node benchmarks/fuzz-harness.mjs --seed ${details.seed} --steps ${details.actionIndex + 1}`;
  }
}

/** @param {Map<string, string>} model */
function sortedModelEntries(model) {
  return [...model].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

/** @param {AsyncIterable<[Buffer, Buffer]>} entries */
async function collectStrings(entries) {
  return (await Array.fromAsync(entries)).map(([key, value]) => [key.toString(), value.toString()]);
}

/** @param {Map<string, { labels: Record<string, string>, samples: Map<number, number> }>} model @param {Array<{ key: string, startTs: number, endTs: number }>} [tombstones=[]] */
function visibleModel(model, tombstones = []) {
  const visible = new Map();
  for (const [key, series] of model) {
    const seriesKey = canonicalSeriesKey(series.labels);
    const samples = new Map([...series.samples].filter(([timestamp]) => !tombstones.some((tombstone) => (
      tombstone.key === seriesKey && timestamp >= tombstone.startTs && timestamp <= tombstone.endTs
    ))));
    visible.set(key, { ...series, labels: { ...series.labels }, samples });
  }
  return visible;
}

/** @param {Map<string, { labels: Record<string, string>, samples: Map<number, number> }>} model @param {Array<{ key: string, startTs: number, endTs: number }>} [tombstones=[]] */
function rawSeries(model, tombstones = []) {
  return [...visibleModel(model, tombstones).values()].map((series) => ({
    labels: { ...series.labels },
    samples: [...series.samples].sort(([left], [right]) => left - right)
      .map(([timestamp, value]) => ({ timestamp, value })),
  })).filter((series) => series.samples.length > 0)
    .sort((left, right) => canonicalSeriesKey(left.labels).localeCompare(canonicalSeriesKey(right.labels)));
}

/** @param {Array<Map<string, { labels: Record<string, string>, samples: Map<number, number> }>>} models @param {FuzzAction} action @param {Array<{ key: string, startTs: number, endTs: number }>} tombstones */
function addTombstones(models, action, tombstones) {
  const keys = new Set();
  for (const model of models) {
    for (const series of model.values()) {
      if (series.labels.__name__ === action.metric && series.labels.host === action.labels.host) {
        keys.add(canonicalSeriesKey(series.labels));
      }
    }
  }
  for (const key of keys) tombstones.push({ key, startTs: action.startTs, endTs: action.endTs });
}

/** @param {Map<string, { labels: Record<string, string>, samples: Map<number, number> }>} raw @param {Map<string, { labels: Record<string, string>, samples: Map<number, number> }>} rollups @param {FuzzAction} action */
function applyRollup(raw, rollups, action) {
  for (const series of raw.values()) {
    const buckets = new Map();
    for (const [timestamp, value] of series.samples) {
      const bucket = Math.floor(timestamp / action.resolutionMs) * action.resolutionMs;
      let aggregate = buckets.get(bucket);
      if (aggregate === undefined) {
        aggregate = { count: 0, sum: 0, min: Number.POSITIVE_INFINITY, max: Number.NEGATIVE_INFINITY };
        buckets.set(bucket, aggregate);
      }
      aggregate.count += 1;
      aggregate.sum += value;
      aggregate.min = Math.min(aggregate.min, value);
      aggregate.max = Math.max(aggregate.max, value);
    }
    for (const aggregation of action.aggregations) {
      const labels = { ...series.labels, __rollup__: aggregation };
      const key = `${action.resolutionMs}:${canonicalSeriesKey(labels)}`;
      let target = rollups.get(key);
      if (target === undefined) {
        target = { labels, samples: new Map(), resolutionMs: action.resolutionMs };
        rollups.set(key, target);
      }
      for (const [timestamp, bucket] of buckets) {
        const value = aggregation === 'avg' ? bucket.sum / bucket.count : bucket[aggregation];
        target.samples.set(timestamp, value);
      }
    }
  }
}

/** @param {string} path */
async function resetFaultWal(path) {
  await fs.rm(path, { force: true });
  const writer = new WALWriter(path, { syncOnWrite: false });
  await writer.open();
  await writer.appendBatch([
    encodePut(1, Buffer.from('fault-a'), Buffer.from('one')),
    encodePut(2, Buffer.from('fault-b'), Buffer.from('two')),
    encodePut(3, Buffer.from('fault-c'), Buffer.from('three')),
  ]);
  await writer.close();
}

class FuzzRunContext {
  /** @param {number} seed @param {string} directory */
  constructor(seed, directory) {
    this.seed = seed;
    this.directory = directory;
    this.store = null;
    this.tree = null;
    this.db = null;
    this.cdc = null;
    this.view = new MaterializedView({
      groupBy: 'group',
      aggregates: {
        count: 'count',
        total: ['sum', 'amount'],
        minimum: ['min', 'amount'],
        maximum: ['max', 'amount'],
        average: ['avg', 'amount'],
      },
    });
    this.lsmModel = new Map();
    this.treeModel = new Map();
    this.rawModel = new Map();
    this.rollupModel = new Map();
    this.tombstones = [];
    this.cdcHistory = [];
    this.counts = {};
    this.verified = Object.fromEntries(FUZZ_DOMAINS.map((domain) => [domain, 0]));
  }

  async open() {
    await fs.mkdir(this.directory, { recursive: true });
    this.store = await LSMStore.open(join(this.directory, 'lsm'), {
      ...QUIET_STORE_OPTIONS,
      writeBufferSize: 256,
      l0FileTrigger: 2,
    });
    this.tree = await BPlusTree.open(join(this.directory, 'btree.db'), { syncOnWrite: false });
    this.db = await TSDB.open(join(this.directory, 'tsdb'), {
      syncOnWrite: false,
      maxHeadSamples: 32,
      blockDurationMs: 10_000,
      outOfOrderWindowMs: 10_000,
    });
    this.cdc = new CDCLog({ filePath: join(this.directory, 'cdc', 'changes.jsonl'), syncOnWrite: false });
    return this;
  }

  async close() {
    await this.store?.close().catch(() => undefined);
    await this.tree?.close().catch(() => undefined);
    await this.db?.close().catch(() => undefined);
    this.cdc?.close();
  }

  async verifyLsm() {
    assert.deepEqual(await collectStrings(this.store.scan()), sortedModelEntries(this.lsmModel));
    assert.equal(this.store.stats().backgroundError, null);
    this.verified.lsm += 1;
  }

  async verifyTree() {
    assert.deepEqual(await collectStrings(this.tree.scan()), sortedModelEntries(this.treeModel));
    assert.equal(this.tree.size, this.treeModel.size);
    this.verified.btree += 1;
  }

  async verifyTsdb() {
    assert.deepEqual(this.db.query([], 0, ALL_TIMESTAMP), rawSeries(this.rawModel, this.tombstones));
    for (const resolutionMs of [5, 10, 20]) {
      const expected = new Map([...this.rollupModel].filter(([, series]) => (
        series.resolutionMs === resolutionMs
      )));
      assert.deepEqual(
        this.db.query([], 0, ALL_TIMESTAMP, { resolutionMs }),
        rawSeries(expected, this.tombstones),
      );
    }
    this.verified.tsdb += 1;
  }

  verifyCdc() {
    const recomputed = MaterializedView.recompute(this.cdcHistory, this.view.definition);
    assert.deepEqual(this.view.rows(), recomputed.rows());
    assert.deepEqual(this.cdc.entries, this.cdcHistory);
    this.verified.cdc += 1;
  }

  /** @param {FuzzAction} action */
  async execute(action) {
    if (action === null || typeof action !== 'object' || typeof action.domain !== 'string'
      || typeof action.type !== 'string') {
      throw new TypeError('Each fuzz action must have domain and type strings');
    }
    this.counts[`${action.domain}.${action.type}`] = (this.counts[`${action.domain}.${action.type}`] ?? 0) + 1;
    if (action.domain === 'lsm') {
      if (action.type === 'put') {
        await this.store.put(action.key, action.value);
        this.lsmModel.set(action.key, action.value);
      } else if (action.type === 'delete') {
        await this.store.delete(action.key);
        this.lsmModel.delete(action.key);
      } else if (action.type === 'transaction') {
        const transaction = this.store.beginTransaction();
        for (const operation of action.operations) {
          if (operation.type === 'put') await transaction.put(operation.key, operation.value);
          else await transaction.delete(operation.key);
        }
        if (action.commit) {
          await transaction.commit();
          for (const operation of action.operations) {
            if (operation.type === 'put') this.lsmModel.set(operation.key, operation.value);
            else this.lsmModel.delete(operation.key);
          }
        } else {
          await transaction.rollback();
        }
      } else if (action.type === 'flush') {
        await this.store.flush();
      } else if (action.type === 'delayFlush') {
        await delayFlush(this.store.flush.bind(this.store), action.delayMs)();
      } else if (action.type === 'compact') {
        await this.store.compact({ full: true });
      } else if (action.type === 'reopen') {
        this.store = await unexpectedReopen(this.store, () => LSMStore.open(join(this.directory, 'lsm'), {
          ...QUIET_STORE_OPTIONS,
          writeBufferSize: 256,
          l0FileTrigger: 2,
        }));
      } else {
        throw new RangeError(`Unknown LSM action: ${action.type}`);
      }
      await this.verifyLsm();
      return;
    }
    if (action.domain === 'btree') {
      if (action.type === 'put') {
        await this.tree.put(action.key, action.value);
        this.treeModel.set(action.key, action.value);
      } else if (action.type === 'delete') {
        assert.equal(await this.tree.delete(action.key), this.treeModel.delete(action.key));
      } else if (action.type === 'flush') {
        await this.tree.flush();
      } else if (action.type === 'reopen') {
        this.tree = await unexpectedReopen(this.tree, () => BPlusTree.open(join(this.directory, 'btree.db')));
      } else {
        throw new RangeError(`Unknown B+Tree action: ${action.type}`);
      }
      await this.verifyTree();
      return;
    }
    if (action.domain === 'tsdb') {
      if (action.type === 'ingest') {
        await this.db.ingest(action.metric, action.labels, action.timestamp, action.value);
        const labels = { ...action.labels, __name__: action.metric };
        const key = canonicalSeriesKey(labels);
        let series = this.rawModel.get(key);
        if (series === undefined) {
          series = { labels, samples: new Map() };
          this.rawModel.set(key, series);
        }
        series.samples.set(action.timestamp, action.value);
      } else if (action.type === 'delete') {
        await this.db.deleteSeries([
          { label: '__name__', operator: '=', value: action.metric },
          { label: 'host', operator: '=', value: action.labels.host },
        ], action.startTs, action.endTs);
        addTombstones([this.rawModel, this.rollupModel], action, this.tombstones);
      } else if (action.type === 'flush') {
        await this.db.flush();
      } else if (action.type === 'compact') {
        await this.db.compact();
      } else if (action.type === 'rollup') {
        await this.db.downsample({
          resolutionMs: action.resolutionMs,
          aggregations: action.aggregations,
          startTs: 0,
          endTs: ALL_TIMESTAMP,
        });
        applyRollup(visibleModel(this.rawModel, this.tombstones), this.rollupModel, action);
      } else if (action.type === 'reopen') {
        this.db = await unexpectedReopen(this.db, () => TSDB.open(join(this.directory, 'tsdb'), {
          syncOnWrite: false,
          maxHeadSamples: 32,
          blockDurationMs: 10_000,
          outOfOrderWindowMs: 10_000,
        }));
      } else {
        throw new RangeError(`Unknown TSDB action: ${action.type}`);
      }
      await this.verifyTsdb();
      return;
    }
    if (action.domain === 'cdc') {
      if (action.type === 'put' || action.type === 'delete') {
        const event = action.type === 'put'
          ? this.cdc.put(action.key, action.value, { timestamp: this.cdc.nextLSN })
          : this.cdc.delete(action.key, { timestamp: this.cdc.nextLSN });
        this.cdcHistory.push(event);
        this.view.apply(event);
        if (action.duplicate === true) {
          assert.equal(this.cdc.ingest(event).applied, false);
          assert.equal(this.view.apply(event), false);
        }
      } else if (action.type === 'commit') {
        const event = this.cdc.commitTransaction(action.transactionId, { timestamp: this.cdc.nextLSN });
        this.cdcHistory.push(event);
        this.view.apply(event);
      } else if (action.type === 'reopen') {
        this.cdc = await unexpectedReopen(this.cdc, () => new CDCLog({
          filePath: join(this.directory, 'cdc', 'changes.jsonl'),
          syncOnWrite: false,
        }));
        this.view = MaterializedView.recompute(this.cdcHistory, this.view.definition);
      } else {
        throw new RangeError(`Unknown CDC action: ${action.type}`);
      }
      this.verifyCdc();
      return;
    }
    if (action.domain === 'query') {
      if (action.type === 'sql') verifySqlRoundTrip(action.source);
      else if (action.type === 'promql') verifyPromQLRoundTrip(action.source);
      else throw new RangeError(`Unknown query action: ${action.type}`);
      this.verified.query += 1;
      return;
    }
    if (action.domain === 'fault') {
      const path = join(this.directory, 'fault.wal');
      await resetFaultWal(path);
      if (action.type === 'truncateWal') await truncateWalSuffix(path, action.bytes);
      else if (action.type === 'flipBytes') await flipBytes(path, { count: action.count, seed: action.seed });
      else throw new RangeError(`Unknown fault action: ${action.type}`);
      const reader = new WALReader(path);
      const result = await reader.readAll();
      assert.ok(result.diagnostics.recoveredRecords <= 3);
      if (result.diagnostics.reason !== null) {
        await reader.truncateToValid();
        assert.equal((await reader.readAll()).diagnostics.reason, null);
      }
      this.verified.fault += 1;
      return;
    }
    throw new RangeError(`Unknown fuzz domain: ${action.domain}`);
  }

  summary() {
    return {
      lsmKeys: this.lsmModel.size,
      btreeKeys: this.treeModel.size,
      rawSeries: rawSeries(this.rawModel, this.tombstones).length,
      rollupSeries: rawSeries(this.rollupModel, this.tombstones).length,
      cdcEvents: this.cdcHistory.length,
    };
  }
}

export class FuzzHarness {
  /** @param {{ seed?: number, steps?: number, domains?: string[], directory?: string,
 *   cleanup?: boolean, keepDirectory?: boolean }} [options={}] */
  constructor(options = {}) {
    this.options = { ...options };
    this.seed = options.seed ?? 1;
    this.steps = nonNegativeInteger(options.steps ?? 100, 'steps');
    safeInteger(this.seed, 'seed');
    this.domains = normalizeDomains(options.domains ?? [...FUZZ_DOMAINS]);
  }

  generateActions() {
    return generateActionSequence({ seed: this.seed, steps: this.steps, domains: this.domains });
  }

  /** @param {FuzzAction[]} [actions] */
  async run(actions = this.generateActions()) {
    if (!Array.isArray(actions)) throw new TypeError('actions must be an array');
    const ownedDirectory = this.options.directory === undefined;
    const directory = this.options.directory ?? await fs.mkdtemp(join(tmpdir(), 'aegis-fuzz-'));
    const cleanup = this.options.cleanup ?? (ownedDirectory && this.options.keepDirectory !== true);
    const context = new FuzzRunContext(this.seed, directory);
    try {
      await context.open();
      for (let index = 0; index < actions.length; index += 1) {
        try {
          await context.execute(actions[index]);
        } catch (error) {
          if (error instanceof FuzzOracleError) throw error;
          throw new FuzzOracleError(
            `Fuzz action ${index} failed for seed ${this.seed}: ${actions[index].domain}.${actions[index].type}`,
            { seed: this.seed, actionIndex: index, action: actions[index], cause: error },
          );
        }
      }
      return {
        ok: true,
        seed: this.seed,
        steps: actions.length,
        domains: this.domains.slice(),
        actions: actions.map((action) => ({ ...action })),
        counts: { ...context.counts },
        verified: { ...context.verified },
        final: context.summary(),
        ...(cleanup ? {} : { directory }),
      };
    } finally {
      await context.close();
      if (cleanup) await fs.rm(directory, { recursive: true, force: true });
    }
  }
}

/** @param {ConstructorParameters<typeof FuzzHarness>[0] & { actions?: FuzzAction[] }} [options={}] */
export async function runFuzzHarness(options = {}) {
  const harness = new FuzzHarness(options);
  return harness.run(options.actions);
}

export const runFuzz = runFuzzHarness;

/** @param {{ seeds?: number[], steps?: number, domains?: string[], continueOnFailure?: boolean }} [options={}] */
export async function runMultiSeedSweep(options = {}) {
  const seeds = options.seeds ?? [1, 2, 3, 4, 5];
  if (!Array.isArray(seeds) || seeds.length === 0) throw new RangeError('seeds must be a non-empty array');
  const runs = [];
  const failures = [];
  for (const seed of seeds) {
    try {
      runs.push(await runFuzzHarness({ seed, steps: options.steps ?? 40, domains: options.domains }));
    } catch (error) {
      if (options.continueOnFailure !== true) throw error;
      failures.push({ seed, error: String(error), action: error.action ?? null });
    }
  }
  return { ok: failures.length === 0, seeds: seeds.slice(), steps: options.steps ?? 40, runs, failures };
}

export const sweepSeeds = runMultiSeedSweep;

/** @param {string[]} argv */
export function parseArguments(argv) {
  const options = { seed: 1, steps: 100, domains: [...FUZZ_DOMAINS], keepDirectory: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const [name, inlineValue] = argument.split('=', 2);
    if (name === '--help' || name === '-h') {
      options.help = true;
      continue;
    }
    if (name === '--keep') {
      options.keepDirectory = true;
      continue;
    }
    if (!['--seed', '--steps', '--domains'].includes(name)) throw new RangeError(`Unknown option: ${argument}`);
    const value = inlineValue ?? argv[++index];
    if (value === undefined || value.startsWith('--')) throw new RangeError(`${name} requires a value`);
    if (name === '--seed') {
      if (!/^-?\d+$/.test(value)) throw new RangeError('--seed must be a safe integer');
      options.seed = Number(value);
      safeInteger(options.seed, 'seed');
    } else if (name === '--steps') {
      if (!/^\d+$/.test(value)) throw new RangeError('--steps must be a non-negative safe integer');
      options.steps = Number(value);
      nonNegativeInteger(options.steps, 'steps');
    } else {
      options.domains = normalizeDomains(value.split(','));
    }
  }
  return options;
}

const HELP = `Usage: node benchmarks/fuzz-harness.mjs [options]\n\nOptions:\n  --seed <n>       Deterministic seed (default: 1)\n  --steps <k>      Number of generated actions (default: 100)\n  --domains <list> Comma-separated lsm,btree,tsdb,cdc,query,fault or all\n  --keep           Preserve the temporary reproducer directory\n  --help           Show this help\n`;

const invokedPath = process.argv[1] === undefined ? null : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(HELP);
    } else {
      const report = await runFuzzHarness(options);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    }
  } catch (error) {
    const details = {
      ok: false,
      error: String(error),
      seed: error.seed,
      actionIndex: error.actionIndex,
      action: error.action,
      replay: error.replay,
    };
    process.stderr.write(`${JSON.stringify(details, null, 2)}\n`);
    process.exitCode = 1;
  }
}
