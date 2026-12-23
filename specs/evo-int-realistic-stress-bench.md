# Evolution Task: Realistic Cold-Disk Stress Benchmark & TSDB Latency Audit

Read `ARCHITECTURE.md`, `benchmarks/ycsb.mjs`, `benchmarks/tsdb-bench.mjs`, `benchmarks/raft-bench.mjs`, `benchmarks/run-all.mjs`, `benchmarks/REPORT.md`, and `src/query/promql-executor.mjs`.

Create a realistic, honest stress-benchmark suite that addresses real-world limits hidden by `--quick`:
1. **Cold-Disk / Low-Cache YCSB Stress (`benchmarks/stress-bench.mjs`)**:
   - Run 10,000+ records (1–2 KiB values) with a deliberately small `BlockCache` (e.g. 64–256 KiB) and small MemTable threshold so data spills across L0 -> L1 -> L2+ SSTables and **cache hit rate drops genuinely low** (verify and report exact hit rate, read/write amplification broken down by WAL / Flush / Compaction, SSTable counts/bytes per level, and P50/P95/P99/Max latency).
   - Run a multi-epoch memory soak on Workload E (short range scan, 10,000+ scans across 5 consecutive epochs) sampling heap/RSS deltas per epoch to verify whether memory plateaus or grows.
2. **Large-Scale TSDB Stress + 6.3 ms Range-Aggregation Root-Cause Fix**:
   - Scale to 64+ series × 1,000+ samples (64,000+ samples total) and 200+ instant & range queries, separating **first cold query** from **warm steady-state P50/P95/P99/Max**.
   - Diagnose why `avg by (region) (avg_over_time(telemetry[5m]))` took ~6.3 ms on only 384 samples in `--quick`. If there is a real bottleneck in `src/query/promql-executor.mjs` or `src/tsdb/`, fix it cleanly at the root cause with before/after measurements and focused regression tests.
3. **Saturated Raft Throughput Benchmark**:
   - Keep `runRaftBenchmark` backward-compatible with existing tests, and add a **saturated / back-to-back** scenario (e.g. 500+ ops submitted with bounded concurrency window `inFlight = 16/64` instead of fixed 10 ms pacing) across `clean` and `faulty` networks so clean vs faulty commits/sec and P50/P95/P99 genuinely reflect consensus saturation limits.
4. **Report & Tests**:
   - Write `benchmarks/STRESS_REPORT.md` and `benchmarks/results/stress.json` (supporting `--output-dir <dir>` so tests never overwrite tracked reports!).
   - Append a concise plain-summary analysis to `docs/STRESS_AUDIT.md`.
   - Write `tests/stress-bench.test.mjs` testing small-scale smoke runs of all 3 stress paths (verifying low cache hit rate actually occurs with a tiny cache, saturated Raft differentiates clean vs faulty networks, distinct percentile sampling works, and `--output-dir` isolation works).

Run `node --test tests/stress-bench.test.mjs` and `npm test` until exit code 0.