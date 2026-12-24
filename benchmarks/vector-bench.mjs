#!/usr/bin/env node

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { arch, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  cosineDistanceFloat32,
  dotProductDistanceFloat32,
  euclideanDistanceFloat32,
} from '../src/vector/distance.mjs';
import { HNSWIndex } from '../src/vector/hnsw.mjs';
import {
  SeededRandom,
  formatNumber,
  latencyMetrics,
  positive,
  temporaryBenchmarkDirectory,
} from './lib.mjs';

const BENCHMARK_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const RECALL_K = 10;

export const DEFAULT_SEED = 0xae615;
export const DEFAULT_JSON_PATH = join(BENCHMARK_DIRECTORY, 'results', 'vector.json');
export const DEFAULT_MARKDOWN_PATH = join(BENCHMARK_DIRECTORY, 'VECTOR_REPORT.md');
export const VECTOR_DIMENSIONS = Object.freeze([8, 32, 128]);
export const VECTOR_METRICS = Object.freeze(['cosine', 'l2', 'dot']);
export const VECTOR_SCALES = Object.freeze({
  quick: Object.freeze({ vectorCount: 350, queryCount: 32, warmupCount: 4, M: 16, efConstruction: 160, efSearch: 100 }),
  full: Object.freeze({ vectorCount: 3_000, queryCount: 200, warmupCount: 20, M: 16, efConstruction: 200, efSearch: 120 }),
});

const DISTANCES = Object.freeze({
  cosine: cosineDistanceFloat32,
  l2: euclideanDistanceFloat32,
  dot: dotProductDistanceFloat32,
});

