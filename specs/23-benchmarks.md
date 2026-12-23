# Task 23: YCSB & TSDB Benchmark Suite + Report Generator (`benchmarks/`)

Read `ARCHITECTURE.md`, `src/storage/lsm-store.mjs`, `src/tsdb/tsdb.mjs`, `src/query/executor.mjs`, and `package.json` first.

Implement a reproducible benchmark suite in `benchmarks/`:

## Requirements
- `benchmarks/ycsb.mjs`:
  - Implements **Zipfian** & uniform key generators (seeded deterministic PRNG).
  - Runs YCSB-style workloads:
    - **Workload A**: Update-heavy (50% read / 50% update)
    - **Workload B**: Read-mostly (95% read / 5% update)
    - **Workload C**: Read-only (100% read)
    - **Workload D**: Read-latest (95% read / 5% insert)
    - **Workload E**: Short range scan (95% scan / 5% insert)
    - **Workload F**: Read-modify-write (50% read / 50% RMW via MVCC tx)
  - Measures ops/sec, P50/P95/P99/max latency (ms), write amplification, BlockCache hit rate, RSS/heap delta.
- `benchmarks/tsdb-bench.mjs`:
  - Benchmarks sustained ingest throughput (samples/sec), Gorilla compression ratio (bytes/sample), instant query latency, and range aggregation latency across multi-series telemetry.
- `benchmarks/raft-bench.mjs`:
  - Benchmarks deterministic Raft simulation throughput (virtual consensus commits/sec & real wall-clock sim speed) under clean and faulty networks.
- `benchmarks/run-all.mjs`:
  - CLI runner supporting `--quick` (fast CI-friendly scale) and `--full` modes.
  - Writes structured JSON report (`benchmarks/results/latest.json`) and formatted Markdown report (`benchmarks/REPORT.md`) with comparison tables and ASCII bar charts.
- Add `tests/benchmarks.test.mjs` executing `--quick` mode programmatically and validating all emitted metrics are finite, positive, non-NaN, and report files parse cleanly.

Run `node benchmarks/run-all.mjs --quick` and `node --test tests/benchmarks.test.mjs`, ensuring exit code 0.
