import { promises as fs } from 'node:fs';
import { performance } from 'node:perf_hooks';

import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import {
  assertPositiveMetrics,
  latencyMetrics,
  measureAsync,
  positive,
  temporaryBenchmarkDirectory,
} from './lib.mjs';

export const TSDB_SCALES = Object.freeze({
  quick: Object.freeze({ seriesCount: 6, samplesPerSeries: 64, instantQueryCount: 16, rangeQueryCount: 12 }),
  full: Object.freeze({ seriesCount: 64, samplesPerSeries: 2_000, instantQueryCount: 100, rangeQueryCount: 100 }),
});

/** @param {number} series @param {number} sample @param {number} baseTimestamp */
function telemetryRecord(series, sample, baseTimestamp) {
  return {
    metric: 'telemetry',
    labels: {
      host: `host-${String(series).padStart(3, '0')}`,
      region: `region-${series % 3}`,
    },
    timestamp: baseTimestamp + sample * 1_000,
    value: 50 + Math.sin((sample + series) / 11) * 20 + Math.cos(sample / 37) * 5,
  };
}

/**
 * Benchmark real multi-series TSDB ingest, Gorilla encoding, and PromQL execution.
 * @param {{mode?: 'quick'|'full', directory?: string, seriesCount?: number, samplesPerSeries?: number, instantQueryCount?: number, rangeQueryCount?: number}} [options={}]
 */
export async function runTSDBBenchmark(options = {}) {
  const mode = options.mode ?? 'quick';
  if (!Object.hasOwn(TSDB_SCALES, mode)) throw new RangeError(`Unknown benchmark mode: ${mode}`);
  const scale = { ...TSDB_SCALES[mode] };
  for (const name of Object.keys(scale)) {
    if (options[name] !== undefined) scale[name] = options[name];
    if (!Number.isSafeInteger(scale[name]) || scale[name] < 1) {
      throw new RangeError(`${name} must be a positive safe integer`);
    }
  }
  const ownedDirectory = options.directory === undefined;
  const directory = options.directory ?? await temporaryBenchmarkDirectory('aegis-tsdb-');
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
      const ingested = await db.ingestBatch(batch);
      if (ingested !== scale.seriesCount) throw new Error('TSDB ingest lost samples');
    }
    const ingestDurationMs = positive(performance.now() - ingestStarted);
    const endTimestamp = baseTimestamp + (scale.samplesPerSeries - 1) * 1_000;

    let compressedBytes = 0;
    let encodedSamples = 0;
    for (const entry of db.head._series.values()) {
      const encoded = entry.encoder.snapshot();
      compressedBytes += encoded.byteLength;
      encodedSamples += entry.samples.size;
    }
    if (encodedSamples !== totalSamples || compressedBytes === 0) {
      throw new Error('Gorilla benchmark did not encode every ingested sample');
    }
    const rawBytes = totalSamples * 16;
    const executor = new PromQLExecutor(db, { lookbackMs: 300_000 });
    const instantLatencies = [];
    for (let iteration = 0; iteration < scale.instantQueryCount; iteration += 1) {
      const { value, elapsedMs } = await measureAsync(() => executor.executeInstant(
        'telemetry{host="host-000"}',
        { time: endTimestamp },
      ));
      if (value.resultType !== 'vector' || value.result.length !== 1) {
        throw new Error('Instant telemetry query returned an unexpected result');
      }
      instantLatencies.push(elapsedMs);
    }
    const rangeLatencies = [];
    for (let iteration = 0; iteration < scale.rangeQueryCount; iteration += 1) {
      const { value, elapsedMs } = await measureAsync(() => executor.executeInstant(
        'avg by (region) (avg_over_time(telemetry[5m]))',
        { time: endTimestamp },
      ));
      if (value.resultType !== 'vector' || value.result.length !== 3) {
        throw new Error('Range aggregation returned an unexpected result');
      }
      rangeLatencies.push(elapsedMs);
    }

    const metrics = {
      samplesPerSecond: positive(totalSamples * 1000 / ingestDurationMs),
      ingestDurationMs,
      gorillaBytesPerSample: positive(compressedBytes / totalSamples),
      gorillaCompressionRatio: positive(rawBytes / compressedBytes),
      instantQuery: latencyMetrics(instantLatencies),
      rangeAggregation: latencyMetrics(rangeLatencies),
    };
    assertPositiveMetrics(metrics);
    return {
      benchmark: 'tsdb',
      mode,
      seriesCount: scale.seriesCount,
      samplesPerSeries: scale.samplesPerSeries,
      totalSamples,
      compressedBytes,
      rawBytes,
      instantQueryCount: scale.instantQueryCount,
      rangeQueryCount: scale.rangeQueryCount,
      metrics,
    };
  } finally {
    await db?.close();
    if (ownedDirectory) await fs.rm(directory, { recursive: true, force: true });
  }
}

export const runTsdbBenchmark = runTSDBBenchmark;
export const runBenchmark = runTSDBBenchmark;
