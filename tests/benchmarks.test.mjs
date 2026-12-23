import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  SeededRandom,
  asciiBar,
  assertPositiveMetrics,
  latencyMetrics,
} from '../benchmarks/lib.mjs';
import { runRaftScenario } from '../benchmarks/raft-bench.mjs';
import { parseArguments } from '../benchmarks/run-all.mjs';
import {
  UniformKeyGenerator,
  WORKLOADS,
  ZipfianKeyGenerator,
  buildOperationSchedule,
  formatYCSBKey,
} from '../benchmarks/ycsb.mjs';

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL('../', import.meta.url));

/** @param {object} group @param {string} [path='metrics'] */
function assertMetricGroup(group, path = 'metrics') {
  assert.equal(typeof group, 'object', path);
  assert.notEqual(group, null, path);
  assert.ok(Object.keys(group).length > 0, `${path} must not be empty`);
  for (const [name, value] of Object.entries(group)) {
    if (typeof value === 'number') {
      assert.ok(Number.isFinite(value), `${path}.${name} is not finite: ${value}`);
      assert.ok(!Number.isNaN(value), `${path}.${name} is NaN`);
      assert.ok(value > 0, `${path}.${name} is not positive: ${value}`);
    } else {
      assertMetricGroup(value, `${path}.${name}`);
    }
  }
}

/** @param {Record<string, number>} metrics */
function assertOrderedLatencies(metrics) {
  assert.ok(metrics.p50Ms <= metrics.p95Ms);
  assert.ok(metrics.p95Ms <= metrics.p99Ms);
  assert.ok(metrics.p99Ms <= metrics.maxLatencyMs);
}

test('seeded PRNG and uniform key generator reproduce bounded sequences', () => {
  const first = new SeededRandom(123456);
  const second = new SeededRandom(123456);
  const sequence = Array.from({ length: 100 }, () => first.nextUint32());
  assert.deepEqual(sequence, Array.from({ length: 100 }, () => second.nextUint32()));
  assert.ok(sequence.every((value) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff));
  assert.notDeepEqual(sequence, Array.from({ length: 100 }, () => new SeededRandom(7).nextUint32()));

  const uniformA = new UniformKeyGenerator(31, 99);
  const uniformB = new UniformKeyGenerator(31, 99);
  const keys = Array.from({ length: 500 }, () => uniformA.nextKey());
  assert.deepEqual(keys, Array.from({ length: 500 }, () => uniformB.next()));
  assert.ok(keys.every((key) => Number.isInteger(key) && key >= 0 && key < 31));
  assert.ok(new Set(keys).size > 20);
  assert.throws(() => new SeededRandom(1.5), TypeError);
  assert.throws(() => new UniformKeyGenerator(0), RangeError);
  assert.throws(() => uniformA.random.int(0), RangeError);
  assert.throws(() => uniformA.random.chance(2), RangeError);
});

test('Zipfian keys are deterministic, bounded, and skewed toward recent hot keys', () => {
  const first = new ZipfianKeyGenerator(128, 2024);
  const second = new ZipfianKeyGenerator(128, 2024);
  const keys = Array.from({ length: 8_000 }, () => first.nextKey());
  assert.deepEqual(keys.slice(0, 100), Array.from({ length: 100 }, () => second.nextKey()));
  assert.ok(keys.every((key) => Number.isInteger(key) && key >= 0 && key < 128));
  const hot = keys.filter((key) => key < 10).length;
  const cold = keys.filter((key) => key >= 118).length;
  assert.ok(hot > cold * 5, `expected Zipfian skew, hot=${hot}, cold=${cold}`);
  const uniform = new UniformKeyGenerator(128, 2024);
  const uniformHot = Array.from({ length: 8_000 }, () => uniform.nextKey())
    .filter((key) => key < 10).length;
  assert.ok(hot > uniformHot * 2);
  assert.throws(() => new ZipfianKeyGenerator(10, 1, 0), RangeError);
  assert.equal(formatYCSBKey(42), 'user000000000042');
  assert.throws(() => formatYCSBKey(-1), RangeError);
});

