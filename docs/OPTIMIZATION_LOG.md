# Performance Profiling & Optimization Log

## Method

- Runtime: Node.js v24.18.0 on win32/x64; zero external dependencies.
- Baseline command: `node benchmarks/run-all.mjs --quick` (generated 2026-12-20T17:20:18.685Z).
- Final command: `node benchmarks/run-all.mjs --quick` (generated 2026-12-20T18:07:29.218Z).
- Hot paths were inspected in `src/storage/`, `src/tsdb/`, `src/query/`, and `src/server/`.
- Targeted allocation and CPU profiles used `node:perf_hooks` through `benchmarks/optimization-profile.mjs`. These are single-run measurements on the same machine; small differences are sensitive to scheduling and filesystem cache state.
- Correctness was checked with the existing binary-format, corruption, crash-recovery, differential, integration, and concurrency suites plus 18 new optimization regressions.

## Applied optimizations

### CRC32C, varints, and WAL framing

- Added `crc32cByte()` with reusable synchronous byte scratch storage, eliminating a one-byte `Uint8Array` allocation for every WAL fragment and SSTable block checksum.
- Replaced BigInt arithmetic in safe-integer WAL and SSTable varints with exact numeric arithmetic while retaining ten-byte and safe-range validation.
- WAL and public numeric TSDB varints now write into fixed-capacity typed arrays and return zero-copy views. Posting-list varints use a five-byte typed buffer.
- WAL record tags and block-trailer zeroes are shared. Key and value views avoid intermediate copies before the final record snapshot.
- Each `WALWriter` reuses one block-sized frame across fragments and queued appends. Recovery retains slices of its private file buffer for full records and fragments, copying only when joining a fragmented logical record.
- WAL `encodePut()`, `encodeDelete()`, and `encodeBatch()` compute their exact sizes and write directly into one output buffer.

### SSTable prefix encoding and BlockCache

- SSTable blocks now compute exact encoded length first, allocate one output buffer, and write varints, prefix suffixes, values, restart points, and counts directly into it. This replaces per-entry header buffers, per-restart buffers, chunk arrays, and final concatenation.
- Uncompressed stored blocks use their existing payload view instead of copying it.
- Block-cache keys are precomputed once per SSTable data block instead of on every lookup.
- `BlockCache` uses a Map plus an intrusive doubly linked LRU list. Hits update pointers without Map deletion/reinsertion or iterator-result allocation; eviction consumes the oldest node directly.
- Internal-key tags use numeric encoding and decoding, and internal-key comparisons inspect bytes directly without allocating decoded keys or BigInt values. Public decoded entries still return defensive copies.

### SkipList, MemTable, and Bloom filter

- SkipList predecessor arrays are reused across `set()` and `delete()` calls. A guarded fallback allocates independent scratch for reentrant comparator operations, and `finally` releases scratch after failures.
- Range lower-bound searches traverse nodes directly instead of allocating a predecessor array.
- Bloom filters keep their two hash values in a reusable `Uint32Array`, including deserialized instances. String hashing uses reusable UTF-8 scratch storage instead of allocating an encoded array per key.
- Internal MemTable iteration exposes read-only internal-key views for flush, scan, and compaction pipelines, avoiding decode/copy work. Public iteration retains defensive key and value copies.

### SSTable reader and Version lifecycle

- Each immutable `Version` caches SSTable open promises and readers, sharing file handles, metadata, indexes, Bloom filters, and block-cache access across point reads, scans, and compactions.
- Released Versions close their cached readers before obsolete-file deletion. `VersionSet.close()` drains pending readers for every live Version, and failed opens are evicted so they can be retried.

### Gorilla bit packing and varints

- `BitWriter` reserves geometrically grown typed-array capacity once per multi-bit write instead of growing while crossing individual byte boundaries.
- Numeric `writeBits()` and `readBits()` pack up to 53 significant bits with arithmetic, avoiding BigInt conversion and per-chunk BigInt shifts/masks. Small nonnegative BigInt writes use the same numeric path when their width permits.
- Wide and negative BigInt fields retain arbitrary-width behavior and full 64-bit Gorilla compatibility. Numeric timestamp decoding rewinds to exact 64-bit arithmetic when an intermediate delta or wrapped result leaves the safe-integer range.
- Gorilla timestamps use a numeric fast path for ordinary safe deltas. Float XOR encoding and decoding use two 32-bit words and leading/trailing-zero instructions, reserving BigInt for significant blocks wider than 53 bits.

### Vectorized execution

- `FilterOperator` reuses typed selection scratch across batches and returns the input batch for an all-pass selection.
- `ColumnBatch.select()` writes one final `Uint32Array` directly and constructs a column-sharing view without intermediate JavaScript arrays or reprocessing columns and null masks. Returned selections own their final index vector, so later filter calls cannot mutate earlier results.
- Single-primitive hash keys use native Map keys, bypassing canonical-array construction and JSON serialization. Null/undefined coalescing, number/BigInt distinction, signed zero, NaN, and object canonicalization retain their previous semantics. Complex keys still use the canonical stable representation.
- Hash aggregates fold rows directly into reusable accumulators instead of retaining per-group row arrays. Streaming inputs are consumed batch by batch, and aggregate arguments are evaluated at most once per row.

