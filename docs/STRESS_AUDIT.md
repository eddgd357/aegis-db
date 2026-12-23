# Stress Audit Summary

The full run used 10,000 records with 1,536-byte values, a 128 KiB block cache, and a 256 KiB MemTable threshold. Data reached L4. Across 20,000 uniform reads, the cache hit rate was exactly 148/20,000 = 0.0074 (0.74%), with 0.9926 block reads per operation. Total WAL, flush, and compaction writes produced 3.035× write amplification; compaction read amplification was 1.011×. Exact per-stage bytes, per-level SSTable counts, and P50/P95/P99/max latencies are in `benchmarks/results/stress.json`.

## Optimization pass (2026-12-22)

Four concrete bottlenecks identified in the baseline stress report were fixed at the root cause:

1. **Unbounded `ArrayBuffer` retention in `TransactionManager._versions` (`src/storage/mvcc.mjs`)**
   - When attached to an `LSMStore` (which already stores durable MVCC versions in MemTables/SSTables), `_publish()` previously copied and retained every historical `value` buffer in RAM forever — even with zero active transactions or snapshots, and after `flush()`/`compact()`.
   - Store-backed managers now delegate value reads to `store.getEntry()` / `store.scan()`, track only the newest conflict sequence while transactions/snapshots are active, and clear `_versions` as soon as active counts reach zero.
   - Controlled `--expose-gc` soak (2,000 × 1.5 KiB puts + 5 × 1,000 scans): post-GC `arrayBuffers` fell from **20.7 → 36.3 MB** to **2.8 → 1.8 MB** (`txVersions: 0`), post-GC `external` fell from **23.0 → 40.9 MB** to **5.1 → 4.1 MB**, and post-GC RSS growth flattened from **+40.6 MB** to **+0.6 MB**.
   - In the full Workload E run (10,000 scans across 5 epochs without forced GC), heap delta improved from `+5.66 MB` to **`-2.05 MB`** (Epoch 5 RSS delta **`-1.00 MB`**, overall RSS delta reduced from `+64.32 MB` to `+38.90 MB` transient before GC).

2. **Cubic safety-check overhead in `RaftSimulator` (`src/raft/simulator.mjs`, `benchmarks/raft-bench.mjs`)**
   - `verifySafety()` previously re-ran full prefix matching across every log entry on every simulation event (`O(events × nodes × N²)`), and `_captureCommittedEntries()` re-cloned every committed entry on every step.
   - Added per-node entry-reference caching and commit/prefix frontiers so all four safety invariants remain checked at every step without redundant cloning or unchanged-prefix re-scans. Replaced the `history.reduce` polling loop in `raft-bench.mjs` with an `O(inFlight)` active-record set.
   - Saturated Raft (500 ops, window 64): clean wall throughput jumped from **22.433 → 1,132.806 commits/sec (50.5×)** and faulty jumped from **19.093 → 1,094.954 commits/sec (57.3×)**, with identical deterministic virtual throughput (**12,500** clean vs **6,410** faulty commits/sec, P50 **5** vs **9** virtual ms).

3. **Redundant cloning, map rebuilding, and sorting in TSDB/PromQL range queries (`src/tsdb/tsdb.mjs`, `src/query/promql-executor.mjs`)**
   - Head-only, tombstone-free queries now skip per-sample cloning and redundant `Map`/filter/re-sort passes via internal read-only `_queryRangeViews()`; `PromQLExecutor` uses read-only views inside range functions and skips unused `samples.map(s => s.value)` allocations.
   - Full TSDB stress (64 series × 1,000 samples, 200 queries): warm range-aggregation **P50 fell from 2.163 → 0.353 ms (6.1× faster)**, **P99 from 4.851 → 0.744 ms (6.5× faster)**, **Max from 5.136 → 0.882 ms**, and cold query from **11.944 → 7.240 ms** (warm instant P50 **0.012 → 0.008 ms**).

4. **Writer registry cleanup in `ColumnFileManager` (`src/engine/aegis-engine.mjs`)**
   - Wrapped `writer.finish()` inside `createWriter()` so finished writers are removed from `this.writers` immediately rather than lingering until engine shutdown.

Use `node benchmarks/stress-bench.mjs --full --output-dir <dir>` to reproduce the suite without replacing the tracked reports. The quick mode is intended for smoke tests only.