test('all YCSB schedules honor operation mixes and seeded shuffling', () => {
  const expected = {
    A: { read: 50, update: 50 },
    B: { read: 95, update: 5 },
    C: { read: 100 },
    D: { read: 95, insert: 5 },
    E: { scan: 95, insert: 5 },
    F: { read: 50, rmw: 50 },
  };
  for (const [workload, counts] of Object.entries(expected)) {
    const schedule = buildOperationSchedule(workload, 100, new SeededRandom(55));
    assert.equal(schedule.length, 100);
    const actual = Object.fromEntries(Object.keys(WORKLOADS[workload].mix).map((operation) => [
      operation,
      schedule.filter((candidate) => candidate === operation).length,
    ]));
    assert.deepEqual(actual, counts);
    assert.deepEqual(schedule, buildOperationSchedule(workload, 100, new SeededRandom(55)));
  }
  const uneven = buildOperationSchedule('B', 97, new SeededRandom(8));
  assert.equal(uneven.length, 97);
  assert.equal(uneven.filter((operation) => operation === 'update').length, 5);
  assert.throws(() => buildOperationSchedule('missing', 10, new SeededRandom()), RangeError);
  assert.throws(() => buildOperationSchedule('A', 0, new SeededRandom()), RangeError);
});

test('latency statistics and metric guards reject invalid measurements', () => {
  assert.deepEqual(latencyMetrics([4, 1, 3, 2]), {
    p50Ms: 2,
    p95Ms: 4,
    p99Ms: 4,
    maxLatencyMs: 4,
  });
  assertOrderedLatencies(latencyMetrics([0, 0, 1]));
  assert.throws(() => latencyMetrics([]), TypeError);
  assert.throws(() => latencyMetrics([Number.NaN]), TypeError);
  assert.doesNotThrow(() => assertPositiveMetrics({ throughput: 1, nested: { p99: 0.5 } }));
  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => assertPositiveMetrics({ value: invalid }), RangeError);
  }
  assert.throws(() => assertPositiveMetrics({ value: 'fast' }), TypeError);
  assert.match(asciiBar('A', 5, 10, 10), /^A\s+\| #+\.+ 5$/);
});

test('Raft benchmark preserves deterministic virtual-time results', () => {
  const first = runRaftScenario('faulty', { operationCount: 8, seed: 9182 });
  const second = runRaftScenario('faulty', { operationCount: 8, seed: 9182 });
  assert.equal(first.committed, 8);
  assert.equal(second.committed, 8);
  assert.equal(first.metrics.virtualDurationMs, second.metrics.virtualDurationMs);
  assert.deepEqual(first.metrics.commitLatency, second.metrics.commitLatency);
  assert.deepEqual(first.network.stats, second.network.stats);
  assert.ok(first.network.stats.dropped > 0);
  assert.ok(first.network.stats.duplicated > 0);
  assertMetricGroup(first.metrics);
  assert.throws(() => runRaftScenario('unknown'), RangeError);
});

test('CLI arguments select one benchmark scale', () => {
  assert.deepEqual(parseArguments([]), { mode: 'quick', help: false });
  assert.deepEqual(parseArguments(['--quick']), { mode: 'quick', help: false });
  assert.deepEqual(parseArguments(['--full']), { mode: 'full', help: false });
  assert.deepEqual(parseArguments(['--help']), { mode: 'quick', help: true });
  assert.deepEqual(parseArguments(['--quick', '--output-dir', 'tmp-out']), { mode: 'quick', help: false, outputDirectory: 'tmp-out' });
  assert.deepEqual(parseArguments(['--full', '--output-dir=tmp-out']), { mode: 'full', help: false, outputDirectory: 'tmp-out' });
  assert.throws(() => parseArguments(['--quick', '--full']), RangeError);
  assert.throws(() => parseArguments(['--output-dir']), RangeError);
  assert.throws(() => parseArguments(['--unknown']), RangeError);
});

