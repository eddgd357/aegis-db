#!/usr/bin/env node

import { promises as fs } from 'node:fs';
import { arch, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import {
  SeededRandom,
  formatNumber,
  latencyMetrics,
  measureAsync,
  positive,
  temporaryBenchmarkDirectory,
} from './lib.mjs';
import { runRaftBenchmark } from './raft-bench.mjs';
import { UniformKeyGenerator, formatYCSBKey } from './ycsb.mjs';

const BENCHMARK_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const INSTANT_EXPRESSION = 'telemetry{host="host-000"}';
const RANGE_EXPRESSION = 'avg by (region) (avg_over_time(telemetry[5m]))';

export const STRESS_SCALES = Object.freeze({
  quick: Object.freeze({
    recordCount: 256,
    valueBytes: 1_024,
    operationCount: 600,
    blockCacheSize: 16 * 1_024,
    writeBufferSize: 64 * 1_024,
    flushEvery: 64,
    l1MaxBytes: 64 * 1_024,
    targetFileSizeBase: 32 * 1_024,
    maxCacheHitRate: 0.35,
    scanEpochCount: 5,
    scansPerEpoch: 20,
    maxScanLength: 8,
    seriesCount: 8,
    samplesPerSeries: 128,
    instantQueryCount: 12,
    rangeQueryCount: 12,
    raftOperationCount: 64,
    raftInFlight: 16,
  }),
  full: Object.freeze({
    recordCount: 10_000,
    valueBytes: 1_536,
    operationCount: 20_000,
    blockCacheSize: 128 * 1_024,
    writeBufferSize: 256 * 1_024,
    flushEvery: 256,
    l1MaxBytes: 256 * 1_024,
    targetFileSizeBase: 128 * 1_024,
    maxCacheHitRate: 0.25,
    scanEpochCount: 5,
    scansPerEpoch: 2_000,
    maxScanLength: 16,
    seriesCount: 64,
    samplesPerSeries: 1_000,
    instantQueryCount: 200,
    rangeQueryCount: 200,
    raftOperationCount: 500,
    raftInFlight: 64,
  }),
});

/** @param {string} mode @param {object} options @returns {Record<string, number>} */
function stressScale(mode, options) {
  if (!Object.hasOwn(STRESS_SCALES, mode)) throw new RangeError(`Unknown stress mode: ${mode}`);
  const scale = { ...STRESS_SCALES[mode] };
  for (const name of Object.keys(scale)) {
    if (options[name] !== undefined) scale[name] = options[name];
    if (name === 'maxCacheHitRate') continue;
    if (!Number.isSafeInteger(scale[name]) || scale[name] < 1) {
      throw new RangeError(`${name} must be a positive safe integer`);
    }
  }
  if (typeof scale.maxCacheHitRate !== 'number' || !Number.isFinite(scale.maxCacheHitRate)
    || scale.maxCacheHitRate <= 0 || scale.maxCacheHitRate > 1) {
    throw new RangeError('maxCacheHitRate must be in (0, 1]');
  }
  if (scale.valueBytes < 1_024 || scale.valueBytes > 2_048) {
    throw new RangeError('valueBytes must be between 1 and 2 KiB');
  }
  if (scale.instantQueryCount < 2 || scale.rangeQueryCount < 2) {
    throw new RangeError('TSDB query counts must include one cold and at least one warm query');
  }
  return scale;
}

/** @param {number} index @param {number} bytes @returns {Buffer} */
function stressValue(index, bytes) {
  const random = new SeededRandom(index ^ 0x51f15e);
  const value = Buffer.allocUnsafe(bytes);
  for (let offset = 0; offset < bytes; offset += 4) {
    value.writeUInt32LE(random.nextUint32(), Math.min(offset, bytes - 4));
  }
  return value;
}

/** @param {number} bytes @param {number} denominator @returns {number} */
function amplification(bytes, denominator) {
  return denominator === 0 ? 0 : bytes / denominator;
}

/** @param {object} before @param {object} after @param {number} logicalWriteBytes @param {number} logicalReadBytes */
function storageAccounting(before, after, logicalWriteBytes, logicalReadBytes) {
  const walWriteBytes = after.writes.walBytesWritten - before.writes.walBytesWritten;
  const flushWriteBytes = after.flush.bytesFlushed - before.flush.bytesFlushed;
  const compactionReadBytes = after.compaction.bytesRead - before.compaction.bytesRead;
  const compactionWriteBytes = after.compaction.bytesWritten - before.compaction.bytesWritten;
  const component = (readBytes, writeBytes) => ({
    readBytes,
    writeBytes,
    readAmplification: amplification(readBytes, logicalWriteBytes),
    writeAmplification: amplification(writeBytes, logicalWriteBytes),
  });
  const wal = component(0, walWriteBytes);
  const flush = component(0, flushWriteBytes);
  const compaction = component(compactionReadBytes, compactionWriteBytes);
  const totalReadBytes = wal.readBytes + flush.readBytes + compaction.readBytes;
  const totalWriteBytes = wal.writeBytes + flush.writeBytes + compaction.writeBytes;
  return {
    logicalWriteBytes,
    logicalReadBytes,
    readAmplification: amplification(totalReadBytes, logicalWriteBytes),
    writeAmplification: amplification(totalWriteBytes, logicalWriteBytes),
    readBytes: { wal: wal.readBytes, flush: flush.readBytes, compaction: compaction.readBytes, total: totalReadBytes },
    writeBytes: { wal: wal.writeBytes, flush: flush.writeBytes, compaction: compaction.writeBytes, total: totalWriteBytes },
    components: { wal, flush, compaction },
  };
}

/** @param {Array<{level: number, fileCount: number, bytes: number}>} levels */
function compactLevels(levels) {
  return levels.map((level) => ({ level: level.level, fileCount: level.fileCount, bytes: level.bytes }));
}

/**
 * Populate a tiny-cache LSM, force leveled compaction, and run cold uniform reads.
 * @param {{mode?: 'quick'|'full', seed?: number, directory?: string, recordCount?: number, operationCount?: number, blockCacheSize?: number}} [options={}]
 */
export async function runColdDiskStress(options = {}) {
  const mode = options.mode ?? 'full';
  const scale = stressScale(mode, options);
  const seed = options.seed ?? 0xc01d;
  if (!Number.isSafeInteger(seed)) throw new TypeError('seed must be a safe integer');
  const ownedDirectory = options.directory === undefined;
  const directory = options.directory ?? await temporaryBenchmarkDirectory('aegis-cold-disk-');
  let store;
  try {
    store = await LSMStore.open(directory, {
      backgroundFlush: false,
      backgroundCompaction: false,
      syncOnWrite: false,
      closeFlush: false,
      writeBufferSize: scale.writeBufferSize,
      blockCacheSize: scale.blockCacheSize,
      l0FileTrigger: 2,
      l1MaxBytes: scale.l1MaxBytes,
      levelMultiplier: 4,
      targetFileSizeBase: scale.targetFileSizeBase,
      compression: 'none',
    });
    const initialStats = store.stats();
    let logicalWriteBytes = 0;
    const ingestStarted = performance.now();
    for (let index = 0; index < scale.recordCount; index += 1) {
      const key = formatYCSBKey(index);
      const value = stressValue(index, scale.valueBytes);
      await store.put(key, value);
      logicalWriteBytes += Buffer.byteLength(key) + value.byteLength;
      if ((index + 1) % scale.flushEvery === 0) {
        await store.flush();
        await store.compact();
      }
    }
    await store.flush();
    await store.compact({ full: true });
    const ingestDurationMs = positive(performance.now() - ingestStarted);
    const afterIngest = store.stats();
    const levels = compactLevels(afterIngest.levels);
    const deepestLevel = levels.reduce((maximum, level) => level.fileCount > 0 ? Math.max(maximum, level.level) : maximum, 0);
    if (deepestLevel < 2) throw new Error(`Cold-disk data did not reach L2; deepest occupied level is L${deepestLevel}`);

    store.blockCache.clear();
    store.blockCache.resetStats();
    const random = new UniformKeyGenerator(scale.recordCount, seed);
    const latencies = [];
    let logicalReadBytes = 0;
    const memoryStarted = process.memoryUsage();
    const readStarted = performance.now();
    for (let index = 0; index < scale.operationCount; index += 1) {
      const keyIndex = random.nextKey();
      const key = formatYCSBKey(keyIndex);
      const operationStarted = performance.now();
      const value = await store.get(key);
      latencies.push(positive(performance.now() - operationStarted));
      if (value === null) throw new Error(`Cold-disk read lost ${key}`);
      logicalReadBytes += Buffer.byteLength(key) + value.byteLength;
    }
    const durationMs = positive(performance.now() - readStarted);
    const memoryFinished = process.memoryUsage();
    const finalStats = store.stats();
    const cache = finalStats.blockCache;
    const cacheHitRate = cache.lookups === 0 ? 0 : cache.hits / cache.lookups;
    if (cache.lookups === 0 || cacheHitRate > scale.maxCacheHitRate) {
      throw new Error(`Tiny-cache verification failed: ${cache.hits}/${cache.lookups} hits (${cacheHitRate})`);
    }
    const memorySoak = await runMemorySoak(store, { ...scale, seed: seed ^ 0x5ca1 });
    return {
      benchmark: 'cold-disk-ycsb',
      mode,
      seed,
      recordCount: scale.recordCount,
      valueBytes: scale.valueBytes,
      operationCount: scale.operationCount,
      deepestLevel,
      metrics: {
        ingestDurationMs,
        ingestRecordsPerSecond: positive(scale.recordCount * 1000 / ingestDurationMs),
        durationMs,
        opsPerSec: positive(scale.operationCount * 1000 / durationMs),
        ...latencyMetrics(latencies),
        blockCacheHitRate: cacheHitRate,
        blockReadAmplification: cache.misses / scale.operationCount,
        rssDeltaBytes: memoryFinished.rss - memoryStarted.rss,
        heapDeltaBytes: memoryFinished.heapUsed - memoryStarted.heapUsed,
      },
      storage: {
        ...storageAccounting(initialStats, afterIngest, logicalWriteBytes, logicalReadBytes),
        blockCache: cache,
        levels,
        sstables: { fileCount: afterIngest.sstables.fileCount, bytes: afterIngest.sstables.bytes },
        flush: afterIngest.flush,
        compaction: afterIngest.compaction,
      },
      memorySoak,
    };
  } finally {
    await store?.close();
    if (ownedDirectory) await fs.rm(directory, { recursive: true, force: true });
  }
}

/**
 * Run five consecutive Workload E epochs with 95% scans and 5% inserts.
 * @param {LSMStore} store @param {Record<string, number>} scale
 */
export async function runMemorySoak(store, scale) {
  const random = new SeededRandom(scale.seed);
  let recordCount = scale.recordCount;
  const epochs = [];
  for (let epoch = 0; epoch < scale.scanEpochCount; epoch += 1) {
    const memoryStarted = process.memoryUsage();
    const cacheStarted = store.blockCache.stats;
    const latencies = [];
    let scannedEntries = 0;
    let inserts = 0;
    const started = performance.now();
    for (let scan = 0; scan < scale.scansPerEpoch; scan += 1) {
      const first = random.int(recordCount);
      const length = 1 + random.int(Math.min(scale.maxScanLength, recordCount - first));
      const operationStarted = performance.now();
      const entries = await Array.fromAsync(store.scan(
        formatYCSBKey(first),
        formatYCSBKey(first + length),
        { inclusiveEnd: false, limit: length },
      ));
      latencies.push(positive(performance.now() - operationStarted));
      if (entries.length === 0) throw new Error('Workload E scan returned no entries');
      scannedEntries += entries.length;
      if ((scan + 1) % 20 === 0) {
        const key = formatYCSBKey(recordCount);
        await store.put(key, stressValue(recordCount, scale.valueBytes));
        recordCount += 1;
        inserts += 1;
      }
    }
    const durationMs = positive(performance.now() - started);
    const memoryFinished = process.memoryUsage();
    const cacheFinished = store.blockCache.stats;
    const lookups = cacheFinished.lookups - cacheStarted.lookups;
    const hits = cacheFinished.hits - cacheStarted.hits;
    epochs.push({
      epoch: epoch + 1,
      scans: scale.scansPerEpoch,
      inserts,
      scannedEntries,
      durationMs,
      scansPerSecond: positive(scale.scansPerEpoch * 1000 / durationMs),
      ...latencyMetrics(latencies),
      blockCacheHitRate: lookups === 0 ? 0 : hits / lookups,
      startHeapUsedBytes: memoryStarted.heapUsed,
      endHeapUsedBytes: memoryFinished.heapUsed,
      heapDeltaBytes: memoryFinished.heapUsed - memoryStarted.heapUsed,
      startRssBytes: memoryStarted.rss,
      endRssBytes: memoryFinished.rss,
      rssDeltaBytes: memoryFinished.rss - memoryStarted.rss,
    });
    await store.flush();
    await store.compact();
  }
  const first = epochs[0];
  const last = epochs.at(-1);
  const heapGrowthBytes = last.endHeapUsedBytes - first.startHeapUsedBytes;
  const rssGrowthBytes = last.endRssBytes - first.startRssBytes;
  const toleranceBytes = 16 * 1_024 * 1_024;
  const assessment = Math.abs(heapGrowthBytes) <= toleranceBytes
    ? 'plateau'
    : heapGrowthBytes > 0 ? 'growing' : 'decreasing';
  return {
    workload: 'E',
    description: 'Short range scans with 5% inserts',
    epochCount: epochs.length,
    scansPerEpoch: scale.scansPerEpoch,
    totalScans: epochs.reduce((total, epoch) => total + epoch.scans, 0),
    totalInserts: epochs.reduce((total, epoch) => total + epoch.inserts, 0),
    finalRecordCount: recordCount,
    heapGrowthBytes,
    rssGrowthBytes,
    toleranceBytes,
    assessment,
    epochs,
  };
}

/** @param {number} series @param {number} sample @param {number} baseTimestamp */
function telemetryRecord(series, sample, baseTimestamp) {
  return {
    metric: 'telemetry',
    labels: { host: `host-${String(series).padStart(3, '0')}`, region: `region-${series % 3}` },
    timestamp: baseTimestamp + sample * 1_000,
    value: 50 + Math.sin((sample + series) / 11) * 20 + Math.cos(sample / 37) * 5,
  };
}

/** @param {PromQLExecutor} executor @param {string} expression @param {number} time @param {number} count @param {number} expectedResults */
async function measureColdAndWarm(executor, expression, time, count, expectedResults) {
  const execute = () => executor.executeInstant(expression, { time });
  const cold = await measureAsync(execute);
  if (cold.value.resultType !== 'vector' || cold.value.result.length !== expectedResults) {
    throw new Error(`Unexpected result for ${expression}`);
  }
  const warmSamples = [];
  for (let iteration = 1; iteration < count; iteration += 1) {
    const measured = await measureAsync(execute);
    if (measured.value.result.length !== expectedResults) throw new Error(`Unstable result for ${expression}`);
    warmSamples.push(measured.elapsedMs);
  }
  return { queryCount: count, coldQueryMs: cold.elapsedMs, warmQueryCount: warmSamples.length, warm: latencyMetrics(warmSamples) };
}

/** @param {{mode?: 'quick'|'full', directory?: string, seriesCount?: number, samplesPerSeries?: number, instantQueryCount?: number, rangeQueryCount?: number}} [options={}] */
export async function runTSDBStress(options = {}) {
  const mode = options.mode ?? 'full';
  const scale = stressScale(mode, options);
  const ownedDirectory = options.directory === undefined;
  const directory = options.directory ?? await temporaryBenchmarkDirectory('aegis-tsdb-stress-');
  let db;
  try {
    const totalSamples = scale.seriesCount * scale.samplesPerSeries;
    db = await TSDB.open(directory, {
      syncOnWrite: false,
      maxHeadSamples: totalSamples + 1,
      blockDurationMs: 24 * 60 * 60 * 1000,
      outOfOrderWindowMs: 24 * 60 * 60 * 1000,
    });
    const baseTimestamp = 1_700_000_000_000;
    const ingestStarted = performance.now();
    for (let sample = 0; sample < scale.samplesPerSeries; sample += 1) {
      const batch = [];
      for (let series = 0; series < scale.seriesCount; series += 1) {
        batch.push(telemetryRecord(series, sample, baseTimestamp));
      }
      if (await db.ingestBatch(batch) !== scale.seriesCount) throw new Error('TSDB stress ingest lost samples');
    }
    const ingestDurationMs = positive(performance.now() - ingestStarted);
    const endTimestamp = baseTimestamp + (scale.samplesPerSeries - 1) * 1_000;
    const executor = new PromQLExecutor(db, { lookbackMs: 300_000 });
    const instant = await measureColdAndWarm(executor, INSTANT_EXPRESSION, endTimestamp, scale.instantQueryCount, 1);
    const rangeAggregation = await measureColdAndWarm(executor, RANGE_EXPRESSION, endTimestamp, scale.rangeQueryCount, 3);
    return {
      benchmark: 'tsdb-stress',
      mode,
      seriesCount: scale.seriesCount,
      samplesPerSeries: scale.samplesPerSeries,
      totalSamples,
      instantQueryCount: instant.queryCount,
      rangeQueryCount: rangeAggregation.queryCount,
      metrics: {
        samplesPerSecond: positive(totalSamples * 1000 / ingestDurationMs),
        ingestDurationMs,
        coldInstantQueryMs: instant.coldQueryMs,
        coldRangeAggregationMs: rangeAggregation.coldQueryMs,
        instantQuery: instant.warm,
        rangeAggregation: rangeAggregation.warm,
      },
      queries: { instant, rangeAggregation },
      rootCause: {
        expression: RANGE_EXPRESSION,
        finding: 'Head range selection previously copied and sorted every historical sample per series on every query.',
        fix: 'Timestamp order is maintained on ingest; range and instant lookup now use binary-search boundaries.',
      },
    };
  } finally {
    await db?.close();
    if (ownedDirectory) await fs.rm(directory, { recursive: true, force: true });
  }
}

/** @param {{mode?: 'quick'|'full', seed?: number, raftOperationCount?: number, raftInFlight?: number}} [options={}] */
export function runRaftStress(options = {}) {
  const mode = options.mode ?? 'full';
  const scale = stressScale(mode, options);
  return runRaftBenchmark({
    mode,
    seed: options.seed ?? 0x5eed,
    operationCount: scale.raftOperationCount,
    saturated: true,
    inFlight: scale.raftInFlight,
  });
}

/** @param {string} path @param {string} contents */
async function atomicWrite(path, contents) {
  await fs.mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temporary, contents, 'utf8');
    await fs.rename(temporary, path);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

/** @param {Record<string, number>} metrics */
function latencyCells(metrics) {
  return `${formatNumber(metrics.p50Ms)} | ${formatNumber(metrics.p95Ms)} | ${formatNumber(metrics.p99Ms)} | ${formatNumber(metrics.maxLatencyMs)}`;
}

/** @param {object} report @returns {string} */
export function formatStressMarkdown(report) {
  const cold = report.coldDisk;
  const tsdb = report.tsdb;
  const lines = [
    '# AegisDB Realistic Stress Report',
    '',
    `- Mode: **${report.mode}**`,
    `- Generated: ${report.generatedAt}`,
    `- Runtime: ${report.environment.node} on ${report.environment.platform}/${report.environment.arch}`,
    `- Deterministic seed: ${report.seed}`,
    '',
    'Latencies are milliseconds. Cache rates are exact fractions, and memory deltas are signed bytes.',
    '',
    '## Cold-disk YCSB and Workload E soak',
    '',
    `${cold.recordCount} records × ${cold.valueBytes} value bytes; ${cold.operationCount} uniform reads with a ${cold.storage.blockCache.capacityBytes}-byte block cache. Data reached L${cold.deepestLevel}.`,
    '',
    '| Reads/sec | P50 | P95 | P99 | Max | Cache hit rate | Block read amp. | Write amp. |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
    `| ${formatNumber(cold.metrics.opsPerSec)} | ${latencyCells(cold.metrics)} | ${formatNumber(cold.metrics.blockCacheHitRate, 6)} | ${formatNumber(cold.metrics.blockReadAmplification)} | ${formatNumber(cold.storage.writeAmplification)} |`,
    '',
    '| Stage | Read bytes | Write bytes | Read amp. | Write amp. |',
    '|---|---:|---:|---:|---:|',
  ];
  for (const [name, component] of Object.entries(cold.storage.components)) {
    lines.push(`| ${name} | ${component.readBytes} | ${component.writeBytes} | ${formatNumber(component.readAmplification)} | ${formatNumber(component.writeAmplification)} |`);
  }
  lines.push('', '| Level | SSTables | Bytes |', '|---|---:|---:|');
  for (const level of cold.storage.levels) lines.push(`| L${level.level} | ${level.fileCount} | ${level.bytes} |`);
  lines.push(
    '',
    `Workload E completed ${cold.memorySoak.totalScans} scans in ${cold.memorySoak.epochCount} epochs. Heap assessment: **${cold.memorySoak.assessment}** (${cold.memorySoak.heapGrowthBytes} bytes from first-epoch start to last-epoch end; tolerance ±${cold.memorySoak.toleranceBytes}).`,
    '',
    '| Epoch | Scans | P50 | P95 | P99 | Max | Heap delta | RSS delta | Cache hit rate |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  );
  for (const epoch of cold.memorySoak.epochs) {
    lines.push(`| ${epoch.epoch} | ${epoch.scans} | ${latencyCells(epoch)} | ${epoch.heapDeltaBytes} | ${epoch.rssDeltaBytes} | ${formatNumber(epoch.blockCacheHitRate, 6)} |`);
  }
  lines.push(
    '',
    '## Large-scale TSDB',
    '',
    `${tsdb.seriesCount} series × ${tsdb.samplesPerSeries} samples = ${tsdb.totalSamples} samples. Cold queries are reported once; percentiles use warm queries only.`,
    '',
    '| Query | Count | Cold | Warm P50 | Warm P95 | Warm P99 | Warm Max |',
    '|---|---:|---:|---:|---:|---:|---:|',
    `| Instant | ${tsdb.queries.instant.queryCount} | ${formatNumber(tsdb.queries.instant.coldQueryMs)} | ${latencyCells(tsdb.queries.instant.warm)} |`,
    `| Range aggregation | ${tsdb.queries.rangeAggregation.queryCount} | ${formatNumber(tsdb.queries.rangeAggregation.coldQueryMs)} | ${latencyCells(tsdb.queries.rangeAggregation.warm)} |`,
    '',
    `Root cause: ${tsdb.rootCause.finding} ${tsdb.rootCause.fix}`,
    '',
    '## Saturated Raft',
    '',
    '| Network | Operations | In-flight limit | Observed maximum | Virtual commits/sec | Wall commits/sec | P50 | P95 | P99 | Max |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  );
  for (const scenario of report.raft.scenarios) {
    lines.push(`| ${scenario.scenario} | ${scenario.committed}/${scenario.operationCount} | ${scenario.inFlight} | ${scenario.maximumInFlight} | ${formatNumber(scenario.metrics.virtualConsensusCommitsPerSecond)} | ${formatNumber(scenario.metrics.wallClockCommitsPerSecond)} | ${latencyCells(scenario.metrics.commitLatency)} |`);
  }
  lines.push('', 'The saturated driver submits the next operation as soon as a completion opens a window slot; it uses no fixed pacing delay.', '');
  return lines.join('\n');
}

/** @param {string[]} argv */
export function parseArguments(argv) {
  let mode = null;
  let help = false;
  let outputDirectory;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') help = true;
    else if (argument === '--quick' || argument === '--full') {
      const selected = argument.slice(2);
      if (mode !== null && mode !== selected) throw new RangeError('--quick and --full are mutually exclusive');
      mode = selected;
    } else if (argument === '--output-dir') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new RangeError('--output-dir requires a directory path');
      outputDirectory = value;
      index += 1;
    } else if (argument.startsWith('--output-dir=')) {
      const value = argument.slice('--output-dir='.length);
      if (!value) throw new RangeError('--output-dir requires a directory path');
      outputDirectory = value;
    } else throw new RangeError(`Unknown argument: ${argument}`);
  }
  const result = { mode: mode ?? 'full', help };
  if (outputDirectory !== undefined) result.outputDirectory = outputDirectory;
  return result;
}

/** @param {{mode?: 'quick'|'full', seed?: number, outputDirectory?: string, directory?: string, writeReports?: boolean}} [options={}] */
export async function runStressBenchmark(options = {}) {
  const mode = options.mode ?? 'full';
  if (!Object.hasOwn(STRESS_SCALES, mode)) throw new RangeError(`Unknown stress mode: ${mode}`);
  const seed = options.seed ?? 0xae615;
  if (!Number.isSafeInteger(seed)) throw new TypeError('seed must be a safe integer');
  const ownedDirectory = options.directory === undefined;
  const directory = options.directory ?? await temporaryBenchmarkDirectory('aegis-stress-');
  try {
    const coldDisk = await runColdDiskStress({ ...options, mode, seed, directory: join(directory, 'cold-disk') });
    const tsdb = await runTSDBStress({ ...options, mode, directory: join(directory, 'tsdb') });
    const raft = runRaftStress({ ...options, mode, seed: seed ^ 0x5eed });
    const report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      mode,
      seed,
      environment: { node: process.version, platform: platform(), arch: arch() },
      coldDisk,
      tsdb,
      raft,
    };
    if (options.writeReports !== false) {
      const outputDirectory = options.outputDirectory ?? BENCHMARK_DIRECTORY;
      const jsonPath = join(outputDirectory, 'results', 'stress.json');
      const markdownPath = join(outputDirectory, 'STRESS_REPORT.md');
      await atomicWrite(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
      await atomicWrite(markdownPath, formatStressMarkdown(report));
      report.files = { json: jsonPath, markdown: markdownPath };
    }
    return report;
  } finally {
    if (ownedDirectory) await fs.rm(directory, { recursive: true, force: true });
  }
}

async function main() {
  const { mode, help, outputDirectory } = parseArguments(process.argv.slice(2));
  if (help) {
    console.log('Usage: node benchmarks/stress-bench.mjs [--quick|--full] [--output-dir <dir>]');
    return;
  }
  const report = await runStressBenchmark({ mode, ...(outputDirectory === undefined ? {} : { outputDirectory }) });
  console.log(`Completed ${mode} stress benchmarks: ${report.coldDisk.operationCount} cold reads, ${report.coldDisk.memorySoak.totalScans} Workload E scans, ${report.tsdb.totalSamples} TSDB samples, ${report.raft.scenarios.length} saturated Raft networks.`);
  console.log(`JSON: ${report.files.json}`);
  console.log(`Markdown: ${report.files.markdown}`);
}

const invokedPath = process.argv[1] === undefined ? null : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
