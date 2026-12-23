import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { LSMStore } from '../src/storage/lsm-store.mjs';
import {
  SeededRandom,
  assertPositiveMetrics,
  latencyMetrics,
  positive,
  temporaryBenchmarkDirectory,
} from './lib.mjs';

export const YCSB_SCALES = Object.freeze({
  quick: Object.freeze({ recordCount: 48, operationCount: 100, maxScanLength: 8 }),
  full: Object.freeze({ recordCount: 2_000, operationCount: 5_000, maxScanLength: 100 }),
});

export const WORKLOADS = Object.freeze({
  A: Object.freeze({ name: 'A', description: 'Update-heavy', mix: Object.freeze({ read: 0.50, update: 0.50 }) }),
  B: Object.freeze({ name: 'B', description: 'Read-mostly', mix: Object.freeze({ read: 0.95, update: 0.05 }) }),
  C: Object.freeze({ name: 'C', description: 'Read-only', mix: Object.freeze({ read: 1 }) }),
  D: Object.freeze({ name: 'D', description: 'Read-latest', mix: Object.freeze({ read: 0.95, insert: 0.05 }) }),
  E: Object.freeze({ name: 'E', description: 'Short range scan', mix: Object.freeze({ scan: 0.95, insert: 0.05 }) }),
  F: Object.freeze({ name: 'F', description: 'Read-modify-write', mix: Object.freeze({ read: 0.50, rmw: 0.50 }) }),
});

/** @param {number} index @returns {string} */
export function formatYCSBKey(index) {
  if (!Number.isSafeInteger(index) || index < 0) throw new RangeError('key index must be non-negative');
  return `user${String(index).padStart(12, '0')}`;
}

export class UniformKeyGenerator {
  /** @param {number} keyCount @param {number|SeededRandom} [seed=1] */
  constructor(keyCount, seed = 1) {
    if (!Number.isSafeInteger(keyCount) || keyCount < 1) {
      throw new RangeError('keyCount must be a positive safe integer');
    }
    this.keyCount = keyCount;
    this.random = seed instanceof SeededRandom ? seed : new SeededRandom(seed);
  }

  /** @returns {number} A zero-based key index. */
  nextKey() { return this.random.int(this.keyCount); }
  next() { return this.nextKey(); }
}

export class ZipfianKeyGenerator extends UniformKeyGenerator {
  /** @param {number} keyCount @param {number|SeededRandom} [seed=1] @param {number} [theta=0.99] */
  constructor(keyCount, seed = 1, theta = 0.99) {
    super(keyCount, seed);
    if (typeof theta !== 'number' || !Number.isFinite(theta) || theta <= 0) {
      throw new RangeError('theta must be a positive finite number');
    }
    this.theta = theta;
    this.cumulative = new Float64Array(keyCount);
    let total = 0;
    for (let index = 0; index < keyCount; index += 1) {
      total += 1 / ((index + 1) ** theta);
      this.cumulative[index] = total;
    }
    this.total = total;
  }

  /** @returns {number} A zero-based Zipfian-distributed key index. */
  nextKey() {
    const target = this.random.next() * this.total;
    let low = 0;
    let high = this.keyCount - 1;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.cumulative[middle] < target) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}

/** @param {string} workload @param {number} count @param {SeededRandom} random @returns {string[]} */
export function buildOperationSchedule(workload, count, random) {
  const definition = WORKLOADS[workload];
  if (definition === undefined) throw new RangeError(`Unknown YCSB workload: ${workload}`);
  if (!Number.isSafeInteger(count) || count < 1) throw new RangeError('operation count must be positive');
  const schedule = [];
  const allocations = Object.entries(definition.mix).map(([operation, fraction]) => {
    const ideal = count * fraction;
    return { operation, count: Math.floor(ideal), remainder: ideal - Math.floor(ideal) };
  });
  let remaining = count - allocations.reduce((total, allocation) => total + allocation.count, 0);
  const remainderOrder = [...allocations].sort((left, right) => right.remainder - left.remainder);
  for (let index = 0; remaining > 0; index = (index + 1) % remainderOrder.length) {
    remainderOrder[index].count += 1;
    remaining -= 1;
  }
  for (const allocation of allocations) {
    for (let index = 0; index < allocation.count; index += 1) schedule.push(allocation.operation);
  }
  for (let index = schedule.length - 1; index > 0; index -= 1) {
    const other = random.int(index + 1);
    [schedule[index], schedule[other]] = [schedule[other], schedule[index]];
  }
  return schedule;
}

