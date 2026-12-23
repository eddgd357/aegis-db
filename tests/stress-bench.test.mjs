import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { latencyMetrics } from '../benchmarks/lib.mjs';
import {
  STRESS_SCALES,
  parseArguments,
  runColdDiskStress,
  runRaftStress,
  runTSDBStress,
} from '../benchmarks/stress-bench.mjs';

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL('../', import.meta.url));

/** @param {Record<string, number>} metrics */
function assertOrderedLatencies(metrics) {
  for (const name of ['p50Ms', 'p95Ms', 'p99Ms', 'maxLatencyMs']) {
    assert.ok(Number.isFinite(metrics[name]) && metrics[name] > 0, `${name} must be positive and finite`);
  }
  assert.ok(metrics.p50Ms <= metrics.p95Ms);
  assert.ok(metrics.p95Ms <= metrics.p99Ms);
  assert.ok(metrics.p99Ms <= metrics.maxLatencyMs);
}

/** @param {string} path */
async function readOrNull(path) {
  try {
    return await fs.readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

test('full stress scales enforce realistic record, scan, TSDB, and Raft minima', () => {
  assert.ok(STRESS_SCALES.full.recordCount >= 10_000);
  assert.ok(STRESS_SCALES.full.valueBytes >= 1_024 && STRESS_SCALES.full.valueBytes <= 2_048);
  assert.ok(STRESS_SCALES.full.blockCacheSize <= 256 * 1_024);
  assert.equal(STRESS_SCALES.full.scanEpochCount, 5);
  assert.ok(STRESS_SCALES.full.scanEpochCount * STRESS_SCALES.full.scansPerEpoch >= 10_000);
  assert.ok(STRESS_SCALES.full.seriesCount >= 64);
  assert.ok(STRESS_SCALES.full.samplesPerSeries >= 1_000);
  assert.ok(STRESS_SCALES.full.instantQueryCount >= 200);
  assert.ok(STRESS_SCALES.full.rangeQueryCount >= 200);
  assert.ok(STRESS_SCALES.full.raftOperationCount >= 500);
  assert.ok(STRESS_SCALES.full.raftInFlight >= 16);
});

test('nearest-rank latency sampling keeps percentiles distinct and rejects empty samples', () => {
  const samples = Array.from({ length: 100 }, (_unused, index) => index + 1);
  assert.deepEqual(latencyMetrics(samples), {
    p50Ms: 50,
    p95Ms: 95,
    p99Ms: 99,
    maxLatencyMs: 100,
  });
  assert.throws(() => latencyMetrics([]), TypeError);
});

test('cold-disk smoke verifies genuinely low cache hits, L2 spill, exact I/O, and five memory epochs', { timeout: 120_000 }, async () => {
  const result = await runColdDiskStress({ mode: 'quick', seed: 7123 });
  assert.equal(result.recordCount, STRESS_SCALES.quick.recordCount);
  assert.equal(result.operationCount, STRESS_SCALES.quick.operationCount);
  assert.equal(result.valueBytes, 1_024);
  assert.ok(result.deepestLevel >= 2);
  assert.ok(result.storage.levels.some((level) => level.level >= 2 && level.fileCount > 0 && level.bytes > 0));
  assert.ok(result.storage.sstables.fileCount > 0);
  assert.ok(result.storage.sstables.bytes > 0);
  assert.ok(result.storage.blockCache.capacityBytes <= 16 * 1_024);
  assert.ok(result.storage.blockCache.lookups > 0);
  assert.ok(result.metrics.blockCacheHitRate < 0.35, `hit rate was ${result.metrics.blockCacheHitRate}`);
  assert.equal(
    result.metrics.blockCacheHitRate,
    result.storage.blockCache.hits / result.storage.blockCache.lookups,
  );
  assertOrderedLatencies(result.metrics);

  const { components, readBytes, writeBytes } = result.storage;
  assert.deepEqual(Object.keys(components), ['wal', 'flush', 'compaction']);
  assert.ok(components.wal.writeBytes > 0);
  assert.ok(components.flush.writeBytes > 0);
  assert.ok(components.compaction.readBytes > 0);
  assert.ok(components.compaction.writeBytes > 0);
  assert.equal(components.wal.readBytes, 0);
  assert.equal(components.flush.readBytes, 0);
  assert.equal(readBytes.total, components.wal.readBytes + components.flush.readBytes + components.compaction.readBytes);
  assert.equal(writeBytes.total, components.wal.writeBytes + components.flush.writeBytes + components.compaction.writeBytes);
  assert.equal(result.storage.writeAmplification, writeBytes.total / result.storage.logicalWriteBytes);
  assert.equal(result.storage.readAmplification, readBytes.total / result.storage.logicalWriteBytes);
  assert.ok(result.metrics.blockReadAmplification > 0.65);

  const soak = result.memorySoak;
  assert.equal(soak.workload, 'E');
  assert.equal(soak.epochCount, 5);
  assert.equal(soak.epochs.length, 5);
  assert.equal(soak.totalScans, 100);
  assert.equal(soak.totalInserts, 5);
  assert.equal(soak.finalRecordCount, result.recordCount + soak.totalInserts);
  assert.ok(['plateau', 'growing', 'decreasing'].includes(soak.assessment));
  assert.equal(soak.heapGrowthBytes, soak.epochs.at(-1).endHeapUsedBytes - soak.epochs[0].startHeapUsedBytes);
  assert.equal(soak.rssGrowthBytes, soak.epochs.at(-1).endRssBytes - soak.epochs[0].startRssBytes);
  for (const [index, epoch] of soak.epochs.entries()) {
    assert.equal(epoch.epoch, index + 1);
    assert.equal(epoch.scans, 20);
    assert.equal(epoch.scannedEntries > 0, true);
    assert.equal(epoch.heapDeltaBytes, epoch.endHeapUsedBytes - epoch.startHeapUsedBytes);
    assert.equal(epoch.rssDeltaBytes, epoch.endRssBytes - epoch.startRssBytes);
    assert.ok(epoch.blockCacheHitRate >= 0 && epoch.blockCacheHitRate <= 1);
    assertOrderedLatencies(epoch);
  }
});

test('large TSDB smoke separates cold queries from warm percentiles and reports the root-cause fix', async () => {
  const result = await runTSDBStress({ mode: 'quick' });
  assert.equal(result.totalSamples, result.seriesCount * result.samplesPerSeries);
  assert.ok(result.totalSamples >= 1_024);
  assert.equal(result.instantQueryCount, 12);
  assert.equal(result.rangeQueryCount, 12);
  assert.ok(result.metrics.samplesPerSecond > 0);
  assert.match(result.rootCause.finding, /copied and sorted every historical sample/);
  assert.match(result.rootCause.fix, /binary-search/);
  for (const query of [result.queries.instant, result.queries.rangeAggregation]) {
    assert.equal(query.warmQueryCount, query.queryCount - 1);
    assert.ok(query.coldQueryMs > 0);
    assertOrderedLatencies(query.warm);
  }
  assert.equal(result.metrics.coldInstantQueryMs, result.queries.instant.coldQueryMs);
  assert.equal(result.metrics.coldRangeAggregationMs, result.queries.rangeAggregation.coldQueryMs);
  assert.deepEqual(result.metrics.instantQuery, result.queries.instant.warm);
  assert.deepEqual(result.metrics.rangeAggregation, result.queries.rangeAggregation.warm);
});

test('saturated Raft honors its window and distinguishes clean and faulty networks', () => {
  const result = runRaftStress({ mode: 'quick', seed: 9182 });
  assert.deepEqual(result.scenarios.map((scenario) => scenario.scenario), ['clean', 'faulty']);
  const [clean, faulty] = result.scenarios;
  for (const scenario of result.scenarios) {
    assert.equal(scenario.scheduling, 'saturated');
    assert.equal(scenario.inFlight, 16);
    assert.equal(scenario.maximumInFlight, 16);
    assert.equal(scenario.committed, 64);
    assert.equal(scenario.rejected, 0);
    assert.equal(scenario.incomplete, 0);
    assertOrderedLatencies(scenario.metrics.commitLatency);
  }
  assert.ok(clean.metrics.virtualConsensusCommitsPerSecond > faulty.metrics.virtualConsensusCommitsPerSecond);
  assert.ok(clean.metrics.commitLatency.p50Ms < faulty.metrics.commitLatency.p50Ms);
  assert.ok(faulty.network.stats.dropped > 0);
  assert.ok(faulty.network.stats.duplicated > 0);
  assert.ok(faulty.network.stats.reordered > 0);
});

test('stress CLI validates arguments and isolates both reports under --output-dir', { timeout: 120_000 }, async (t) => {
  assert.deepEqual(parseArguments([]), { mode: 'full', help: false });
  assert.deepEqual(parseArguments(['--quick']), { mode: 'quick', help: false });
  assert.deepEqual(parseArguments(['--full', '--output-dir=tmp-out']), { mode: 'full', help: false, outputDirectory: 'tmp-out' });
  assert.deepEqual(parseArguments(['--help']), { mode: 'full', help: true });
  assert.throws(() => parseArguments(['--quick', '--full']), RangeError);
  assert.throws(() => parseArguments(['--output-dir']), RangeError);
  assert.throws(() => parseArguments(['--unknown']), RangeError);

  const outputDirectory = await fs.mkdtemp(join(tmpdir(), 'aegis-stress-test-'));
  t.after(() => fs.rm(outputDirectory, { recursive: true, force: true }));
  const trackedJson = join(projectRoot, 'benchmarks', 'results', 'stress.json');
  const trackedMarkdown = join(projectRoot, 'benchmarks', 'STRESS_REPORT.md');
  const before = [await readOrNull(trackedJson), await readOrNull(trackedMarkdown)];
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['benchmarks/stress-bench.mjs', '--quick', '--output-dir', outputDirectory],
    { cwd: projectRoot, timeout: 110_000, maxBuffer: 4 * 1024 * 1024 },
  );
  assert.equal(stderr, '');
  assert.match(stdout, /Completed quick stress benchmarks/);

  const jsonPath = join(outputDirectory, 'results', 'stress.json');
  const markdownPath = join(outputDirectory, 'STRESS_REPORT.md');
  const report = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
  const markdown = await fs.readFile(markdownPath, 'utf8');
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.mode, 'quick');
  assert.equal(report.environment.node, process.version);
  assert.ok(!Number.isNaN(Date.parse(report.generatedAt)));
  assert.ok(report.coldDisk.operationCount > 0);
  assert.ok(report.tsdb.totalSamples > 0);
  assert.equal(report.raft.scenarios.length, 2);
  assert.match(markdown, /^# AegisDB Realistic Stress Report/m);
  assert.match(markdown, /## Cold-disk YCSB and Workload E soak/);
  assert.match(markdown, /## Large-scale TSDB/);
  assert.match(markdown, /## Saturated Raft/);
  assert.match(markdown, /\| Stage \| Read bytes \| Write bytes \| Read amp\. \| Write amp\. \|/);
  assert.deepEqual([await readOrNull(trackedJson), await readOrNull(trackedMarkdown)], before);
});
