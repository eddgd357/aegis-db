import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  DEFAULT_JSON_PATH,
  DEFAULT_MARKDOWN_PATH,
  VECTOR_DIMENSIONS,
  VECTOR_METRICS,
  bruteForceKnn,
  exactKnn,
  formatMarkdownReport,
  generateVectors,
  parseArguments,
  recallAtK,
  runBenchmark,
  runVectorBenchmark,
  runVectorScenario,
} from '../benchmarks/vector-bench.mjs';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const BENCHMARK_SCRIPT = join(PROJECT_ROOT, 'benchmarks', 'vector-bench.mjs');

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-vector-bench-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {Float32Array[]} vectors */
function vectorComponents(vectors) {
  return vectors.map((vector) => Array.from(vector));
}

/** @param {string} path */
async function readIfPresent(path) {
  try {
    return await fs.readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** @param {object} scenario */
function assertScenarioShape(scenario) {
  assert.ok(Number.isSafeInteger(scenario.dimension) && scenario.dimension > 0);
  assert.ok(VECTOR_METRICS.includes(scenario.metric));
  assert.ok(Number.isSafeInteger(scenario.seed));
  assert.ok(Number.isSafeInteger(scenario.vectorCount) && scenario.vectorCount >= 10);
  assert.ok(Number.isSafeInteger(scenario.queryCount) && scenario.queryCount > 0);
  assert.equal(scenario.k, 10);

  for (const engine of ['hnsw', 'exact']) {
    const metrics = scenario[engine];
    for (const name of ['searchQps', 'p50Ms', 'p95Ms', 'p99Ms', 'maxLatencyMs']) {
      assert.ok(Number.isFinite(metrics[name]) && metrics[name] > 0,
        `${scenario.dimension}D ${scenario.metric} ${engine}.${name}`);
    }
    assert.ok(metrics.p50Ms <= metrics.p95Ms);
    assert.ok(metrics.p95Ms <= metrics.p99Ms);
    assert.ok(metrics.p99Ms <= metrics.maxLatencyMs);
    assert.ok(Number.isFinite(metrics.recallAt10));
    assert.ok(metrics.recallAt10 >= 0 && metrics.recallAt10 <= 1);
  }
  assert.equal(scenario.exact.recallAt10, 1);
  assert.ok(Number.isFinite(scenario.hnsw.buildTimeMs) && scenario.hnsw.buildTimeMs > 0);
  assert.ok(Number.isSafeInteger(scenario.snapshot.bytes) && scenario.snapshot.bytes > 0);
  assert.ok(Number.isFinite(scenario.snapshot.saveTimeMs) && scenario.snapshot.saveTimeMs > 0);
  assert.ok(Number.isFinite(scenario.snapshot.loadTimeMs) && scenario.snapshot.loadTimeMs > 0);
  assert.equal(scenario.snapshot.verified, true);
}

test('argument parsing supports quick/full modes and isolated output directories', () => {
  assert.deepEqual(parseArguments([]), { mode: 'quick', help: false });
  assert.deepEqual(parseArguments(['--quick', '--output-dir', 'out']), {
    mode: 'quick', help: false, outputDirectory: 'out',
  });
  assert.deepEqual(parseArguments(['--full', '--output-dir=other-out', '--help']), {
    mode: 'full', help: true, outputDirectory: 'other-out',
  });
  assert.deepEqual(parseArguments(['-h']), { mode: 'quick', help: true });
  assert.throws(() => parseArguments(['--quick', '--full']), /mutually exclusive/u);
  assert.throws(() => parseArguments(['--output-dir']), /requires a directory/u);
  assert.throws(() => parseArguments(['--output-dir', '--quick']), /requires a directory/u);
  assert.throws(() => parseArguments(['--output-dir=']), /requires a directory/u);
  assert.throws(() => parseArguments(['--unknown']), /Unknown argument/u);
});

test('seeded vector generation and exact kNN are deterministic for every metric', () => {
  const first = generateVectors(12, 8, 0x1234abcd);
  const second = generateVectors(12, 8, 0x1234abcd);
  const different = generateVectors(12, 8, 0x1234abce);
  assert.deepEqual(vectorComponents(first), vectorComponents(second));
  assert.notDeepEqual(vectorComponents(first), vectorComponents(different));
  assert.ok(first.every((vector) => vector instanceof Float32Array && vector.length === 8));
  assert.ok(first.every((vector) => vector.every((value) => value >= -1 && value < 1)));

  const query = generateVectors(1, 8, 77)[0];
  for (const metric of VECTOR_METRICS) {
    assert.deepEqual(exactKnn(first, query, metric), exactKnn(second, query, metric));
    assert.deepEqual(bruteForceKnn(first, query, metric, 4), exactKnn(first, query, metric, 4));
    const results = exactKnn(first, query, metric);
    assert.equal(results.length, 10);
    assert.deepEqual(results.map((entry) => entry.id), exactKnn(first, query, metric, 20).slice(0, 10).map((entry) => entry.id));
    for (let index = 1; index < results.length; index += 1) {
      assert.ok(results[index - 1].distance <= results[index].distance);
    }
  }

  const tied = [Float32Array.of(1, 0), Float32Array.of(1, 0), Float32Array.of(-1, 0)];
  assert.deepEqual(exactKnn(tied, Float32Array.of(1, 0), 'cosine', 2).map((entry) => entry.id), [0, 1]);
  assert.deepEqual(exactKnn(tied, Float32Array.of(1, 0), 'l2', 1)[0], { id: 0, distance: 0 });
  assert.deepEqual(exactKnn(tied, Float32Array.of(1, 0), 'dot', 2).map((entry) => entry.id), [0, 1]);
  assert.equal(recallAtK([0, 1, 2], [{ id: 2 }, { id: 9 }, { id: 1 }]), 2 / 3);
  assert.equal(recallAtK([], [], 10), 1);
  assert.equal(recallAtK([0, 1], [0, 0, 1], 2), 0.5);
  assert.throws(() => generateVectors(0, 8), RangeError);
  assert.throws(() => generateVectors(1, 0), RangeError);
  assert.throws(() => generateVectors(1, 8, -1), RangeError);
  assert.throws(() => exactKnn(first, query, 'hamming'), RangeError);
  assert.throws(() => exactKnn(first, Float32Array.of(1), 'cosine'), RangeError);
  assert.throws(() => exactKnn(first, query, 'cosine', 0), RangeError);
  assert.throws(() => recallAtK(null, []), TypeError);
});

test('benchmark matrix has valid recall, throughput, ordered latencies, snapshots, and Markdown', { timeout: 120000 }, async () => {
  assert.equal(runBenchmark, runVectorBenchmark);
  const report = await runVectorBenchmark({
    mode: 'quick',
    seed: 0x51a7,
    vectorCount: 32,
    queryCount: 4,
    warmupCount: 1,
    M: 6,
    efConstruction: 40,
    efSearch: 30,
    writeReports: false,
  });
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.mode, 'quick');
  assert.equal(report.seed, 0x51a7);
  assert.equal(report.configuration.k, 10);
  assert.deepEqual(report.configuration.dimensions, [...VECTOR_DIMENSIONS]);
  assert.deepEqual(report.configuration.metrics, [...VECTOR_METRICS]);
  assert.equal(report.scenarios.length, VECTOR_DIMENSIONS.length * VECTOR_METRICS.length);
  assert.equal(Object.hasOwn(report, 'files'), false);
  assert.ok(Number.isFinite(Date.parse(report.generatedAt)));
  assert.equal(report.environment.node, process.version);
  for (const dimension of VECTOR_DIMENSIONS) {
    for (const metric of VECTOR_METRICS) {
      const scenario = report.scenarios.find((entry) => entry.dimension === dimension && entry.metric === metric);
      assert.ok(scenario, `missing ${dimension}D ${metric}`);
      assertScenarioShape(scenario);
    }
  }

  const markdown = formatMarkdownReport(report);
  assert.match(markdown, /^# HNSW Vector Benchmark Report\n/u);
  assert.match(markdown, /P50 \| P95 \| P99 \| Max/u);
  assert.match(markdown, /Recall@10/u);
  assert.match(markdown, /Snapshot persistence/u);
  for (const dimension of VECTOR_DIMENSIONS) assert.ok(markdown.includes(`| ${dimension}D |`));
  for (const metric of VECTOR_METRICS) assert.ok(markdown.includes(`| ${metric} |`));
  const first = report.scenarios[0];
  const speedup = first.hnsw.searchQps / first.exact.searchQps;
  const formattedSpeedup = Number.isInteger(speedup) ? String(speedup) : speedup.toFixed(3);
  assert.ok(markdown.includes(`${formattedSpeedup}×`));
});

test('scenario seeds reproduce recall and snapshot bytes without deleting caller directories', async (t) => {
  const directory = await temporaryDirectory(t);
  const options = {
    vectorCount: 40,
    queryCount: 5,
    warmupCount: 0,
    M: 6,
    efConstruction: 40,
    efSearch: 30,
    seed: 0xdecafbad,
  };
  const first = await runVectorScenario(8, 'cosine', {
    ...options,
    directory: join(directory, 'first'),
  });
  const second = await runVectorScenario(8, 'cosine', {
    ...options,
    directory: join(directory, 'second'),
  });
  const different = await runVectorScenario(8, 'cosine', {
    ...options,
    seed: options.seed + 1,
    directory: join(directory, 'different'),
  });
  assert.equal(first.hnsw.recallAt10, second.hnsw.recallAt10);
  assert.equal(first.snapshot.bytes, second.snapshot.bytes);
  const firstBytes = await fs.readFile(join(directory, 'first', 'hnsw-8d-cosine.aghw'));
  const secondBytes = await fs.readFile(join(directory, 'second', 'hnsw-8d-cosine.aghw'));
  const differentBytes = await fs.readFile(join(directory, 'different', 'hnsw-8d-cosine.aghw'));
  assert.deepEqual(firstBytes, secondBytes);
  assert.notDeepEqual(firstBytes, differentBytes);
  assertScenarioShape(first);
});

test('quick CLI writes only to --output-dir and preserves checked-in reports', { timeout: 180000 }, async (t) => {
  const outputDirectory = await temporaryDirectory(t);
  const trackedPaths = [
    join(PROJECT_ROOT, 'benchmarks', 'REPORT.md'),
    DEFAULT_MARKDOWN_PATH,
    DEFAULT_JSON_PATH,
  ];
  const before = await Promise.all(trackedPaths.map(readIfPresent));
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [BENCHMARK_SCRIPT, '--quick', '--output-dir', outputDirectory],
    { cwd: PROJECT_ROOT, timeout: 150000 },
  );
  assert.equal(stderr, '');
  assert.match(stdout, /Completed quick vector benchmarks: 9 dimension\/metric scenarios\./u);

  const after = await Promise.all(trackedPaths.map(readIfPresent));
  assert.deepEqual(after, before);
  assert.deepEqual((await fs.readdir(outputDirectory)).sort(), ['VECTOR_REPORT.md', 'results']);
  assert.deepEqual(await fs.readdir(join(outputDirectory, 'results')), ['vector.json']);
  const json = JSON.parse(await fs.readFile(join(outputDirectory, 'results', 'vector.json'), 'utf8'));
  const markdown = await fs.readFile(join(outputDirectory, 'VECTOR_REPORT.md'), 'utf8');
  assert.equal(json.mode, 'quick');
  assert.equal(json.scenarios.length, 9);
  assert.equal(Object.hasOwn(json, 'files'), false);
  for (const scenario of json.scenarios) assertScenarioShape(scenario);
  assert.match(markdown, /^# HNSW Vector Benchmark Report\n/u);
});

test('public benchmark options reject invalid values before running', async (t) => {
  const directory = await temporaryDirectory(t);
  await assert.rejects(runVectorBenchmark({ mode: 'tiny', writeReports: false }), /Unknown benchmark mode/u);
  await assert.rejects(runVectorBenchmark({ dimensions: [], writeReports: false }), /non-empty array/u);
  await assert.rejects(runVectorBenchmark({ dimensions: [0], writeReports: false }), /positive safe integer/u);
  await assert.rejects(runVectorBenchmark({ metrics: ['hamming'], writeReports: false }), /Unsupported vector metric/u);
  await assert.rejects(runVectorBenchmark({ seed: -1, writeReports: false }), /between 0/u);
  await assert.rejects(runVectorBenchmark({ writeReports: 'no' }), /must be a boolean/u);
  await assert.rejects(runVectorBenchmark({ outputDirectory: '', writeReports: false }), /non-empty string/u);
  await assert.rejects(runVectorScenario(8, 'cosine', {
    directory, vectorCount: 9, queryCount: 1, warmupCount: 0,
  }), /at least 10/u);
  await assert.rejects(runVectorScenario(8, 'cosine', {
    directory, vectorCount: 10, queryCount: 1, warmupCount: -1,
  }), /non-negative/u);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('CLI help succeeds without generating reports', async (t) => {
  const directory = await temporaryDirectory(t);
  const outputDirectory = join(directory, 'unused');
  const { stdout, stderr } = await execFileAsync(process.execPath, [
    BENCHMARK_SCRIPT, '--help', '--output-dir', outputDirectory,
  ], { cwd: PROJECT_ROOT });
  assert.equal(stderr, '');
  assert.match(stdout, /Usage: node benchmarks\/vector-bench\.mjs \[--quick\|--full\] \[--output-dir <dir>\]/u);
  await assert.rejects(fs.access(outputDirectory), { code: 'ENOENT' });
});