/** @param {string} mode @param {object} [overrides={}] @returns {{recordCount: number, operationCount: number, maxScanLength: number}} */
function scaleFor(mode, overrides) {
  if (!Object.hasOwn(YCSB_SCALES, mode)) throw new RangeError(`Unknown benchmark mode: ${mode}`);
  const scale = { ...YCSB_SCALES[mode], ...overrides };
  for (const name of ['recordCount', 'operationCount', 'maxScanLength']) {
    if (!Number.isSafeInteger(scale[name]) || scale[name] < 1) {
      throw new RangeError(`${name} must be a positive safe integer`);
    }
  }
  return scale;
}

/** @param {import('../src/storage/lsm-store.mjs').LSMStore} store @param {number} index */
async function warmCache(store, index) {
  await store.get(formatYCSBKey(index));
}

/**
 * Run one YCSB workload against a fresh LSMStore.
 * @param {string} workload
 * @param {{mode?: string, seed?: number, directory?: string, distribution?: 'zipfian'|'uniform', recordCount?: number, operationCount?: number, maxScanLength?: number}} [options={}]
 */
export async function runYCSBWorkload(workload, options = {}) {
  const definition = WORKLOADS[workload];
  if (definition === undefined) throw new RangeError(`Unknown YCSB workload: ${workload}`);
  const mode = options.mode ?? 'quick';
  const scale = scaleFor(mode, {
    ...(options.recordCount === undefined ? {} : { recordCount: options.recordCount }),
    ...(options.operationCount === undefined ? {} : { operationCount: options.operationCount }),
    ...(options.maxScanLength === undefined ? {} : { maxScanLength: options.maxScanLength }),
  });
  const seed = options.seed ?? 0xae615;
  if (!Number.isSafeInteger(seed)) throw new TypeError('seed must be a safe integer');
  const distribution = options.distribution ?? 'zipfian';
  if (!['uniform', 'zipfian'].includes(distribution)) throw new RangeError('distribution must be uniform or zipfian');
  const ownedDirectory = options.directory === undefined;
  const directory = options.directory ?? await temporaryBenchmarkDirectory('aegis-ycsb-');
  let store;
  try {
    store = await LSMStore.open(join(directory, `workload-${workload}`), {
      backgroundFlush: false,
      backgroundCompaction: false,
      syncOnWrite: false,
      closeFlush: false,
      writeBufferSize: 256 * 1024,
      blockCacheSize: 2 * 1024 * 1024,
    });
    const valueFor = (index) => `value-${index.toString(36)}-${'x'.repeat(48)}`;
    for (let index = 0; index < scale.recordCount; index += 1) {
      await store.put(formatYCSBKey(index), valueFor(index));
    }
    await store.flush();
    for (let index = 0; index < Math.min(16, scale.recordCount); index += 1) await warmCache(store, index);
    store.blockCache.resetStats();

    const random = new SeededRandom(seed);
    const keyRandom = new SeededRandom(seed ^ 0x9e3779b9);
    const generator = distribution === 'zipfian'
      ? new ZipfianKeyGenerator(scale.recordCount, keyRandom, 0.99)
      : new UniformKeyGenerator(scale.recordCount, keyRandom);
    const schedule = buildOperationSchedule(workload, scale.operationCount, random);
    const operations = { read: 0, update: 0, insert: 0, scan: 0, rmw: 0 };
    const latencies = [];
    const memoryStarted = process.memoryUsage();
    const statsStarted = store.stats();
    let recordCount = scale.recordCount;
    let logicalWriteBytes = 0;
    const started = performance.now();

    for (let operationIndex = 0; operationIndex < schedule.length; operationIndex += 1) {
      const operation = schedule[operationIndex];
      const operationStarted = performance.now();
      if (operation === 'read') {
        let keyIndex;
        if (workload === 'D') {
          keyIndex = recordCount - 1 - Math.floor((keyRandom.next() ** 3) * recordCount);
        } else {
          keyIndex = generator.nextKey();
        }
        await store.get(formatYCSBKey(keyIndex));
      } else if (operation === 'update') {
        const key = formatYCSBKey(generator.nextKey());
        const value = `update-${operationIndex}-${valueFor(operationIndex)}`;
        await store.put(key, value);
        logicalWriteBytes += Buffer.byteLength(key) + Buffer.byteLength(value);
      } else if (operation === 'insert') {
        const key = formatYCSBKey(recordCount);
        const value = valueFor(recordCount + operationIndex);
        await store.put(key, value);
        logicalWriteBytes += Buffer.byteLength(key) + Buffer.byteLength(value);
        recordCount += 1;
      } else if (operation === 'scan') {
        const first = generator.nextKey();
        const length = 1 + random.int(Math.min(scale.maxScanLength, recordCount - first));
        const entries = await Array.fromAsync(store.scan(
          formatYCSBKey(first),
          formatYCSBKey(first + length),
          { inclusiveEnd: false, limit: length },
        ));
        if (entries.length === 0) throw new Error('YCSB scan unexpectedly returned no entries');
      } else if (operation === 'rmw') {
        const key = formatYCSBKey(generator.nextKey());
        const transaction = store.beginTransaction();
        try {
          const current = await transaction.get(key);
          const value = `rmw-${operationIndex}-${current?.length ?? 0}`;
          await transaction.put(key, value);
          await transaction.commit();
          logicalWriteBytes += Buffer.byteLength(key) + Buffer.byteLength(value);
        } catch (error) {
          if (transaction.active) await transaction.rollback();
          throw error;
        }
      } else {
        throw new Error(`Unsupported scheduled operation: ${operation}`);
      }
      operations[operation] += 1;
      latencies.push(positive(performance.now() - operationStarted));
    }

    const durationMs = positive(performance.now() - started);
    await store.flush();
    const memoryFinished = process.memoryUsage();
    const statsFinished = store.stats();
    const cache = statsFinished.blockCache;
    const physicalWriteBytes = Math.max(0,
      (statsFinished.writes.walBytesWritten - statsStarted.writes.walBytesWritten)
      + (statsFinished.flush.bytesFlushed - statsStarted.flush.bytesFlushed)
      + (statsFinished.compaction.bytesWritten - statsStarted.compaction.bytesWritten));
    const metrics = {
      opsPerSec: positive(scale.operationCount * 1000 / durationMs),
      durationMs,
      ...latencyMetrics(latencies),
      writeAmplification: logicalWriteBytes === 0 ? 1 : positive(physicalWriteBytes / logicalWriteBytes),
      blockCacheHitRate: cache.lookups === 0 ? 1 : positive(cache.hits / cache.lookups),
      rssDeltaBytes: Math.max(1, Math.abs(memoryFinished.rss - memoryStarted.rss)),
      heapDeltaBytes: Math.max(1, Math.abs(memoryFinished.heapUsed - memoryStarted.heapUsed)),
    };
    assertPositiveMetrics(metrics);
    return {
      workload,
      description: definition.description,
      mode,
      seed,
      distribution,
      recordCount,
      operationCount: scale.operationCount,
      operations,
      metrics,
      storage: {
        logicalWriteBytes,
        physicalWriteBytes,
        blockCache: cache,
        compaction: statsFinished.compaction,
      },
    };
  } finally {
    await store?.close();
    if (ownedDirectory) await fs.rm(directory, { recursive: true, force: true });
  }
}

/** @param {{mode?: string, seed?: number, directory?: string, distribution?: 'zipfian'|'uniform', recordCount?: number, operationCount?: number, maxScanLength?: number}} [options={}] */
export async function runYCSBBenchmark(options = {}) {
  const ownedDirectory = options.directory === undefined;
  const directory = options.directory ?? await temporaryBenchmarkDirectory('aegis-ycsb-suite-');
  try {
    const workloads = [];
    let index = 0;
    for (const workload of Object.keys(WORKLOADS)) {
      workloads.push(await runYCSBWorkload(workload, {
        ...options,
        directory,
        seed: (options.seed ?? 0xae615) + index * 1_001,
      }));
      index += 1;
    }
    return { mode: options.mode ?? 'quick', workloads };
  } finally {
    if (ownedDirectory) await fs.rm(directory, { recursive: true, force: true });
  }
}

export const runWorkload = runYCSBWorkload;
export const runBenchmark = runYCSBBenchmark;
