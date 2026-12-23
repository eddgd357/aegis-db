#!/usr/bin/env node

import { promises as fs } from 'node:fs';
import { arch, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { asciiBar, assertPositiveMetrics, formatNumber, temporaryBenchmarkDirectory } from './lib.mjs';
import { runRaftBenchmark } from './raft-bench.mjs';
import { runTSDBBenchmark } from './tsdb-bench.mjs';
import { runYCSBBenchmark } from './ycsb.mjs';

const BENCHMARK_DIRECTORY = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_JSON_PATH = join(BENCHMARK_DIRECTORY, 'results', 'latest.json');
export const DEFAULT_MARKDOWN_PATH = join(BENCHMARK_DIRECTORY, 'REPORT.md');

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

/** @param {number} value @returns {string} */
function number(value) { return formatNumber(value, 3); }

/** @param {string} title @param {Array<{label: string, value: number}>} rows @returns {string} */
export function asciiBarChart(title, rows) {
  if (rows.length === 0) throw new RangeError('ASCII chart requires at least one row');
  const maximum = Math.max(...rows.map((row) => row.value));
  return `### ${title}\n\n\`\`\`text\n${rows.map((row) => asciiBar(row.label, row.value, maximum)).join('\n')}\n\`\`\``;
}

/** @param {object} report @returns {string} */
export function formatMarkdownReport(report) {
  const lines = [
    '# AegisDB Benchmark Report',
    '',
    `- Mode: **${report.mode}**`,
    `- Generated: ${report.generatedAt}`,
    `- Runtime: ${report.environment.node} on ${report.environment.platform}/${report.environment.arch}`,
    `- Deterministic input seed: ${report.seed}`,
    '',
    'All latencies are milliseconds. Cache hit rate and commit ratio are fractions in (0, 1]. RSS and heap columns are absolute memory deltas in bytes.',
    '',
    '## YCSB workloads',
    '',
    '| Workload | Description | Ops/sec | P50 | P95 | P99 | Max | Write amp. | Cache hit | RSS delta | Heap delta |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const workload of report.ycsb.workloads) {
    const metrics = workload.metrics;
    lines.push(`| ${workload.workload} | ${workload.description} | ${number(metrics.opsPerSec)} | ${number(metrics.p50Ms)} | ${number(metrics.p95Ms)} | ${number(metrics.p99Ms)} | ${number(metrics.maxLatencyMs)} | ${number(metrics.writeAmplification)} | ${number(metrics.blockCacheHitRate)} | ${number(metrics.rssDeltaBytes)} | ${number(metrics.heapDeltaBytes)} |`);
  }
  lines.push(
    '',
    'Operation counts and distributions for every workload are available in `results/latest.json`. Read-only write amplification is reported as the neutral value 1.',
    '',
    asciiBarChart('YCSB throughput (ops/sec)', report.ycsb.workloads.map((workload) => ({
      label: `Workload ${workload.workload}`,
      value: workload.metrics.opsPerSec,
    }))),
    '',
    asciiBarChart('YCSB P99 latency (ms)', report.ycsb.workloads.map((workload) => ({
      label: `Workload ${workload.workload}`,
      value: workload.metrics.p99Ms,
    }))),
    '',
    '## TSDB',
    '',
    `Multi-series input: ${report.tsdb.seriesCount} series × ${report.tsdb.samplesPerSeries} samples = ${report.tsdb.totalSamples} samples.`,
    '',
    '| Measurement | Value |',
    '|---|---:|',
    `| Sustained ingest (samples/sec) | ${number(report.tsdb.metrics.samplesPerSecond)} |`,
    `| Ingest duration (ms) | ${number(report.tsdb.metrics.ingestDurationMs)} |`,
    `| Gorilla compressed bytes/sample | ${number(report.tsdb.metrics.gorillaBytesPerSample)} |`,
    `| Gorilla compression ratio (raw/compressed) | ${number(report.tsdb.metrics.gorillaCompressionRatio)} |`,
    `| Instant query P50/P95/P99/max (ms) | ${number(report.tsdb.metrics.instantQuery.p50Ms)} / ${number(report.tsdb.metrics.instantQuery.p95Ms)} / ${number(report.tsdb.metrics.instantQuery.p99Ms)} / ${number(report.tsdb.metrics.instantQuery.maxLatencyMs)} |`,
    `| Range aggregation P50/P95/P99/max (ms) | ${number(report.tsdb.metrics.rangeAggregation.p50Ms)} / ${number(report.tsdb.metrics.rangeAggregation.p95Ms)} / ${number(report.tsdb.metrics.rangeAggregation.p99Ms)} / ${number(report.tsdb.metrics.rangeAggregation.maxLatencyMs)} |`,
    '',
    asciiBarChart('TSDB query P99 latency (ms)', [
      { label: 'Instant', value: report.tsdb.metrics.instantQuery.p99Ms },
      { label: 'Range agg.', value: report.tsdb.metrics.rangeAggregation.p99Ms },
    ]),
    '',
    '## Deterministic Raft simulation',
    '',
    '| Network | Committed | Virtual commits/sec | Wall commits/sec | Simulation speed (virtual ms/wall ms) | Events/sec | Commit P99 (virtual ms) |',
    '|---|---:|---:|---:|---:|---:|---:|',
  );
  for (const scenario of report.raft.scenarios) {
    lines.push(`| ${scenario.scenario} | ${scenario.committed}/${scenario.operationCount} | ${number(scenario.metrics.virtualConsensusCommitsPerSecond)} | ${number(scenario.metrics.wallClockCommitsPerSecond)} | ${number(scenario.metrics.wallClockSimulationSpeed)} | ${number(scenario.metrics.simulationEventsPerSecond)} | ${number(scenario.metrics.commitLatency.p99Ms)} |`);
  }
  lines.push(
    '',
    'The faulty scenario injects deterministic packet loss, duplication, reordering, and variable latency. Raft safety invariants are checked before each result is emitted.',
    '',
    asciiBarChart('Raft virtual consensus throughput (commits/sec)', report.raft.scenarios.map((scenario) => ({
      label: scenario.scenario,
      value: scenario.metrics.virtualConsensusCommitsPerSecond,
    }))),
    '',
  );
  return lines.join('\n');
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

/**
 * Execute all suites and write both reports.
 * @param {string|{mode?: 'quick'|'full', seed?: number, outputDirectory?: string, writeReports?: boolean, directory?: string}} [options={}]
 */
export async function runAll(options = {}) {
  if (typeof options === 'string') options = { mode: options };
  const mode = options.mode ?? 'quick';
  if (!['quick', 'full'].includes(mode)) throw new RangeError(`Unknown benchmark mode: ${mode}`);
  const seed = options.seed ?? 0xae615;
  if (!Number.isSafeInteger(seed)) throw new TypeError('seed must be a safe integer');
  const ownedDirectory = options.directory === undefined;
  const directory = options.directory ?? await temporaryBenchmarkDirectory('aegis-all-benchmarks-');
  try {
    const ycsb = await runYCSBBenchmark({ mode, seed, directory: join(directory, 'ycsb') });
    const tsdb = await runTSDBBenchmark({ mode, directory: join(directory, 'tsdb') });
    const raft = runRaftBenchmark({ mode, seed });
    for (const workload of ycsb.workloads) assertPositiveMetrics(workload.metrics, `ycsb.${workload.workload}.metrics`);
    assertPositiveMetrics(tsdb.metrics, 'tsdb.metrics');
    for (const scenario of raft.scenarios) assertPositiveMetrics(scenario.metrics, `raft.${scenario.scenario}.metrics`);
    const report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      mode,
      seed,
      environment: { node: process.version, platform: platform(), arch: arch() },
      ycsb,
      tsdb,
      raft,
    };
    if (options.writeReports !== false) {
      const outputDirectory = options.outputDirectory ?? BENCHMARK_DIRECTORY;
      const jsonPath = join(outputDirectory, 'results', 'latest.json');
      const markdownPath = join(outputDirectory, 'REPORT.md');
      await atomicWrite(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
      await atomicWrite(markdownPath, formatMarkdownReport(report));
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
    console.log('Usage: node benchmarks/run-all.mjs [--quick|--full] [--output-dir <dir>]');
    return;
  }
  const report = await runAll({ mode, ...(outputDirectory === undefined ? {} : { outputDirectory }) });
  console.log(`Completed ${mode} benchmarks: ${report.ycsb.workloads.length} YCSB workloads, ${report.tsdb.totalSamples} TSDB samples, ${report.raft.scenarios.length} Raft networks.`);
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