test('quick runner emits complete positive metrics and parseable JSON and Markdown reports', { timeout: 120_000 }, async () => {
  const outputDirectory = await fs.mkdtemp(join(tmpdir(), 'aegis-bench-test-'));
  try {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['benchmarks/run-all.mjs', '--quick', '--output-dir', outputDirectory],
    { cwd: projectRoot, timeout: 110_000, maxBuffer: 4 * 1024 * 1024 },
  );
  assert.equal(stderr, '');
  assert.match(stdout, /Completed quick benchmarks/);

  const jsonPath = join(outputDirectory, 'results', 'latest.json');
  const markdownPath = join(outputDirectory, 'REPORT.md');
  const report = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
  const markdown = await fs.readFile(markdownPath, 'utf8');
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.mode, 'quick');
  assert.ok(Number.isSafeInteger(report.seed));
  assert.ok(!Number.isNaN(Date.parse(report.generatedAt)));
  assert.equal(report.environment.node, process.version);

  assert.deepEqual(report.ycsb.workloads.map((workload) => workload.workload), ['A', 'B', 'C', 'D', 'E', 'F']);
  const expectedCounts = {
    A: { read: 50, update: 50, insert: 0, scan: 0, rmw: 0 },
    B: { read: 95, update: 5, insert: 0, scan: 0, rmw: 0 },
    C: { read: 100, update: 0, insert: 0, scan: 0, rmw: 0 },
    D: { read: 95, update: 0, insert: 5, scan: 0, rmw: 0 },
    E: { read: 0, update: 0, insert: 5, scan: 95, rmw: 0 },
    F: { read: 50, update: 0, insert: 0, scan: 0, rmw: 50 },
  };
  for (const workload of report.ycsb.workloads) {
    assert.equal(workload.operationCount, 100);
    assert.deepEqual(workload.operations, expectedCounts[workload.workload]);
    assertMetricGroup(workload.metrics, `ycsb.${workload.workload}.metrics`);
    assertOrderedLatencies(workload.metrics);
    assert.ok(workload.metrics.blockCacheHitRate <= 1);
    assert.ok(workload.storage.blockCache.lookups > 0);
    assert.ok(workload.distribution === 'zipfian');
  }

  assert.equal(report.tsdb.totalSamples, report.tsdb.seriesCount * report.tsdb.samplesPerSeries);
  assert.ok(report.tsdb.seriesCount > 1);
  assert.equal(report.tsdb.compressedBytes > 0, true);
  assertMetricGroup(report.tsdb.metrics, 'tsdb.metrics');
  assertOrderedLatencies(report.tsdb.metrics.instantQuery);
  assertOrderedLatencies(report.tsdb.metrics.rangeAggregation);

  assert.deepEqual(report.raft.scenarios.map((scenario) => scenario.scenario), ['clean', 'faulty']);
  for (const scenario of report.raft.scenarios) {
    assert.equal(scenario.committed, scenario.operationCount);
    assert.equal(scenario.rejected, 0);
    assert.equal(scenario.incomplete, 0);
    assertMetricGroup(scenario.metrics, `raft.${scenario.scenario}.metrics`);
    assertOrderedLatencies(scenario.metrics.commitLatency);
    assert.ok(scenario.metrics.successfulCommitRatio <= 1);
  }
  assert.ok(report.raft.scenarios[1].network.stats.dropped > 0);
  assert.ok(report.raft.scenarios[1].network.stats.duplicated > 0);

  assert.match(markdown, /^# AegisDB Benchmark Report/m);
  assert.match(markdown, /## YCSB workloads/);
  assert.match(markdown, /## TSDB/);
  assert.match(markdown, /## Deterministic Raft simulation/);
  assert.match(markdown, /\| Workload \| Description \| Ops\/sec/);
  assert.match(markdown, /### YCSB throughput \(ops\/sec\)/);
  assert.match(markdown, /### TSDB query P99 latency/);
  assert.match(markdown, /### Raft virtual consensus throughput/);
  assert.ok((markdown.match(/```text/g) ?? []).length >= 4);
  assert.equal((markdown.match(/```/g) ?? []).length % 2, 0);
  } finally {
    await fs.rm(outputDirectory, { recursive: true, force: true });
  }
});