### TSDB ingest and queries

- TSDB WAL batches precompute payload sizes and write all frames into one output allocation.
- Canonical label keys avoid temporary entry arrays and repeated sorting for normalized label objects.
- `queryLatest()` tracks only the newest visible sample per series instead of materializing and sorting every sample in each lookback window. Range-query series keys are computed once before sorting.

### RESP streaming codec

- Replaced repeated `Buffer.concat()` calls with reusable linear buffer storage, geometric growth, unread-byte compaction, and capacity reuse across pushes.
- Each incoming chunk is copied at most once into retained storage. Caller-owned bytes are never reused as writable parser storage, so caller mutation cannot corrupt incomplete frames.
- Line scanning is bounded by the logical buffer end, excluding stale bytes in retained capacity. Integer parsing uses arithmetic for common values and BigInt only for wide values. Existing bulk, line, array, nesting, and total-buffer limits remain enforced.

## Quick benchmark comparison

Throughput deltas are positive for improvement. Latency deltas are negative for improvement. Input seeds, operation counts, compression output, and deterministic virtual Raft results are unchanged.

### YCSB

| Workload | Ops/sec before | Ops/sec after | Throughput delta | P99 ms before | P99 ms after | P99 delta |
|---|---:|---:|---:|---:|---:|---:|
| A | 3827.019 | 22188.693 | +479.8% | 1.215 | 0.137 | -88.8% |
| B | 1613.221 | 49679.567 | +2979.5% | 1.245 | 0.235 | -81.1% |
| C | 1085.532 | 74354.971 | +6749.6% | 1.302 | 0.103 | -92.1% |
| D | 1516.100 | 70338.327 | +4539.4% | 1.111 | 0.135 | -87.9% |
| E | 1045.933 | 13492.363 | +1190.0% | 1.647 | 0.459 | -72.1% |
| F | 4278.697 | 18930.789 | +342.4% | 1.008 | 0.251 | -75.1% |

### TSDB

| Measurement | Before | After | Delta |
|---|---:|---:|---:|
| Sustained ingest (samples/sec) | 37386.089 | 41836.446 | +11.9% |
| Ingest duration (ms) | 10.271 | 9.179 | -10.6% |
| Gorilla bytes/sample | 8.487 | 8.487 | 0.0% |
| Gorilla compression ratio | 1.885 | 1.885 | 0.0% |
| Instant query P50 (ms) | 0.052 | 0.040 | -22.5% |
| Instant query P99 (ms) | 1.326 | 1.079 | -18.6% |
| Range aggregation P50 (ms) | 0.138 | 0.101 | -26.7% |
| Range aggregation P99 (ms) | 7.432 | 6.403 | -13.8% |

### Deterministic Raft simulation

| Network | Virtual commits/sec before | Virtual commits/sec after | Wall commits/sec before | Wall commits/sec after | Wall delta |
|---|---:|---:|---:|---:|---:|
| clean | 104.167 | 104.167 | 368.276 | 368.060 | -0.1% |
| faulty | 104.167 | 104.167 | 394.146 | 379.305 | -3.8% |

## Targeted profile comparison

All values are elapsed milliseconds; lower is better. The after column is the final isolated run of `node benchmarks/optimization-profile.mjs`.

| Profile | Before | After | Delta |
|---|---:|---:|---:|
| CRC32C, 64 KiB × 512 | 70.383 | 71.644 | +1.8% |
| WAL `encodeBatch` × 20,000 | 25.788 | 7.254 | -71.9% |
| SkipList set/get 20,000 entries | 13.095 | 10.665 | -18.6% |
| Bloom queries × 50,000 | 26.268 | 19.456 | -25.9% |
| Gorilla bit pack/read × 100,000 | 27.190 | 4.922 | -81.9% |
| Selection filter, 200 batches | 33.901 | 13.448 | -60.3% |
| Hash aggregate, 20,000 rows | 24.307 | 12.604 | -48.1% |
| RESP fragmented commands × 5,000 | 17.813 | 13.720 | -23.0% |
| BlockCache hits × 100,000 | 3.242 | 2.303 | -29.0% |
| SSTable prefix build, 5,000 entries | 36.766 | 42.147 | +14.6% |
| SSTable cached reads × 5,000 | 46.385 | 44.405 | -4.3% |
| WAL framing, 2,000 records | 50.983 | 61.570 | +20.8% |

The largest targeted reductions are in Gorilla bit packing and WAL batch encoding. CRC32C, SSTable prefix-build, and WAL-framing differences are reported as measured; allocation reductions do not guarantee lower latency in every isolated run.

## Verification

- `node --test tests/optimization.test.mjs`: 18 tests passed, 0 failed, exit code 0.
- `npm test`: 465 tests passed, 0 failed, 0 skipped, exit code 0.
- Final `node benchmarks/run-all.mjs --quick`: completed all 6 YCSB workloads, 384 TSDB samples, and 2 Raft networks with exit code 0.