/** @param {unknown} value @param {string} name @returns {number} */
function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function seedValue(value, name = 'seed') {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${name} must be an integer between 0 and 2^32 - 1`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {string} */
function nonEmptyString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new RangeError(`${name} must be a non-empty string`);
  return value;
}

/**
 * Generate independent vectors in [-1, 1) using Mulberry32 from the shared
 * benchmark utilities. The same seed always produces identical Float32 bytes.
 *
 * @param {number} count
 * @param {number} dimension
 * @param {number} [seed=DEFAULT_SEED]
 * @returns {Float32Array[]}
 */
export function generateVectors(count, dimension, seed = DEFAULT_SEED) {
  positiveInteger(count, 'count');
  positiveInteger(dimension, 'dimension');
  seedValue(seed);
  const random = new SeededRandom(seed);
  return Array.from({ length: count }, () => Float32Array.from(
    { length: dimension },
    () => random.next() * 2 - 1,
  ));
}

/**
 * Return exact nearest neighbors in deterministic distance/ID order.
 *
 * @param {Float32Array[]} vectors
 * @param {Float32Array} query
 * @param {'cosine'|'l2'|'dot'} [metric='cosine']
 * @param {number} [k=10]
 * @returns {Array<{id: number, distance: number}>}
 */
export function exactKnn(vectors, query, metric = 'cosine', k = RECALL_K) {
  if (!Array.isArray(vectors) || vectors.some((vector) => !(vector instanceof Float32Array))) {
    throw new TypeError('vectors must be an array of Float32Array values');
  }
  if (!(query instanceof Float32Array)) throw new TypeError('query must be a Float32Array');
  const distance = DISTANCES[metric];
  if (distance === undefined) throw new RangeError(`Unsupported vector metric: ${metric}`);
  positiveInteger(k, 'k');
  if (vectors.some((vector) => vector.length !== query.length)) {
    throw new RangeError('Vector dimensions must match the query');
  }
  return vectors.map((vector, id) => ({ id, distance: distance(query, vector) }))
    .sort((left, right) => left.distance - right.distance || left.id - right.id)
    .slice(0, Math.min(k, vectors.length));
}

/**
 * Calculate the fraction of exact top-k IDs returned by an approximate search.
 * Entries may be IDs or result objects with an `id` property.
 *
 * @param {Array<unknown>} expected
 * @param {Array<unknown>} actual
 * @param {number} [k=10]
 * @returns {number}
 */
export function recallAtK(expected, actual, k = RECALL_K) {
  if (!Array.isArray(expected) || !Array.isArray(actual)) throw new TypeError('expected and actual must be arrays');
  positiveInteger(k, 'k');
  const identifier = (entry) => entry !== null && typeof entry === 'object' ? entry.id : entry;
  const expectedIds = new Set(expected.slice(0, k).map(identifier));
  if (expectedIds.size === 0) return 1;
  let matches = 0;
  for (const id of new Set(actual.slice(0, k).map(identifier))) {
    if (expectedIds.has(id)) matches += 1;
  }
  return matches / expectedIds.size;
}

/** @param {string[]} argv @returns {{mode: 'quick'|'full', help: boolean, outputDirectory?: string}} */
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
  const result = { mode: mode ?? 'quick', help };
  if (outputDirectory !== undefined) result.outputDirectory = outputDirectory;
  return result;
}

/** @param {number[]} values @returns {Record<string, number>} */
function searchMetrics(values) {
  const elapsedMs = values.reduce((sum, value) => sum + value, 0);
  return {
    searchQps: positive(values.length * 1_000 / elapsedMs),
    ...latencyMetrics(values),
  };
}

/**
 * Benchmark one dimension/metric pair against exact brute-force kNN.
 *
 * @param {number} dimension
 * @param {'cosine'|'l2'|'dot'} metric
 * @param {{mode?: 'quick'|'full', seed?: number, directory?: string,
 *   vectorCount?: number, queryCount?: number, warmupCount?: number,
 *   M?: number, efConstruction?: number, efSearch?: number}} [options={}]
 */
export async function runVectorScenario(dimension, metric, options = {}) {
  positiveInteger(dimension, 'dimension');
  if (!Object.hasOwn(DISTANCES, metric)) throw new RangeError(`Unsupported vector metric: ${metric}`);
  const mode = options.mode ?? 'quick';
  if (!Object.hasOwn(VECTOR_SCALES, mode)) throw new RangeError(`Unknown benchmark mode: ${mode}`);
  const scale = VECTOR_SCALES[mode];
  const vectorCount = positiveInteger(options.vectorCount ?? scale.vectorCount, 'vectorCount');
  if (vectorCount < RECALL_K) throw new RangeError(`vectorCount must be at least ${RECALL_K} for recall@10`);
  const queryCount = positiveInteger(options.queryCount ?? scale.queryCount, 'queryCount');
  const warmupCount = options.warmupCount ?? scale.warmupCount;
  if (!Number.isSafeInteger(warmupCount) || warmupCount < 0) {
    throw new RangeError('warmupCount must be a non-negative safe integer');
  }
  const seed = seedValue(options.seed ?? DEFAULT_SEED);
  const ownedDirectory = options.directory === undefined;
  const directory = options.directory === undefined
    ? await temporaryBenchmarkDirectory('aegis-vector-')
    : nonEmptyString(options.directory, 'directory');
  try {
    const vectors = generateVectors(vectorCount, dimension, seed);
    const queries = generateVectors(queryCount, dimension, (seed + 0x9e3779b9) >>> 0);
    const index = new HNSWIndex({
      dimension,
      metric,
      M: options.M ?? scale.M,
      efConstruction: options.efConstruction ?? scale.efConstruction,
      efSearch: options.efSearch ?? scale.efSearch,
      seed: (seed ^ 0xa5a5a5a5) >>> 0,
    });

    const buildStarted = performance.now();
    for (let id = 0; id < vectors.length; id += 1) index.add(id, vectors[id]);
    const buildTimeMs = positive(performance.now() - buildStarted);

    for (let iteration = 0; iteration < warmupCount; iteration += 1) {
      const query = queries[iteration % queryCount];
      index.search(query, RECALL_K);
      exactKnn(vectors, query, metric, RECALL_K);
    }

    const hnswLatencies = [];
    const approximateResults = [];
    for (const query of queries) {
      const started = performance.now();
      const result = index.search(query, RECALL_K);
      hnswLatencies.push(positive(performance.now() - started));
      approximateResults.push(result);
    }

    const exactLatencies = [];
    const exactResults = [];
    for (const query of queries) {
      const started = performance.now();
      const result = exactKnn(vectors, query, metric, RECALL_K);
      exactLatencies.push(positive(performance.now() - started));
      exactResults.push(result);
    }
    const recallAt10 = exactResults.reduce((sum, expected, position) => (
      sum + recallAtK(expected, approximateResults[position], RECALL_K)
    ), 0) / queryCount;

    const snapshotPath = join(directory, `hnsw-${dimension}d-${metric}.aghw`);
    const saveStarted = performance.now();
    await index.save(snapshotPath);
    const snapshotSaveTimeMs = positive(performance.now() - saveStarted);
    const snapshotBytes = (await fs.stat(snapshotPath)).size;
    const loadStarted = performance.now();
    const restored = await HNSWIndex.load(snapshotPath);
    const snapshotLoadTimeMs = positive(performance.now() - loadStarted);
    const originalBytes = index.serialize();
    const restoredBytes = restored.serialize();
    const verified = originalBytes.length === restoredBytes.length
      && originalBytes.every((byte, position) => byte === restoredBytes[position]);
    if (!verified) throw new Error('HNSW snapshot verification failed');

    return {
      dimension,
      metric,
      seed,
      vectorCount,
      queryCount,
      warmupCount,
      k: RECALL_K,
      hnsw: {
        buildTimeMs,
        ...searchMetrics(hnswLatencies),
        recallAt10,
      },
      exact: {
        ...searchMetrics(exactLatencies),
        recallAt10: 1,
      },
      snapshot: {
        bytes: snapshotBytes,
        saveTimeMs: snapshotSaveTimeMs,
        loadTimeMs: snapshotLoadTimeMs,
        verified,
      },
    };
  } finally {
    if (ownedDirectory) await fs.rm(directory, { recursive: true, force: true });
  }
}

/** @param {object} scenario */
function validateScenario(scenario) {
  for (const engine of ['hnsw', 'exact']) {
    const metrics = scenario[engine];
    for (const name of ['searchQps', 'p50Ms', 'p95Ms', 'p99Ms', 'maxLatencyMs']) {
      if (!Number.isFinite(metrics[name]) || metrics[name] <= 0) {
        throw new RangeError(`${engine}.${name} must be finite and positive`);
      }
    }
    if (!(metrics.p50Ms <= metrics.p95Ms && metrics.p95Ms <= metrics.p99Ms
      && metrics.p99Ms <= metrics.maxLatencyMs)) {
      throw new RangeError(`${engine} latency percentiles must be ordered`);
    }
    if (!Number.isFinite(metrics.recallAt10) || metrics.recallAt10 < 0 || metrics.recallAt10 > 1) {
      throw new RangeError(`${engine}.recallAt10 must be between 0 and 1`);
    }
  }
  for (const name of ['buildTimeMs']) {
    if (!Number.isFinite(scenario.hnsw[name]) || scenario.hnsw[name] <= 0) {
      throw new RangeError(`hnsw.${name} must be finite and positive`);
    }
  }
  if (!Number.isSafeInteger(scenario.snapshot.bytes) || scenario.snapshot.bytes <= 0
    || !Number.isFinite(scenario.snapshot.saveTimeMs) || scenario.snapshot.saveTimeMs <= 0
    || !Number.isFinite(scenario.snapshot.loadTimeMs) || scenario.snapshot.loadTimeMs <= 0
    || scenario.snapshot.verified !== true) {
    throw new RangeError('snapshot measurements must be positive and verified');
  }
}

/** @param {number} value @returns {string} */
function number(value) { return formatNumber(value, 3); }

/** @param {object} report @returns {string} */
export function formatMarkdownReport(report) {
  const lines = [
    '# HNSW Vector Benchmark Report',
    '',
    `- Mode: **${report.mode}**`,
    `- Generated: ${report.generatedAt}`,
    `- Runtime: ${report.environment.node} on ${report.environment.platform}/${report.environment.arch}`,
    `- Deterministic input seed: ${report.seed}`,
    `- HNSW parameters: M=${report.configuration.M}, efConstruction=${report.configuration.efConstruction}, efSearch=${report.configuration.efSearch}`,
    '',
    'Exact brute-force kNN supplies ground truth for recall@10. Recall is the mean per-query intersection with the exact top 10 IDs. Search QPS excludes dataset generation, index construction, warmups, and snapshots. All durations and latencies are milliseconds.',
    '',
    '## Throughput, build time, and recall',
    '',
    '| Dimension | Metric | Vectors | Queries | HNSW build | HNSW QPS | Exact QPS | QPS speedup | Recall@10 |',
    '|---:|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const scenario of report.scenarios) {
    const speedup = scenario.hnsw.searchQps / scenario.exact.searchQps;
    lines.push(`| ${scenario.dimension}D | ${scenario.metric} | ${scenario.vectorCount} | ${scenario.queryCount} | ${number(scenario.hnsw.buildTimeMs)} | ${number(scenario.hnsw.searchQps)} | ${number(scenario.exact.searchQps)} | ${number(speedup)}× | ${number(scenario.hnsw.recallAt10)} |`);
  }
  lines.push(
    '',
    '## Search latency',
    '',
    '| Dimension | Metric | Engine | P50 | P95 | P99 | Max |',
    '|---:|---|---|---:|---:|---:|---:|',
  );
  for (const scenario of report.scenarios) {
    for (const engine of ['hnsw', 'exact']) {
      const metrics = scenario[engine];
      lines.push(`| ${scenario.dimension}D | ${scenario.metric} | ${engine === 'hnsw' ? 'HNSW' : 'Exact'} | ${number(metrics.p50Ms)} | ${number(metrics.p95Ms)} | ${number(metrics.p99Ms)} | ${number(metrics.maxLatencyMs)} |`);
    }
  }
  lines.push(
    '',
    '## Snapshot persistence',
    '',
    '| Dimension | Metric | Bytes | Save time | Load time | Round-trip verified |',
    '|---:|---|---:|---:|---:|---|',
  );
  for (const scenario of report.scenarios) {
    lines.push(`| ${scenario.dimension}D | ${scenario.metric} | ${scenario.snapshot.bytes} | ${number(scenario.snapshot.saveTimeMs)} | ${number(scenario.snapshot.loadTimeMs)} | ${scenario.snapshot.verified ? 'yes' : 'no'} |`);
  }
  lines.push('');
  return lines.join('\n');
}

/** @param {string} path @param {string} contents */
async function atomicWrite(path, contents) {
  await fs.mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, contents, 'utf8');
    await fs.rename(temporary, path);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Run every configured dimension/metric pair and optionally write both reports.
 *
 * @param {string|{mode?: 'quick'|'full', seed?: number, outputDirectory?: string,
 *   writeReports?: boolean, directory?: string, dimensions?: number[], metrics?: string[],
 *   vectorCount?: number, queryCount?: number, warmupCount?: number,
 *   M?: number, efConstruction?: number, efSearch?: number}} [options={}]
 */
export async function runVectorBenchmark(options = {}) {
  if (typeof options === 'string') options = { mode: options };
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object or benchmark mode');
  }
  const mode = options.mode ?? 'quick';
  if (!Object.hasOwn(VECTOR_SCALES, mode)) throw new RangeError(`Unknown benchmark mode: ${mode}`);
  const seed = seedValue(options.seed ?? DEFAULT_SEED);
  const dimensions = options.dimensions ?? VECTOR_DIMENSIONS;
  const metrics = options.metrics ?? VECTOR_METRICS;
  if (!Array.isArray(dimensions) || dimensions.length === 0) throw new RangeError('dimensions must be a non-empty array');
  if (!Array.isArray(metrics) || metrics.length === 0) throw new RangeError('metrics must be a non-empty array');
  for (const dimension of dimensions) positiveInteger(dimension, 'dimension');
  for (const metric of metrics) {
    if (!Object.hasOwn(DISTANCES, metric)) throw new RangeError(`Unsupported vector metric: ${metric}`);
  }
  if (options.writeReports !== undefined && typeof options.writeReports !== 'boolean') {
    throw new TypeError('writeReports must be a boolean');
  }
  if (options.outputDirectory !== undefined) nonEmptyString(options.outputDirectory, 'outputDirectory');

  const ownedDirectory = options.directory === undefined;
  const directory = options.directory === undefined
    ? await temporaryBenchmarkDirectory('aegis-vector-benchmark-')
    : nonEmptyString(options.directory, 'directory');
  try {
    const scenarios = [];
    let scenarioIndex = 0;
    for (const dimension of dimensions) {
      for (const metric of metrics) {
        scenarios.push(await runVectorScenario(dimension, metric, {
          mode,
          seed: (seed + Math.imul(scenarioIndex, 0x9e3779b9)) >>> 0,
          directory: join(directory, `${dimension}d-${metric}`),
          ...(options.vectorCount === undefined ? {} : { vectorCount: options.vectorCount }),
          ...(options.queryCount === undefined ? {} : { queryCount: options.queryCount }),
          ...(options.warmupCount === undefined ? {} : { warmupCount: options.warmupCount }),
          ...(options.M === undefined ? {} : { M: options.M }),
          ...(options.efConstruction === undefined ? {} : { efConstruction: options.efConstruction }),
          ...(options.efSearch === undefined ? {} : { efSearch: options.efSearch }),
        }));
        scenarioIndex += 1;
      }
    }
    for (const scenario of scenarios) validateScenario(scenario);
    const scale = VECTOR_SCALES[mode];
    const report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      mode,
      seed,
      environment: { node: process.version, platform: platform(), arch: arch() },
      configuration: {
        dimensions: [...dimensions],
        metrics: [...metrics],
        vectorCount: options.vectorCount ?? scale.vectorCount,
        queryCount: options.queryCount ?? scale.queryCount,
        warmupCount: options.warmupCount ?? scale.warmupCount,
        M: options.M ?? scale.M,
        efConstruction: options.efConstruction ?? scale.efConstruction,
        efSearch: options.efSearch ?? scale.efSearch,
        k: RECALL_K,
      },
      scenarios,
    };
    if (options.writeReports !== false) {
      const outputDirectory = options.outputDirectory ?? BENCHMARK_DIRECTORY;
      const jsonPath = join(outputDirectory, 'results', 'vector.json');
      const markdownPath = join(outputDirectory, 'VECTOR_REPORT.md');
      await atomicWrite(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
      await atomicWrite(markdownPath, formatMarkdownReport(report));
      report.files = { json: jsonPath, markdown: markdownPath };
    }
    return report;
  } finally {
    if (ownedDirectory) await fs.rm(directory, { recursive: true, force: true });
  }
}

export const bruteForceKnn = exactKnn;
export const runBenchmark = runVectorBenchmark;

async function main() {
  const { mode, help, outputDirectory } = parseArguments(process.argv.slice(2));
  if (help) {
    console.log('Usage: node benchmarks/vector-bench.mjs [--quick|--full] [--output-dir <dir>]');
    return;
  }
  const report = await runVectorBenchmark({ mode, ...(outputDirectory === undefined ? {} : { outputDirectory }) });
  console.log(`Completed ${mode} vector benchmarks: ${report.scenarios.length} dimension/metric scenarios.`);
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
