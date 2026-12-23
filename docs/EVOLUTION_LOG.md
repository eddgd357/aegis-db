# Evolution Log

## 2026-12-21 — Cycle 1: Cross-engine differential chaos

Added `tests/evo-chaos-cycle-1.test.mjs`, a deterministic campaign using seed `202697` for model-based LSM, TSDB, SQL/PromQL, Raft, RESP/HTTP, B+Tree, search, graph, columnar, vector, CDC, and geo verification. The campaign covers empty binary values, maximum Unicode code points, surrogate pairs, large finite numbers, torn-WAL crash/reopen loops, concurrent writes with compactions, and historical snapshots.

Fixed a TSDB newest-write precedence bug in `src/tsdb/tsdb.mjs`. Tombstone garbage collection could recreate an older compacted block after a newer level-0 block. Query merging used physical block order, allowing the older value at a duplicate series/timestamp to replace the newer value in memory and after reopen. Compacted blocks now retain the newest parent block's logical `createdAt` timestamp, block tracking keeps that logical order, and compaction merges parents in the same order. Added a focused level-crossing tombstone-GC regression to `tests/tsdb-engine.test.mjs`; the differential campaign also covers duplicate timestamps across repeated flushes, compactions, deletes, and reopens.

## 2026-12-21 — Cycle 1: Streaming scans and posting-list allocations

Reviewed the largest query/storage modules and `benchmarks/REPORT.md`. The baseline `node benchmarks/run-all.mjs --quick` run completed six YCSB workloads, 384 TSDB samples, and both Raft networks. Implemented three allocation/performance improvements and one redundant-I/O fix with unchanged public APIs and serialization formats.

- `LSMStore.scan()` and `BPlusTree.scan()` previously materialized every visible entry before yielding the first forward result. Forward scans now yield directly and stop at their limit, reducing scan-owned result storage from O(result size) to O(1); reverse scans retain the buffering needed to return the highest keys. Early iterator return still closes merge inputs and releases MemTable references.
- B+Tree scan setup decoded the initial leaf and then read the same page again. The decoded leaf is now reused for both bounded and unbounded scans.
- `PostingList` set operations expanded bitmap inputs into JavaScript arrays. Intersection, union, and difference now use direct 32-bit word operations for bitmap pairs and sorted-array/bitmap paths for mixed inputs. Results retain the existing array/bitmap threshold and trim unused trailing words.
- Posting serialization previously created an ID snapshot, one typed array per delta, and a chunk list. A private sorted-ID stream now supports a sizing pass and direct varint writes into one output allocation; the independent byte-for-byte regression confirms format compatibility.

Targeted measurements are medians of seven runs on Node.js v24.18.0/win32-x64. Each set-operation timing covers 100 operations on bitmap lists of 12,000 and 11,000 IDs; serialization covers 500 lists of 12,000 IDs.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| Bitmap union | 15.808 | 1.023 | -93.5% |
| Bitmap intersection | 6.691 | 5.653 | -15.5% |
| Bitmap difference | 7.271 | 0.806 | -88.9% |
| Serialization | 1257.013 | 160.480 | -87.2% |

The final quick benchmark used the same deterministic seed and operation counts. YCSB E throughput improved from 16,018.453 to 18,789.223 ops/sec (+17.3%) and P99 fell from 0.410 to 0.279 ms (-32.0%); TSDB range-aggregation P99 fell from 6.878 to 6.443 ms (-6.3%). Other short-run throughput and latency results varied in both directions. The first post-change run also contained an 11.912 ms workload-A outlier despite unchanged P99, so the quick command was repeated; the final run is recorded in `benchmarks/REPORT.md`.

Added `tests/evo-perf-cycle-1.test.mjs` with six focused tests covering first-result streaming, early cleanup, initial-leaf reuse, reverse/limit behavior, every posting-container pairing, mixed-capacity growth, sparse-result compaction, independent serialization bytes, and deterministic microbenchmark diagnostics.

Verification: `node --test tests/evo-perf-cycle-1.test.mjs` passed 6/6 tests and `npm test` passed 617/617 tests with zero failures and exit code 0.

## 2026-12-21 — Cycle 2: Cross-engine differential chaos

Added `tests/evo-chaos-cycle-2.test.mjs`, a deterministic campaign using seed `202794`. Independent models drive binary LSM/B+Tree mutations, ranges, snapshots, concurrent writes and compactions, torn atomic-batch recovery, TSDB duplicate writes and tombstones, PromQL evaluation, and repeated reopen cycles. A chained five-node Raft workflow exercises crashes, partitions, link failures, snapshots, SQL, TSDB/PromQL, RESP, and HTTP, including concurrent network writes and administrative compaction. Additional exact-model checks cover RESP fragmentation and malformed input, search, columnar predicates and pruning, CDC replay/materialized views/pagination, graph mutations and shortest paths, vector nearest neighbors, and spatial indexes. Boundary data includes empty buffers, invalid UTF-8 bytes, maximum Unicode code points, surrogate pairs, subnormal coordinates, nulls, NaN, signed zero, and very large finite numbers.

Fixed a canonical-longitude precision bug in `src/geo/geohash.mjs`. `normalizeLongitude()` applied modulo wrapping even to inputs already in `[-180, 180]`, introducing rounding drift before geohash encoding. The decoded cell could consequently exclude the original coordinate, including ordinary longitudes and negative subnormal values. Canonical inputs now pass through unchanged, while out-of-range values retain the existing wrapping behavior. The Cycle 2 round-trip checks verify containment at normal, polar, dateline, and subnormal boundaries.

## 2026-12-21 — Cycle 2: Deep review and performance pass

Reviewed the largest query, compression, and storage modules and ran the quick benchmark before and after the pass. Implemented three focused improvements with unchanged public results and formats.

- `TopNOperator` previously sorted and retained evaluated keys for every input row before slicing. It now keeps a worst-first heap of `offset + limit` rows, evaluates each sort expression once, and applies the same null, direction, and original-index tie-breaking comparator as a full sort. Key storage falls from O(input rows) to O(offset + limit), and selection is O(n log k) instead of O(n log n). Legacy slice-coercion inputs and unbounded requests retain the full-sort path.
- `GorillaChunkDecoder.decodeRange()` previously created and cached every sample object, created a filtered array, and cloned selected objects. Timestamp/value columns are now decoded and validated once, ranges allocate objects only for matches, and full decoding still materializes its independent public snapshots. Range calls no longer populate the full-sample cache.
- `EquiDepthHistogram` bucket construction no longer creates a slice and mapped key array for every bucket. It reads the sorted values directly and builds only the distinct-key set, preserving heavy-hitter frequencies, duplicate-aware boundaries, and input ownership.

Targeted timings used Node.js v24.18.0 on Windows/x64. TopN and Gorilla figures are medians of seven runs after two warmups over 20,000 rows and 50,000 samples respectively. Histogram figures compare the legacy and new bucket-assembly loops directly over the same 100,000 sorted values, using the median of 20 alternating runs.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| TopN, limit 32 / offset 16 | 18.115 | 6.073 | -66.5% |
| Gorilla range with 20,001 matches | 21.602 | 18.854 | -12.7% |
| Histogram bucket assembly | 4.418 | 4.043 | -8.5% |

The architectural distinction between decoded columns and materialized samples lets range queries avoid object churn without changing the compressed format. Sharing the full-sort comparator with the bounded heap prevents ordering semantics from diverging. Histogram construction remains dominated by sorting and exact frequency indexing; the allocation reduction is confined to bucket assembly.

The final quick run retained deterministic operation counts, compression ratio, and Raft virtual-time results. Short-run YCSB and TSDB wall timings varied in both directions; the final measurements are recorded in `benchmarks/REPORT.md`. Added `tests/evo-perf-cycle-2.test.mjs` with differential stable-sort coverage, histogram model checks, numeric and bigint range boundaries, cache reuse, excluded-sample metadata validation, and deterministic microbenchmark diagnostics.

Verification: `node --test tests/evo-perf-cycle-2.test.mjs` passed 5/5 tests and `npm test` passed 637/637 tests with zero failures and exit code 0.

## 2026-12-21 — Cycle 3: Deep review and performance pass

Reviewed the largest query/storage modules, the newer vector/RPC/CDC/geo modules, and `benchmarks/REPORT.md`. Ran the quick benchmark before and after the pass and implemented four hot-path allocation and redundant-work fixes without changing public results, ownership guarantees, or serialization formats.

- HNSW candidate distances repeatedly revalidated already-finite Float32 vectors and allocated a node-sized visited array for every layer search. Validated distance kernels now share arithmetic with the public distance functions, and generation-stamped visited buffers are pooled with independent state for reentrant filters and exception-safe release.
- Materialized views cloned source rows twice for declarative filters. The validated internal source copy is now retained directly; function filters retain a separate snapshot so callbacks cannot mutate stored state after `apply()` returns.
- R-tree traversals renormalized every stored bounding box and allocated longitude-interval arrays for each intersection. Normalized internal boxes now use scalar interval branches, including antimeridian and ±180° equivalence handling.
- RPC's streaming decoder copied uncompressed payloads after it had already completed a private frame buffer. Payloads are now views into that frame, preserving input isolation while removing one payload-sized allocation and copy.

Targeted timings are medians of seven runs on Node.js v24.18.0/Windows-x64. Each row measures 120 HNSW searches over 2,500 vectors, 5,000 grouped view updates, 1,200 uncompressed 32-KiB RPC decodes, or 300 R-tree queries over 4,000 entries.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| HNSW searches | 2.366 | 1.972 | -16.6% |
| Materialized-view updates | 16.241 | 12.790 | -21.2% |
| RPC frame decodes | 181.747 | 167.455 | -7.9% |
| R-tree queries | 2.448 | 0.702 | -71.3% |

The main architectural insight is to move validation and normalization to subsystem boundaries: internal graph edges, stored view rows, tree boxes, and completed frames already carry those guarantees, so hot loops can reuse them without weakening caller-facing checks. Reentrant HNSW filters require pooled scratch state rather than a single shared generation buffer.

The final quick run preserved deterministic operation counts, compression ratio, and Raft virtual-time results. YCSB E throughput increased from 17,700.681 to 19,851.117 ops/sec (+12.2%) and P99 decreased from 0.351 to 0.248 ms (-29.3%); other short-run wall timings varied in both directions. Full final measurements are in `benchmarks/REPORT.md`.

Added `tests/evo-perf-cycle-3.test.mjs` with five tests covering interval-model differential geometry, all HNSW metrics, scratch reuse/reentrancy/error release, CDC callback isolation, RPC input/buffer ownership, and deterministic microbenchmark diagnostics. The focused suite passed 5/5 tests and the existing vector/CDC/RPC/geo suites passed 53/53 tests.

Verification: `npm test` passed 650/650 tests with zero failures and exit code 0.

## 2026-12-21 — Cycle 4: Cross-engine differential chaos

Added `tests/evo-chaos-cycle-4.test.mjs`, a deterministic campaign using seed `202988`. Independent models drive binary LSM/B+Tree mutations, snapshots, scans, concurrent compactions, multi-segment torn-WAL recovery, TSDB duplicate writes and tombstones, SQL secondary-index updates, PromQL evaluation, five-node Raft faults, fragmented RESP pipelines, HTTP workflows, search updates, columnar predicates, CDC replay, graph traversals, exact dot-product vector searches, and dateline spatial queries. Boundary inputs include empty buffers, invalid UTF-8, maximum Unicode code points, surrogate pairs, combining sequences, extreme finite numbers, nulls, NaN, and signed zero.

Fixed an HNSW reachability bug in `src/vector/hnsw.mjs`. Adjacency pruning could remove the only route from the current entry point to unrelated live vectors, and a new highest-level entry could lack a route to the previous entry's graph. Pruning now verifies that every previously adjacent target remains reachable and restores only required old edges within the existing degree bound. New entry points retain a level-zero link to the previous entry. Reinsertions and upserts preserve their existing topology while replacing vector data and metadata, avoiding detach-related connectivity changes. The Cycle 4 exact-oracle checks reproduce the failure with zero-vector dot-product ties and verify the same results after binary serialization.

Verification: the Cycle 4 campaign passed 7/7 tests and the focused HNSW suite passed 13/13 tests with exit code 0.

## 2026-12-21 — Cycle 4: Deep review and performance pass

Reviewed the largest query/storage modules, newer search/columnar paths, and `benchmarks/REPORT.md`. Ran the quick benchmark before and after the pass and implemented three hot-path improvements without changing public results, ownership guarantees, or serialization formats.

- Gorilla column validation converted every decoded timestamp to bigint to verify header bounds, and numeric range scans repeated that conversion for every sample. Validation now compares values in their decoded representation and normalizes only the two extrema; numeric ranges convert only their two bounds. Signed-64-bit, unsafe-numeric-stream, mixed-bound, and inclusive/exclusive behavior remain checked.
- BM25 term evaluation created an intermediate score map per expansion and recomputed document counts, average lengths, and logarithms per document. Scores now accumulate directly with term-level constants. Search also retains a worst-first heap of `offset + limit` ranked documents for homogeneous numeric or string IDs instead of sorting every match; mixed ID types retain the legacy full-sort path because their numeric/lexicographic comparator is not a total order.
- Columnar `bitPack()` and `bitUnpack()` processed every individual bit with division, exponentiation, and bounds checks. They now buffer whole bytes with exact numeric arithmetic, reducing work from O(values × width) bit steps to O(values × width / 8) byte steps while retaining the same least-significant-bit-first bytes and strict input/padding validation.

Targeted timings are medians of seven runs on Node.js v24.18.0/Windows-x64. Each row measures five Gorilla decodes of 100,000 samples with 70,000 range matches, 30 BM25 top-10 queries over 12,000 matches, or 20 pack/unpack cycles over 100,000 width-17 values.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| Gorilla decode and range | 40.041 | 36.233 | -9.5% |
| BM25 top 10 | 6.018 | 3.660 | -39.2% |
| Columnar pack and unpack | 54.203 | 7.708 | -85.8% |

The main architectural insight is to preserve decoded types through internal hot loops and to make asymptotic selection optimizations conditional on ordering guarantees. The bit buffer holds at most 39 bits for public uint32 packing, staying exact within JavaScript's 53-bit integer precision. Bounded BM25 ranking reduces ranking-owned storage from O(matches) to O(offset + limit), while the score map still represents the distinct matching documents needed for boolean evaluation.

The final quick run preserved deterministic operation counts, compression ratio, and Raft virtual-time results. Short-run wall timings varied in both directions; complete final measurements are recorded in `benchmarks/REPORT.md`. Added `tests/evo-perf-cycle-4.test.mjs` with six tests covering independent byte-for-byte bit packing at every width, unsigned boundaries, malformed input, full-sort ranking differentials, score formulas, fuzzy expansion precedence, tied and mixed IDs, numeric/bigint ranges, corrupted timestamp streams, and deterministic microbenchmark diagnostics. The focused suite passed 6/6 tests.

Verification: `npm test` passed 669/669 tests with zero failures and exit code 0.

## 2026-12-21 — Cycle 5: Cross-engine differential chaos

Added `tests/evo-chaos-cycle-5.test.mjs`, a seven-test deterministic campaign using seed `203085`. Independent oracles drive binary LSM/B+Tree mutations, range and prefix scans, serializable transactions and savepoints, checkpoints, historical snapshots, concurrent flushes and compactions, and rapid unclosed WAL recovery with torn atomic suffixes. TSDB checks cover duplicate out-of-order samples, multi-series tombstones, exact PromQL windows and `@` modifiers, compaction, and repeated reopen. A chained workflow validates SQL joins, secondary indexes and aggregates, five-node Raft safety and linearizability under faults, TSDB/PromQL over HTTP, binary RESP data structures, and concurrent network writes with snapshots and compaction. Additional exhaustive-split RESP3 fuzzing and exact models cover Unicode search updates, columnar pruning and null logic, graph traversal and weighted shortest paths, Euclidean HNSW search and serialization, CDC replay/materialized views, and dateline spatial indexes. Boundary data includes empty buffers, invalid UTF-8, maximum Unicode code points, surrogate pairs, combining sequences, signed zero, NaN, subnormal values, and extreme finite integers and floats.

Verification: `node --test tests/evo-chaos-cycle-5.test.mjs` passed 7/7 tests with exit code 0, and `npm test` passed 677/677 tests with zero failures and exit code 0.

## 2026-12-21 — Cycle 5: Deep review and performance pass

Reviewed the largest query/storage modules, newer columnar paths, and `benchmarks/REPORT.md`. Ran the quick benchmark before and after the pass and implemented three focused improvements without changing public APIs or serialization formats.

- `rowsFrame()` mixed original relation indexes with partition-local positions when resolving the end of a `GROUPS` frame. Interleaved partitions could therefore include future peer groups in running frames. Frame slicing now advances by partition position while retaining original indexes solely for row lookup.
- Whole-partition window aggregates rebuilt the same frame and accumulator for every output row. Unexcluded frames from `UNBOUNDED PRECEDING` through `UNBOUNDED FOLLOWING` now fold each partition once and reuse its scalar result. Ordered, offset, and exclusion frames retain the existing per-row evaluation.
- Columnar late materialization scanned the complete sorted selection for every decoded page. Page reads now advance a shared selection cursor and visit only the current page's contiguous selection range, reducing selection work from O(pages × selected rows) to O(pages + selected rows).

Targeted timings are medians of seven runs after two warmups on Node.js v24.18.0/Windows-x64. The window profile sums one 1,200-row partition; the column profile selects 8,000 rows across 80 pages of a 16,000-row column.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| Whole-partition window sum | 339.442 | 1.379 | -99.6% |
| Sparse column page selection | 4.910 | 3.960 | -19.4% |

Window partitions require two coordinate systems: stable source-row indexes identify output rows, while contiguous partition positions define frame boundaries. Keeping those roles explicit prevents sparse-index arithmetic errors. Aggregate reuse is valid only when every output row has the identical frame and no exclusion; columnar page pruning and cursor-based selection preserve the existing page checksums, late-materialization behavior, and file bytes.

The final quick run retained deterministic operation counts, compression ratio, and Raft virtual-time results. Short-run wall timings varied in both directions; complete final measurements are in `benchmarks/REPORT.md`. Added `tests/evo-perf-cycle-5.test.mjs` with four tests covering independent `GROUPS` frame models, interleaved peers and exclusions, aggregate formulas and evaluation counts, all whole-partition frame units, sparse page boundaries, page-read counts, scan pagination, and deterministic microbenchmark diagnostics. The focused suite passed 4/4 tests and the existing query-executor/columnar suites passed 43/43 tests.


## 2026-12-21 — Cycle 6: Cross-engine differential chaos

Added `tests/evo-chaos-cycle-6.test.mjs`, a six-test deterministic campaign using seed `203182`. It exercises concurrent B+Tree reads through a one-page LRU-K cache alongside LSM snapshots, WAL rotation, flushes and compaction; injects a crash after durable TSDB compaction replacement but before parent removal; verifies PromQL and full backup recovery; interrupts both full and incremental backups after capture and checks staging cleanup and independent restore points; rotates live HTTP, RESP and RPC servers while AegisEngine writes, CDC mirroring, SQL maintenance and checkpoints continue; drives successive Raft leader crashes, partitions, restarts and snapshots; and compares reopened BM25/HNSW/RTree/GraphStore hybrid queries with brute-force distance, reachability, candidate-intersection and weighted reciprocal-rank-fusion models. Columnar files and B+Tree state are verified through the same Aegis checkpoint.

Fixed a concurrent page-cache race in `src/btree/buffer-pool.mjs`. Independent cache misses could concurrently select and evict the same frame and then insert multiple frames, exceeding the configured capacity (a one-page pool reached ten resident pages in the Cycle 6 reproduction). Page fetches, allocation, flushing and deletion now share serialized cache transitions. Queued concurrent transitions yield to callers between operations so pins are released before eviction, while a sequential fetch with every page pinned retains the existing immediate `BufferPoolFullError` behavior.

Fixed interrupted-compaction recovery in `src/tsdb/tsdb.mjs`. Reopen previously loaded every durable block, including parents superseded by a complete replacement whose cleanup was interrupted. This retained obsolete files and inflated block statistics indefinitely. Reopen now identifies parents referenced by valid loaded replacements, excludes them from the active set, and removes their directories before recovering the head WAL.

Verification: `node --test tests/evo-chaos-cycle-6.test.mjs` passed 6/6 tests, `node --test tests/btree.test.mjs tests/evo-chaos-cycle-6.test.mjs` passed 14/14 tests, and `npm test` passed 752/752 tests with zero failures and exit code 0.


## 2026-12-21 — Cycle 6: Deep review and performance pass

Reviewed the largest query/storage modules, newer governance/backup paths, and `benchmarks/REPORT.md`. Ran the quick benchmark before and after the pass and implemented three focused improvements without changing public APIs, decision fields, redaction results, backup formats, or serialized payloads.

- `SlidingWindowRateLimiter` recomputed every active event's cost for each admission. Each key now maintains its active weighted total while advancing the expiration cursor and compacting its event log. Admission and rejection remain O(1) apart from the events that actually expire; retry calculations still inspect only the prefix needed to admit the requested cost.
- `SlowQueryLog.record()` sanitized identical query text twice and constructed a new sensitive-tag regular expression for every tag. The canonical query and compiled matcher are now reused, preserving `query`/`queryText`, redaction, truncation, frozen entries, and tag values.
- Full backups hashed identical plaintext two or three times, and unencrypted incremental replacements similarly repeated whole-payload and stored-payload checksums. Checksums are now shared when the byte buffers are identical. Encrypted payloads and incremental append suffixes retain their independent plaintext, whole-file, and stored-byte verification.

Targeted timings are medians of seven runs on Node.js v24.18.0/Windows-x64. Each row measures 500 denied admissions over 4,000 active events, 1,000 slow-query records, or one unencrypted full backup containing an 8 MiB file.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| Sliding-window denied admissions | 1.556 | 0.045 | -97.1% |
| Slow-query records | 8.822 | 5.925 | -32.8% |
| Unencrypted 8 MiB full backup | 61.099 | 28.783 | -52.9% |

The architectural insight is to update aggregate metadata at the same ownership boundary as the underlying event log, and to treat checksum identity as a property of the exact byte buffer rather than its manifest role. Expiration subtracts costs as its cursor advances, so event compaction cannot lose accounting state. Backup manifests continue to describe payload, resulting-file, and stored-byte checksums independently even when their values can safely share one computation.

The final quick run retained deterministic operation counts, compression ratio, and Raft virtual-time results. YCSB E throughput increased from 16,680.567 to 17,837.076 ops/sec (+6.9%) and P99 changed from 0.369 to 0.365 ms; other short-run wall timings varied in both directions. Complete final measurements are in `benchmarks/REPORT.md`.

Added `tests/evo-perf-cycle-6.test.mjs` with four tests covering 1,500 independent weighted-window model transitions, multi-key capacity pruning, cached-total invariants, sanitization/truncation/redaction and ownership, independent full/append/replace checksums, chain verification and exact restore, plus deterministic microbenchmark diagnostics. The focused suite passed 4/4 tests and the existing governance/backup suites passed 25/25 tests.


## 2026-12-22 — Cycle 6: Security & reliability audit

Reviewed every module in `src/tsdb/` and `src/columnar/`, including compressed-input allocation bounds, prototype-sensitive keys, malformed metadata, large-input behavior, retention failures, compaction recovery, and non-advancing window arithmetic. Added nine focused regressions in `tests/evo-audit-cycle-6.test.mjs`.

- Columnar decoders now enforce a 16,777,216-value ceiling across public and binary decoding paths, reject inconsistent dictionary/RLE counts, and verify fixed-width plain payload lengths before allocating output arrays. Numeric `TimestampCodec` streams now reject decoded values outside the safe-integer range while preserving signed 64-bit BigInt streams. Existing minimum-bit checks for timestamp, float, and Simple8b streams remain enforced before allocation.
- Posting lists use bitmap containers only when their word count is bounded relative to their population, preventing a single sparse ID near `2^32 - 1` from forcing a 512 MiB allocation. Mixed array/bitmap set operations now read the correct backing representation, trim trailing words, and retain bounded bitmap growth for dense-enough unions.
- Prototype-named column schemas no longer inherit `constructor`, `toString`, or `__proto__` from encoding/Bloom option maps. Scan and row-group results preserve those names as own properties. Column writer row-group and page sizes are restricted to their unsigned 32-bit serialized fields.
- Persistent-block metadata rejects duplicate/self/invalid parent IDs, and block reopen rejects directory/ID mismatches and parent cycles. Interrupted compaction recovery removes loaded parents superseded by valid replacements. Large-block time bounds and large-compaction level/parent metadata are computed with loops rather than argument spreading; the regressions exercise 130,000 series and 130,000 parents.
- Retention now waits for every removal, keeps blocks whose deletion failed in the active set, and reports the first failure after successful cleanup. Sliding windows reject positive steps that cannot advance at large finite timestamps instead of looping forever.

Verification: `node --test tests/evo-audit-cycle-6.test.mjs` passed 9/9 tests; the focused audit/performance/index run passed 25/25 tests; `npm test` passed 765/765 tests with zero failures, cancellation, skips, or open-handle hangs and exit code 0.

## 2026-12-22 — Cycle 6: Documentation sync and integration polish

Expanded `tests/docs.test.mjs` to audit every source module and all three game-backend example modules. The API reference now covers the unified engine, B+Tree/page cache, BM25/analyzer, graph/pattern queries, HNSW/distance functions, geohash/RTree, columnar files/codecs, CDC/materialized views, RBAC/audit/envelope encryption, binary RPC, and verified backup operations. Architecture, operations, whitepaper, README, and example guidance now describe coordinated checkpoints, full/incremental encrypted backups, structured protocol errors, ordered shutdown, and non-destructive benchmark runs with `--output-dir`. The checked-in benchmark table remains synchronized with `benchmarks/REPORT.md`.

Added five end-to-end regressions in `tests/evo-integration-cycle-6.test.mjs`: failed engine startup releases acquired stores and directory locks; shutdown preserves the first server-close error while draining checkpoints and closing every component; RPC and HTTP propagate structured failures without poisoning later requests; an incremental restore replay failure cleans staging before an independent full restore; and game-service close drains queued graph/telemetry work before persistent reopen. Tests also assert that no `.tmp` or `.backup-tmp` artifacts remain.

Verification: `node --test tests/docs.test.mjs tests/evo-integration-cycle-6.test.mjs` passed 18/18 tests and `npm test` passed 770/770 tests with zero failures, cancellation, or skips and exit code 0. The full run used the benchmark suite's temporary `--output-dir` coverage and did not modify `benchmarks/REPORT.md` or `benchmarks/results/latest.json`.


## 2026-12-22 — Cycle 7: Cross-engine differential chaos

Added `tests/evo-chaos-cycle-7.test.mjs`, a five-test deterministic campaign using seed `203279`. It injects a post-commit WAL rotation fault during an atomic RPC batch and verifies RESP, HTTP, CDC, B+Tree cache eviction, flush, and reopen behavior; interrupts an AegisEngine checkpoint after auxiliary persistence and retries it with live column readers, SQL, PromQL, hybrid queries, and every persistent index; combines multi-block interrupted TSDB compaction with mid-archive encryption failure, encrypted full/incremental restores, and torn CDC suffix recovery; rejects minority-only Raft proposals before materializing committed state into SQL and LSM; and disconnects clients during RPC work, fragmented RESP commands, and HTTP ingestion while concurrent scans and compactions continue.

Fixed commit-result handling in `src/storage/lsm-store.mjs`. WAL append and MVCC publication already make a batch durable and visible before automatic rotation begins. A rotation failure now records the maintenance error without incorrectly rejecting that committed batch, so CDC and protocol clients observe the same successful result and clients do not retry an operation whose success was falsely reported as a failure.

Fixed checkpoint atomicity in `src/engine/aegis-engine.mjs`. Coordinated checkpoints now build in a sibling staging directory, clean it after any component failure, revalidate an empty destination, and publish by rename. A failed checkpoint no longer leaves a partial destination that cannot be retried or mistaken for a complete engine snapshot.

Verification: `node --test tests/evo-chaos-cycle-7.test.mjs` passed 5/5 tests with exit code 0. Focused LSM and unified-engine/integration suites also passed after the fixes. `npm test` passed 775/775 tests with zero failures, cancellation, or skips and exit code 0.

## 2026-12-22 — Cycle 7: Deep review and performance pass

Reviewed the largest storage, MVCC, protocol, and query modules, newer modules, prior evolution entries, and `benchmarks/REPORT.md`. Ran the quick benchmark before and after the pass and implemented three focused improvements without changing stored bytes, snapshot results, command results, or existing public behavior.

- MVCC version chains previously used `unshift()` for every commit, moving all existing versions of a hot key. Versions now append in ascending sequence order, latest-version and phantom checks read the tail, and snapshot reads scan backward for the newest visible version. Publication changes from O(existing versions) to amortized O(1) per key update.
- SSTable block decoding allocated a `Buffer.concat()` input array and key/value views for every entry. Keys and values now decode directly into their independently owned output buffers, avoiding those temporary objects while preserving prefix compression, restart points, checksums, and result ownership.
- RESP `KEYS` and `SCAN ... MATCH` reparsed the same glob pattern for every candidate key. The new `compileGlob()` helper tokenizes an immutable pattern once and returns a reusable matcher; both commands share it across their candidates. Existing `globMatch()` retains its one-shot behavior and semantics.

Targeted timings used Node.js v24.18.0 on Windows/x64. MVCC and SSTable figures are medians of five runs; glob figures are medians of seven runs. Each row measures 8,000 updates to one key, 60 uncompressed decodes of a 4,000-entry block, or 3,000 matches with one compiled pattern versus per-key compilation.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| MVCC same-key updates | 13.364 | 7.352 | -45.0% |
| SSTable block decodes | 70.683 | 62.776 | -11.2% |
| RESP multi-key glob matching | 1.632 | 0.804 | -50.7% |

The main architectural insight is to align physical ordering and object lifetimes with actual access patterns. Append-only version order makes both publication and latest-version validation constant-time, direct decode buffers make output ownership explicit, and command-boundary glob compilation turns repeated parser work into reusable immutable state.

The final quick run preserved deterministic operation counts, compression ratio, and Raft virtual-time results. YCSB E throughput increased from 18,749.414 to 19,904.855 ops/sec (+6.2%) and P99 fell from 0.356 to 0.220 ms (-38.2%); other short-run wall timings varied in both directions. Complete final measurements are in `benchmarks/REPORT.md`.

Added `tests/evo-perf-cycle-7.test.mjs` with four tests covering an independent 240-commit snapshot/tombstone model, reverse scans and latest phantom conflicts, six restart/compression combinations with binary prefix and ownership checks, 7,500 randomized Unicode glob comparisons plus explicit escape/class boundaries, and deterministic microbenchmark diagnostics. The focused suite passed 4/4 tests, and the existing MVCC/SSTable/RESP/optimizer suites passed 69/69 tests.

Verification: `node --test tests/docs.test.mjs` passed 13/13 tests after synchronizing the new export and checked-in metrics, and `npm test` passed 779/779 tests with zero failures, cancellation, or skips and exit code 0.


## 2026-12-22 — Cycle 7: Security & reliability audit

Reviewed every module in `src/query/`, `src/search/`, and `src/graph/`, including parser recursion, hostile values, numeric precision, deep graph cycles, large aggregates, concurrent execution, persistence durability, and non-advancing time loops. Added 20 focused regressions in `tests/evo-audit-cycle-7.test.mjs`.

- SQL, PromQL, BM25, and graph-pattern parsers now enforce bounded expression/path nesting, reject cyclic ASTs before formatting or execution, and prevent unary chains and long paths from overflowing the call stack. Pattern property maps and result aliases define prototype-named keys as own properties. BM25 highlighting validates its default operator consistently with search.
- SQL integer literals outside the safe-double range retain bigint values through arithmetic, aggregation, math functions, constant folding, and schema defaults. Mixed bigint/fractional operations and unsafe integer casts fail with structured errors. Bigint rounding preserves exact results at positive and negative decimal places. Unnumbered parameters use per-execution async context, eliminating cross-query cursor/parameter races, and batch sizes require positive safe integers.
- Row storage and result-key canonicalization reject cycles, excessive nesting, bigint/non-finite JSON values, sparse arrays, non-plain objects, and invalid dates without raw serialization or stack-overflow failures. Graph properties have matching depth/cycle validation, and graph snapshots sync both file contents and the destination directory during atomic saves.
- Tarjan SCC and topological sort use iterative frames, so deep chains and cycles no longer overflow the call stack. Hybrid geo-result unwrapping is iterative, rejects wrapper cycles, and preserves outer-distance precedence.
- PromQL min/max aggregation uses loops instead of argument spreading, endpoint quantiles avoid out-of-range interpolation, and range/subquery loops reject steps that cannot advance or start outside the safe timestamp range. Greedy join ordering uses set membership rather than 32-bit masks, preserving every relation and predicate beyond 32 inputs.

Verification: `node --test tests/evo-audit-cycle-7.test.mjs` passed 20/20 tests; the focused query/search/graph run passed 155/155 tests; `node --test tests/docs.test.mjs tests/evo-audit-cycle-7.test.mjs` passed 33/33 tests; `npm test` passed 799/799 tests with zero failures, cancellation, skips, or open-handle hangs and exit code 0.


## 2026-12-22 — Cycle 7: Documentation sync and integration polish

Reaudited every source and game-backend module against the API reference, README, architecture, operations handbook, whitepaper, and checked-in benchmark report. Updated the focused verification commands and documented exact bigint execution, bounded/cyclic input handling, non-advancing PromQL guards, atomic graph persistence, coordinated-checkpoint staging cleanup, and game-server startup failure cleanup. The YCSB, TSDB, and Raft measurements already matched `benchmarks/REPORT.md` and were retained.

Added five end-to-end regressions in `tests/evo-integration-cycle-7.test.mjs`: partial HTTP/RESP/RPC startup rolls back every opened listener without closing the engine; structured SQL/PromQL failures propagate over HTTP without poisoning later queries; close drains a failed coordinated checkpoint, removes staging, and permits reopen; component-close failures preserve the first error while closing every reader and store; and game-server listen failures release persistent state for an immediate successful retry. Each scenario checks for leftover `.tmp`, `.checkpoint-tmp`, and `.backup-tmp` artifacts.

Verification: `node --test tests/docs.test.mjs tests/evo-integration-cycle-7.test.mjs` passed 18/18 tests and `npm test` passed 804/804 tests with zero failures, cancellation, or skips and exit code 0. The benchmark tests used their temporary `--output-dir` coverage; `benchmarks/REPORT.md` and `benchmarks/results/latest.json` were unchanged.

## 2026-12-22 — Cycle 8: Cross-engine differential chaos

Added `tests/evo-chaos-cycle-8.test.mjs`, a five-test deterministic campaign using seed `203376`. It verifies atomic RPC/RESP/HTTP writes and CDC batch boundaries through one-page B+Tree eviction, LSM rotation, snapshots, compaction, and reopen; injects a CDC consumer crash between replica storage and secondary-index application, then resumes at the exact LSN and compares mixed-ID BM25/HNSW/GraphStore/RTree hybrid queries with independent ranking and Euclidean-distance models; corrupts an incremental archive while live readers and snapshots remain consistent and verifies independent full/incremental restores with SQL and PromQL; isolates a lagging Raft follower until the leader snapshots, then checks catch-up, safety, linearizability, and SQL/LSM materialization; and injects column-writer failure during replacement while live readers continue scanning and checkpoint/reopen preserves the successful retry. Columnar round-trips and predicate checks use the replayed mixed-engine model.

Fixed reader ownership tracking in `src/engine/aegis-engine.mjs`. `ColumnFileManager` previously retained every explicitly closed reader until engine shutdown, leaking reader wrappers and reporting stale live-reader counts. Managed reader close now removes the reader from the registry in a `finally` path while preserving the underlying close result and idempotent engine cleanup.

Verification: `node --test tests/evo-chaos-cycle-8.test.mjs` passed 5/5 tests, focused unified-engine/integration suites passed 16/16 tests, and `npm test` passed 809/809 tests with zero failures, cancellation, or skips and exit code 0.


## 2026-12-22 — Cycle 8: Deep review and performance pass

Reviewed the largest storage, TSDB index, query, and governance modules, prior evolution entries, and `benchmarks/REPORT.md`. Ran the quick benchmark before and after the pass and implemented three focused allocation and algorithmic improvements without changing public results, label canonicalization, serialized posting bytes, or buffer ownership guarantees.

- `PostingList.unionAll()` flattened every input into one array and sorted all IDs, including duplicates. Inputs of three or more lists now use a bounded min-heap to merge their sorted ID streams directly, with one heap entry per nonempty input and no public ID snapshots. Empty, singleton, and two-list inputs retain specialized paths, and result container selection is unchanged.
- `InvertedIndex.getOrCreateSeries()` normalized and rebuilt plain-object labels before discovering that the series already existed. Existing plain-object lookups now compute only their canonical key; normalized label objects are created solely for new series. Maps and iterable label forms retain their single-normalization behavior.
- `LSMStore.getEntry()` copied keys and values that were already privately owned by its MemTable or SSTable result, and `get()` copied the value once more. These owned buffers now cross the internal return boundary directly, reducing each point read from three value copies to one while every caller still receives independent data.

Targeted timings are medians of seven runs on Node.js v24.18.0/Windows-x64. Each row measures ten unions of 80 lists with 1,500 IDs each, 100,000 existing-series lookups, or 2,000 in-memory reads of a 64 KiB value.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| Multi-posting union | 78.501 | 56.393 | -28.2% |
| Existing-series lookup | 115.409 | 56.772 | -50.8% |
| 64 KiB LSM point reads | 127.732 | 44.660 | -65.0% |

The architectural insight is to preserve sorted structure and ownership at internal boundaries. A k-way heap replaces whole-input sorting with O(total IDs × log input count) selection and O(input count + result size) storage, canonical identity is sufficient for an existing label lookup, and a fresh buffer needs only one clearly defined owner rather than defensive copies at every layer.

The final quick run preserved deterministic operation counts, compression ratio, and Raft virtual-time results. YCSB C throughput increased from 109,337.415 to 115,154.307 ops/sec (+5.3%), YCSB E throughput increased from 18,320.723 to 19,527.055 ops/sec (+6.6%), and TSDB ingest increased from 58,885.771 to 63,012.799 samples/sec (+7.0%); other short-run wall timings varied in both directions. Complete final measurements are in `benchmarks/REPORT.md`.

Added `tests/evo-perf-cycle-8.test.mjs` with four tests covering randomized mixed-container union differentials, sparse uint32 boundaries, duplicate elimination, streaming without ID snapshots, label-form/prototype/mutation semantics, canonical-key enumeration counts, memory/disk/snapshot/tombstone buffer ownership, and deterministic microbenchmark diagnostics. The focused suite passed 4/4 tests, existing LSM/index suites passed 19/19 tests, and documentation checks passed 13/13 tests.

Verification: `npm test` passed 813/813 tests with zero failures, cancellation, or skips and exit code 0.


## 2026-12-22 — Cycle 8: Security & reliability audit

Reviewed every module in `src/server/`, `src/rpc/`, and `src/security/`, plus `src/cli/aegis-cli.mjs`, against the prior audit and evolution entries. The review covered authentication lifetime and timing, authorization matching, malformed and fragmented frames, slow clients, listener/timer cleanup, concurrent identity changes, audit serialization, and large CLI results. Added 12 focused regressions in `tests/evo-audit-cycle-8.test.mjs`.

- RESP and RPC previously retained only verified session claims, so token revocation, expiration, password changes, user deletion, and user disabling did not affect already-authenticated connections. Both servers now retain the credential and revalidate it before each command/request, clear stale authentication state, and require a fresh login. RESP also bounds MULTI queues and reports missing key arguments through normal arity errors.
- RESP and RPC accepted idle or continuously drip-fed partial frames indefinitely. Both now have configurable idle and frame-assembly deadlines, stop processing after protocol failure, and clear per-client timers on completion, disconnect, protocol failure, and server close. HTTP exposes validated Node header/request/keep-alive/socket timeout settings. Static bearer tokens are compared through fixed-length SHA-256 digests with `timingSafeEqual`, removing the length-dependent comparison branch.
- RBAC key globs used backtracking regular expressions for attacker-influenced patterns and keys. Matching now uses a linear wildcard algorithm with the existing `*`, `?`, escape, newline, and UTF-16 semantics. Concurrent `createUser()` calls recheck duplicate users and role existence after asynchronous password hashing, preventing identity overwrite and deleted-role retention. Token issuance rejects unsafe clock and expiration arithmetic.
- Audit canonicalization now rejects sparse arrays and nesting beyond 128 levels and cleans recursion tracking on every failure. Slow-query tag construction defines prototype-named keys as own data properties without changing the plain-object result shape. CLI table widths use a loop rather than argument spreading, allowing results with more than 130,000 rows without a call-stack failure.
- `docs/API_REFERENCE.md` documents the new server timeout and queue options and live-session revalidation behavior.

Verification: `node --test tests/evo-audit-cycle-8.test.mjs` passed 12/12 tests; the cycle suite plus existing security/RPC/RESP/HTTP/governance/CLI suites passed 112/112 tests; `node --test tests/docs.test.mjs tests/evo-audit-cycle-8.test.mjs` passed 25/25 tests. Final `npm test` passed 825/825 tests with zero failures, cancellation, skips, or open-handle hangs and exit code 0.

## 2026-12-22 — Cycle 8: Documentation sync and integration polish

Reaudited every source and game-backend module against the API reference, README, architecture, operations handbook, whitepaper, and checked-in benchmark report. The exported APIs, module coverage, operational guidance, and YCSB/TSDB/Raft measurements were already synchronized and were retained. Updated the README and operations verification commands to use the Cycle 8 integration suite.

Added five end-to-end regressions in `tests/evo-integration-cycle-8.test.mjs`: revoked RBAC sessions fail across local, HTTP, RESP, and RPC facades before fresh authentication recovers existing connections; engine close drains an in-flight RPC commit before closing storage and permits persistent reopen; a column-writer failure during close propagates while closing readers and stores without temporary files; failed one-shot CLI commands release both stores for immediate retries and direct reopen; and governed HTTP rejection leaves CDC/checkpoint state intact while isolated tenants continue querying. Each filesystem scenario checks for leftover `.tmp`, `.checkpoint-tmp`, and `.backup-tmp` artifacts.

Verification: `node --test tests/docs.test.mjs tests/evo-integration-cycle-8.test.mjs` passed 18/18 tests and `npm test` passed 830/830 tests with zero failures, cancellation, or skips and exit code 0. Benchmark tests used temporary `--output-dir` destinations; `benchmarks/REPORT.md` and `benchmarks/results/latest.json` were unchanged.


## 2026-12-22 — Cycle 9: Cross-engine differential chaos

Added `tests/evo-chaos-cycle-9.test.mjs`, a five-test deterministic campaign using seed `203473`. It forwards string and numeric transaction identities through unified-engine batches and verifies them alongside RPC, RESP, HTTP, CDC, one-page B+Tree eviction, LSM snapshots, SQL, PromQL, compaction, and reopen; injects CDC consumer offset commit/reset failures and checks exact idempotent LSM/B+Tree replay; holds a completed full-backup checkpoint open while LSM/TSDB/B+Tree writes queue, then verifies independent full and incremental restore points under compaction and concurrent readers; drives directed Raft link failures, leader restart, snapshots, and mixed read/write/CAS/delete operations before SQL/LSM materialization; and rebuilds partially applied BM25/HNSW/GraphStore/RTree indexes from canonical LSM records before differential hybrid ranking, columnar scans, coordinated checkpoint, and reopen.

Fixed transaction-option forwarding in `src/engine/aegis-engine.mjs`. `AegisEngine.writeBatch()` authorized with its options but discarded them before calling the store, so mirrored CDC events lost the requested `transactionId`. The options now reach the underlying atomic batch and CDC mirror.

Fixed consumer-offset failure atomicity in `src/cdc/cdc-log.mjs`. Offset commits and resets previously updated the in-memory map before writing the offsets file. A failed write therefore made `consume()` skip an event on retry or made a failed reset silently rewind the live consumer despite the durable offset remaining unchanged. Both operations now restore the previous in-memory entry when persistence fails, preserving agreement with the durable offset and allowing a correct retry.

Verification: `node --test tests/evo-chaos-cycle-9.test.mjs` passed 5/5 tests with exit code 0. The focused CDC/unified-engine run passed 19/19 tests, the B+Tree suite passed 8/8 tests, and `npm test` passed 835/835 tests with zero failures, cancellation, or skips and exit code 0.


## 2026-12-22 — Cycle 9: Deep review and performance pass

Reviewed the largest query, compression, columnar, storage, and Raft modules, prior evolution entries, and `benchmarks/REPORT.md`. Ran the quick benchmark before and after the pass and implemented three focused allocation reductions without changing public results or serialized bytes.

- Simple8b zero/one run detection allocated a 240- or 120-element slice and invoked a callback for every candidate run. Direct indexed scans now inspect the normalized bigint input in place, retaining selector preference, exact stream bytes, numeric/bigint output types, and partial-run behavior.
- SQL `INTERSECT` and `EXCEPT` built a mapped right-key array, a filtered left-row array, and then canonicalized multi-column rows again during deduplication. Right keys are now accumulated directly, and left membership plus distinct emission share one canonical row key and one output pass. Single-column primitive/object identity, stable first-row order, and `UNION` behavior remain unchanged.
- Columnar Bloom construction created two filtered value arrays, a mapped encoded-key array, and another materialized key array inside `BloomFilter.build()`. The writer now counts eligible values, sizes the filter directly, and inserts encoded keys in a second pass. Null/NaN exclusion, signed-zero normalization, filter sizing, and serialized filter bytes are preserved.

Targeted timings are medians of seven runs on Node.js v24.18.0/Windows-x64. Each row measures ten Simple8b encodes of 42,000 values, ten two-column `INTERSECT` operations over 4,000 left and 3,000 right rows, or five Bloom builds over 20,000 values.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| Simple8b run detection and encoding | 18.068 | 16.754 | -7.3% |
| SQL INTERSECT membership and deduplication | 80.111 | 76.028 | -5.1% |
| Columnar Bloom construction | 111.889 | 98.739 | -11.8% |

The architectural insight is to reuse canonical identity and ownership boundaries through an entire operation. A set row's canonical key is valid for both membership and deduplication, normalized compression input already supports direct run inspection, and Bloom capacity depends only on eligible-value count rather than an encoded-key snapshot.

The final quick run preserved deterministic operation counts, compression ratio, and Raft virtual-time results. TSDB ingest increased from 49,294.599 to 50,100.462 samples/sec (+1.6%), while YCSB E decreased from 18,537.056 to 15,015.466 ops/sec in this short run; other wall timings also varied in both directions. Complete final measurements are in `benchmarks/REPORT.md`.

Added `tests/evo-perf-cycle-9.test.mjs` with four tests covering independent byte-for-byte Simple8b encoding across randomized widths and run boundaries, differential set operations over zero to three columns and nested/special values, exact Bloom serialization for every column type, all-null filters, signed zero/NaN queries, and deterministic microbenchmark diagnostics. The Cycle 9 suite plus existing compression/query/columnar suites passed 64/64 tests.


## 2026-12-22 — Cycle 9: Security & reliability audit

Reviewed every module in `src/storage/` and `src/btree/`, including WAL recovery boundaries, atomic batch sequence semantics, SSTable prefix expansion, page/free-list corruption, split-time concurrency, allocator failure cleanup, deep lock graphs, and close failure handling. Added 14 focused regressions in `tests/evo-audit-cycle-9.test.mjs`.

- LSM reopen now derives a flushed-sequence watermark from SSTable metadata and skips WAL operations already represented on disk. Queued WAL segments and atomic batch sequence semantics remain intact, while a stale segment left by a crash can no longer resurrect an older value over a newer flushed version.
- WAL rotation/close, PageFile close, and SSTableReader close retain their handles after close failures so callers can retry. VersionSet waits for every reader close, reports close failures, and still closes the manifest.
- PageFile rejects root/free-head references and free-list links into metadata pages or outside the allocated range. BufferPool returns a newly allocated page to the free list when its initializer or installation fails. MemTableManager constructs and validates a replacement before freezing its active table and rejects identifier exhaustion without changing state.
- B+Tree point reads and scans now share the mutation queue, preventing reads from observing a half-published split. Scans retain streaming behavior and release their read lock on completion or early return. Manifest reads/recovery hold the manifest queue through truncation so a concurrent acknowledged append cannot be removed.
- SSTable block decoding limits total prefix-expanded key/value bytes to 64 MiB in addition to the existing compressed-input inflation ceiling. Builder metadata returns independently owned key buffers.
- WaitForGraph uses iterative cycle detection for deep lock chains. TransactionManager close drains already queued commits before aborting remaining active transactions and rejects new work once closing starts.

Verification: `node --test tests/evo-audit-cycle-9.test.mjs` passed 14/14 tests; the focused audit run passed 38/38 tests; `npm test` passed 853/853 tests with zero failures, cancellation, skips, or open-handle hangs and exit code 0.

## 2026-12-22 — Cycle 9: Documentation sync and integration polish

Reaudited every source and game-backend module against the API reference, README, architecture, operations handbook, whitepaper, and checked-in benchmark report. Updated the focused verification commands and documented flushed-sequence WAL recovery, retryable WAL/SSTable/PageFile close behavior, atomic CDC consumer cursors, and transaction-aware shutdown. The exported API coverage and YCSB/TSDB/Raft measurements were already synchronized and were retained.

Added five end-to-end regressions in `tests/evo-integration-cycle-9.test.mjs`: multiple transaction commits queued before LSM close drain before WAL shutdown and persist through reopen; stale WAL segments cannot overwrite newer flushed values or duplicate CDC state through checkpoint/reopen; failed consumer offset commits and resets preserve durable cursors through HTTP writes and coordinated checkpoints; a B+Tree page-close failure propagates after other components close and retains a retryable handle; and failed game telemetry ingestion does not publish presence/churn state while later retries persist normally. Each filesystem scenario checks for leftover `.tmp`, `.checkpoint-tmp`, and `.backup-tmp` artifacts.

Fixed queued transaction draining in `src/storage/lsm-store.mjs` and `src/storage/mvcc.mjs`. LSM close previously waited only for the current store-write tail before closing its WAL, allowing a later commit already queued in `TransactionManager` to reject with `StoreClosedError`. Close now starts the transaction-manager drain before awaiting the store-write tail, and transaction-originated batches alone may finish while new public work is rejected. The internal path still passes through `store.writeBatch()`, preserving unified-engine CDC mirroring.

Verification: `node --test tests/evo-integration-cycle-9.test.mjs` passed 5/5 tests; `node --test tests/docs.test.mjs` passed 13/13 tests; `npm test` passed 858/858 tests with zero failures, cancellation, skips, or open-handle hangs and exit code 0, leaving `git status` free of temporary artifacts and with `benchmarks/REPORT.md` and `benchmarks/results/` untouched (benchmark verification runs used `--output-dir`).


## 2026-12-22 — Cycle 10: Cross-engine differential chaos

Added `tests/evo-chaos-cycle-10.test.mjs`, a five-test deterministic campaign using seed `203570`. It composes RPC, RESP, HTTP, SQL, PromQL, CDC, B+Tree eviction, LSM snapshots/compaction, and TSDB recovery with a gated direct write during engine shutdown; injects CDC trim and key-compaction rewrite failures before exact LSM/B+Tree replay; interrupts an LSM checkpoint after manifest publication and races an external incremental-backup destination before full/incremental restore; replaces a live column file while old readers scan, injects a later publication failure, and compares BM25/HNSW/GraphStore/RTree hybrid results after checkpoint/reopen; and retries an ambiguous Raft CAS with the same operation ID after a leader crash before SQL/LSM/CDC materialization.

Fixed CDC retention failure atomicity in `src/cdc/cdc-log.mjs`. `trim()` and `compact()` previously changed event maps and metrics before rewriting the durable log, so a failed rewrite split memory from disk. They now persist the candidate retained event set first and publish in-memory changes only after success. The redundant state-file rewrite was removed because retention does not change the last LSN.

Fixed interrupted direct-checkpoint cleanup in `src/storage/lsm-store.mjs`. Successfully copied SSTables, manifests, CURRENT, and checkpoint metadata are now tracked individually and removed alongside temporary files when later publication fails, leaving an empty destination that can be retried without changing returned checkpoint metadata.

Fixed queued-write CDC loss during unified shutdown in `src/engine/aegis-engine.mjs` and `src/storage/lsm-store.mjs`. The engine now drains direct writes and queued transactions before closing CDC, while preserving the established component-close order and first-error behavior. LSM close reuses the same drain helper.

Fixed live column replacement with open readers on Windows in `src/columnar/column-file.mjs`. When the operating system rejects replacement because an existing reader holds the destination, affected readers finish in-flight page reads, snapshot their original file bytes, and close their OS handles before publication is retried. Old readers continue on the original generation, new opens see the replacement, normal on-demand reads and corruption detection are unchanged, and closed readers leave the process registry.

Verification: `node --test tests/evo-chaos-cycle-10.test.mjs` passed 5/5 tests; the focused lifecycle/integration run passed 15/15 tests; `npm test` passed 863/863 tests with zero failures, cancellation, or skips and exit code 0.


## 2026-12-22 — Cycle 10: Deep review and performance pass

Reviewed the largest query/storage modules, newer Raft and analytics paths, prior evolution entries, and `benchmarks/REPORT.md`. Ran the quick benchmark before and after the pass and implemented three focused algorithmic and allocation improvements without changing public results or serialized state.

- `ConsistentHashRing` construction rebuilt and sorted the entire virtual-node ring after every initial node. Construction now validates and deduplicates the initial node set before one rebuild, reducing setup from quadratic ring rebuilds to one hash/sort pass. Preference lists also hash the lookup key and binary-search its starting point once per call instead of once per virtual-node visit.
- `detectStaleReads()` previously scanned the complete history for every read, repeatedly canonicalized keys, cloned write values, and used argument spreading to find the latest completion. Changed writes are now indexed once per canonical key and sorted by completion time; each read uses a binary search while preserving simultaneous-write order, deep-value deduplication, witness contents, and input ownership.
- `StreamingQuantileEstimator` compression sorted existing ordered centroids together with every new buffer. It now sorts only the new values and performs a stable two-way merge, retaining old-before-new ordering for equal means and exactly the same centroid arithmetic, quantiles, and memory bound.

Targeted timings are medians of seven runs on Node.js v24.18.0/Windows-x64. Ring construction uses 160 nodes with 24 replicas; preference timing covers 100 lookups over 3,840 points; stale-read detection covers an 800-operation history; quantile timing covers 40,000 observations with compression 100.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| Consistent-hash construction | 150.724 | 1.887 | -98.7% |
| Preference-list lookups | 0.409 | 0.084 | -79.5% |
| Stale-read detection | 17.828 | 3.017 | -83.1% |
| Streaming quantile ingestion/compression | 9.714 | 7.933 | -18.3% |

The architectural insight is to compute immutable lookup facts once and preserve existing ordering guarantees instead of recreating them. Bulk ring setup shares one immutable sorted point array, per-key completion indexes turn stale-read queries into bounded lookups, and sorted centroid state makes full re-sorting redundant. Stable merge tie-breaking is essential because centroid order determines subsequent floating-point merges.

The final quick run preserved deterministic operation counts, compression ratio, and Raft virtual-time results. YCSB E throughput increased from 16,549.441 to 17,176.818 ops/sec (+3.8%) and P99 fell from 0.299 to 0.226 ms; TSDB ingest increased from 54,699.296 to 56,592.929 samples/sec (+3.5%). Other short-run wall timings varied in both directions. Complete final measurements are in `benchmarks/REPORT.md`.

Added `tests/evo-perf-cycle-10.test.mjs` with four tests covering bulk/incremental ring equivalence across hashes and replica counts, collision wraparound and hash-call counts, 100 randomized stale-read differential histories with simultaneous writes and structured keys, exact legacy centroid/quantile comparisons across compression boundaries and duplicate values, and deterministic microbenchmark diagnostics. The Cycle 10 suite plus existing Multi-Raft/Raft-chaos/analytics suites passed 49/49 tests.

Verification: `node --test tests/evo-perf-cycle-10.test.mjs tests/raft-chaos.test.mjs tests/docs.test.mjs` passed 30/30 tests, and the final `npm test` passed 867/867 tests with zero failures, cancellation, or skips and exit code 0.


## 2026-12-22 — Cycle 10: Security & reliability audit

Reviewed every module in `src/tsdb/` and `src/columnar/`, including compressed-stream termination, hostile labels and regexes, non-finite arithmetic, recursive predicates, metadata ownership, large row groups, reader/WAL handle lifetimes, and retention/compaction failure recovery. Added 13 focused regressions in `tests/evo-audit-cycle-10.test.mjs`.

- Timestamp, float, and Gorilla chunk decoders now reject trailing bytes and non-zero padding after the declared sample count. Persistent blocks reject NaN and infinite sample values at the storage boundary. Nested regular-expression groups propagate alternation and quantification hazards to repeated parents, and quantile interpolation remains finite across opposite extreme bounds.
- Column readers accumulate large columns without argument spreading, reject cyclic or deeper-than-128-level predicates while allowing shared subtrees, and deeply freeze exposed metadata. Detach and close retain handles after close failures for retry; close also drains active page reads and rejects new scans once shutdown starts.
- Compaction waits for every parent removal, preserves durable replacements after cleanup failures, and retains failed tombstone-only parents for retry. WAL close/reset retains handles after close failures. A flush whose WAL reset may already have truncated the file now publishes the durable block and clears the head before reporting the failure, preserving every sample through reopen.

Verification: `node --test tests/evo-audit-cycle-10.test.mjs` passed 13/13 tests; the focused audit/TSDB/columnar run passed 55/55 tests; the Cycle 6 recovery plus Cycle 10/TSDB run passed 32/32 tests. Final `npm test` passed 880/880 tests with zero failures, cancellation, skips, or open-handle hangs and exit code 0.


## 2026-12-22 — Cycle 10: Documentation sync and integration polish

Reaudited every source and game-backend module against the API reference, README, architecture, operations handbook, whitepaper, and checked-in benchmark report. Updated the focused verification commands and documented finite persistent-block samples, retryable TSDB WAL handles, post-truncation flush publication, compaction/retention cleanup recovery, immutable column metadata, and drained/retryable column-reader shutdown. Corrected the whitepaper's flush visibility guarantee to cover a WAL that truncates successfully but fails to reopen. Exported API coverage and YCSB/TSDB/Raft measurements were already synchronized and were retained.

Added five end-to-end regressions in `tests/evo-integration-cycle-10.test.mjs`: an HTTP-visible late TSDB WAL reset failure preserves durable blocks, read queries, restart ingestion, and exact recovery; a compaction parent-removal failure survives coordinated checkpoint/reopen without duplicate blocks; engine shutdown drains an active column read, propagates its close failure after closing other components, and permits handle retry and reopen; a failed full-backup flush removes staging and an independent post-restart retry restores LSM and TSDB state; and game HTTP corruption errors leave the service usable while ordered close drains queued telemetry through persistent reopen. Each filesystem scenario checks for leftover `.tmp`, `.checkpoint-tmp`, and `.backup-tmp` artifacts.

Verification: `node --test tests/evo-integration-cycle-10.test.mjs tests/docs.test.mjs` passed 18/18 tests and `npm test` passed 892/892 tests with zero failures, cancellation, or skips and exit code 0. The benchmark suite used temporary `--output-dir` destinations; `benchmarks/REPORT.md` and `benchmarks/results/` were unchanged, and `git status` contained no generated temporary artifacts.


## 2026-12-22 — Cycle 11: Cross-engine differential chaos

Added `tests/evo-chaos-cycle-11.test.mjs`, a five-test deterministic campaign using seed `203667`. It injects CDC high-water-state failures for PUT, DELETE, and transaction markers before exact LSM/B+Tree replay; rejects pre-commit RPC and TSDB WAL writes while checking snapshots, SQL, PromQL, CDC, one-page B+Tree eviction, early-return scans, compaction, and reopen; interrupts a three-generation full/incremental restore after compaction and verifies independent restore points; holds a replacement column writer open during coordinated checkpoint while new LSM/TSDB writes and old-generation scans run, then compares BM25/HNSW/GraphStore/RTree hybrid results after reopen; and drives rolling Raft follower/leader restarts, directed link faults, snapshots, reads, CAS, writes, and deletes before atomic CDC/SQL/LSM materialization.

Fixed CDC insertion failure atomicity in `src/cdc/cdc-log.mjs`. A failed event append or high-water-state write previously left the rejected event in memory and appended to the JSONL file, causing retries to allocate another LSN and reopen to resurrect an operation whose caller saw a failure. Insertions now restore the prior in-memory index and LSN and truncate the log to its prior byte length before propagating the error.

Fixed coordinated-checkpoint CDC watermarks in `src/engine/aegis-engine.mjs`. The engine previously recorded `lastSequence` before queued LSM writes finished and copied the live CDC files only after all other components, so a checkpoint could contain CDC events absent from its LSM snapshot and stale engine sequence metadata. The checkpoint now uses the completed LSM checkpoint's actual sequence and materializes a CDC snapshot containing only mirrored events at or below that watermark, preserving direct events, consumer cursors, and the retained high-water mark.

Verification: `node --test tests/evo-chaos-cycle-11.test.mjs` passed 5/5 tests with exit code 0. The focused CDC/LSM/unified-engine/checkpoint lifecycle run passed 43/43 tests, and `npm test` passed 897/897 tests with zero failures, cancellation, or skips and exit code 0.


## 2026-12-22 — Cycle 11: Deep review and performance pass

Reviewed the largest query, columnar, compression, index, and storage modules alongside prior evolution entries and `benchmarks/REPORT.md`. Ran the quick benchmark before and after the pass and implemented three focused correctness, algorithmic, and allocation improvements without changing public result shapes or serialized bytes.

- `WindowOperator` rebuilt every unbounded-preceding/current-row aggregate frame and scanned ordered partitions for individual `GROUPS` and `RANGE` bounds. Cumulative frames now fold each row once and publish at row or peer-group boundaries, peer positions are precomputed, and offset range bounds use binary search. `GROUPS` frames that start beyond the final group now produce an empty frame instead of slicing the last row. `RANGE CURRENT ROW` also records the peer start for every peer member, fixing later peers that previously aggregated from the partition start.
- Column normalization now validates its newly materialized array in place instead of creating a mapped copy. Encoding reuses the normalized array as the present-value input when no nulls exist and writes validity bits directly from it, avoiding another full array copy; nullable inputs retain one filtered present-value array. All explicit and automatic encodings retain their exact output.
- Delta encoding computes minimum and maximum deltas in one pass and packs adjusted values directly, removing the temporary `BigInt64Array` and adjusted-value array. Decoding reconstructs each cumulative value directly into the output instead of materializing an adjusted-value array. The bit stream, range checks, padding checks, and decoded values are unchanged.

Targeted timings use Node.js v24.18.0/Windows-x64. The cumulative-window row is the median of five runs over 3,000 rows; column and delta rows are medians of seven runs over 50,000 and 30,000 integers respectively. The latter two changes target allocation volume, so their short wall timings are reported without treating run-to-run increases as regressions in serialized or functional behavior.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| Cumulative SQL window SUM | 491.959 | 3.236 | -99.3% |
| Automatic int32 column encoding | 83.953 | 86.425 | +3.0% |
| Int32 delta encoding | 15.768 | 16.524 | +4.8% |

The architectural insight is to preserve monotonic state and normalized ownership throughout an operation. A cumulative aggregate only needs newly entering values, ordered peer groups provide direct frame boundaries, an already private normalized array needs no defensive mapped copy, and adjusted deltas can be consumed at their packing or reconstruction point rather than stored.

The final quick run preserved deterministic operation counts, compression ratio, and Raft virtual-time results. YCSB E changed from 18,546.682 to 17,478.240 ops/sec and TSDB ingest from 52,688.629 to 50,469.869 samples/sec in these short runs; other wall timings varied in both directions. Complete final measurements are in `benchmarks/REPORT.md`.

Added `tests/evo-perf-cycle-11.test.mjs` with four tests covering cumulative aggregate/evaluation semantics across all three frame units, directed empty-peer frames, 48 randomized ascending/descending frame scenarios, exact delta bytes across randomized int32 boundaries, every column type and encoding with array/generator inputs, malformed padding, nulls, special floats, input ownership, and deterministic microbenchmark diagnostics. The Cycle 11 suite plus existing window/columnar suites passed 60/60 tests.

Updated `docs/WHITEPAPER.md` with the final checked-in quick measurements. Verification: `node --test tests/docs.test.mjs` passed 13/13 tests, and final `npm test` passed 901/901 tests with zero failures, cancellation, or skips and exit code 0.


## 2026-12-22 — Cycle 11: Security & reliability audit

Reviewed every module in `src/query/`, `src/search/`, and `src/graph/` against the prior audit and Cycle 7 hardening. The review covered parser and evaluator recursion, wildcard and query-pattern complexity, exact numeric behavior, structural keying, graph cycles and identifier boundaries, large batches, concurrent constraint validation, persistence cleanup, and safe timestamp advancement. Added 9 focused regressions in `tests/evo-audit-cycle-11.test.mjs`.

- SQL schema, row, and index mutations previously validated constraints separately from their atomic write batches. Concurrent executors sharing one store could both accept the same primary or unique key, with the later write winning. A per-store mutation queue now serializes the complete validate-and-write operation across executor instances, including DDL and index changes, and failed mutations do not block later work.
- Optimizer mixed bigint/number comparisons returned a nonzero result in both directions for numerically equal integral values. Comparisons now return equality after exact bigint conversion, and histogram identities share that exact numeric representation without merging values beyond the safe-double boundary. SQL `ROUND` now handles extreme positive and negative decimal places and large scaled operands without producing NaN, and validates numeric digit arguments consistently with bigint rounding.
- Vector collection no longer spreads an entire batch into `push()`, so batches above the engine argument limit materialize without a call-stack failure. PromQL aggregation uses overflow-resistant mean and quantile interpolation formulas for opposite finite extremes, decimal and hexadecimal literals that overflow the finite double range are rejected, and subqueries stop before evaluating unsafe timestamps.
- PromQL time, sorting, timestamp, unary-vector, rounding, and clamp functions now enforce their exact arities and report `PromQLExecutionError` instead of accepting ignored arguments or failing with raw property-access errors.
- Graph-pattern DISTINCT, grouping, and aggregate keys previously concatenated unescaped string values, allowing different arrays or objects to share a key. Keys now use tagged canonical JSON structures, preserving structural distinctions and existing cycle/depth rejection.
- Automatic graph edge ID allocation and snapshot recovery now reject exhaustion of the safe counter instead of ceasing to advance and looping forever. The final allocatable safe ID still works, and exhausted snapshots fail as graph corruption.

Verification: `node --test tests/evo-audit-cycle-11.test.mjs tests/evo-perf-cycle-9.test.mjs` passed 13/13 tests, and final `npm test` passed 910/910 tests with zero failures, cancellation, skips, or open-handle hangs and exit code 0.


## 2026-12-22 — Cycle 11: Documentation sync and integration polish

Reaudited every source and game-backend module against the API reference, README, architecture, operations handbook, whitepaper, and checked-in benchmark report. Updated the focused verification commands and documented per-store SQL mutation serialization, exact SQL/PromQL numeric and arity behavior, structural graph keys and safe edge-ID exhaustion, CDC insertion rollback, and coordinated-checkpoint CDC watermarks. Exported API coverage and YCSB/TSDB/Raft measurements were already synchronized and were retained.

Added five end-to-end regressions in `tests/evo-integration-cycle-11.test.mjs`: concurrent HTTP SQL writers preserve primary and unique constraints across executor instances and recover after rejection; structured SQL/PromQL failures leave later extreme-value aggregate queries healthy; an integrated CDC high-water failure rolls back memory and disk state before an exact retry and reopen; a coordinated checkpoint excludes post-watermark mirrored events while retaining direct events and consumer offsets; and game social persistence failures roll back HTTP mutations before ordered close drains a successful retry through persistent reopen. Each filesystem scenario checks for leftover `.tmp`, `.checkpoint-tmp`, and `.backup-tmp` artifacts.

Verification: `node --test tests/evo-integration-cycle-11.test.mjs tests/docs.test.mjs` passed 18/18 tests and `npm test` passed 915/915 tests with zero failures, cancellation, or skips and exit code 0. The benchmark suite used temporary `--output-dir` destinations; `benchmarks/REPORT.md` and `benchmarks/results/` were unchanged, and `git status` contained no generated temporary artifacts.


## 2026-12-22 — Cycle 12: Cross-engine differential chaos

Added `tests/evo-chaos-cycle-12.test.mjs`, a five-test deterministic campaign using seed `203764`. It rejects malformed RPC, RESP, HTTP, SQL, and TSDB writes before snapshot-checked retries and an independent RESP listener restart; injects automatic CDC retention failures for PUT, DELETE, and transaction markers before exact LSM/B+Tree replay; interrupts a partial TSDB WAL append during incremental restore and verifies three independent SQL/LSM/TSDB/PromQL restore points; mutates every hybrid index while a coordinated checkpoint is in flight before live column replacement and a late publication failure; and retries ambiguous Raft PUT and DELETE operation IDs across leader crashes and snapshots before unified CDC/SQL/LSM materialization.

Fixed automatic-retention insertion atomicity in `src/cdc/cdc-log.mjs`. A failed `maxEntries` rewrite previously threw after the new event had already been appended and its high-water state persisted, so retries allocated another LSN and duplicated an operation whose caller saw a failure. The insertion path now removes the rejected event, truncates the log to its prior length, restores the prior high-water file and metrics, and reports rollback failures explicitly.

Fixed auxiliary checkpoint generations in `src/engine/aegis-engine.mjs` with snapshot-data support in the existing BM25, GraphStore, and HNSW `save()` methods. Sequential awaited saves previously allowed live mutations between index serialization calls, producing checkpoints whose text, graph, vector, and geospatial indexes represented different instants. All four formats are now captured synchronously before the first write and those exact bytes are persisted through the existing atomic save paths. Supplied custom indexes without serializers retain their existing save behavior, and `docs/API_REFERENCE.md` documents the snapshot-data and rollback semantics.

Verification: `node --test tests/evo-chaos-cycle-12.test.mjs` passed 5/5 tests with exit code 0. The focused CDC, unified-engine, BM25, HNSW, GraphStore, Cycle 7, Cycle 11, and Cycle 12 run passed 81/81 tests with zero failures, cancellation, or skips. `node --test tests/docs.test.mjs tests/evo-chaos-cycle-12.test.mjs` passed 18/18 tests, and final `npm test` passed 920/920 tests with zero failures, cancellation, or skips and exit code 0.


## 2026-12-22 — Cycle 12: Deep review and performance pass

Reviewed the largest query, compression, storage, and TSDB modules alongside prior evolution entries and `benchmarks/REPORT.md`. Ran the quick benchmark before and after the pass and implemented four focused correctness, allocation, and algorithmic improvements without changing public result shapes, join/series ordering, ownership guarantees, or serialized state.

- `ProjectOperator` expanded every callback-produced row array with argument spreading, which could overflow the engine argument limit on a single large fan-out. Rows are now appended iteratively; a directed 140,000-row projection completes without changing row or schema identity.
- `TableScanOperator` allocated a mapped entry array for every stored row. Rows now use a direct indexed copy over one schema-key array per scan. Predicates, parsed values, batch sizes, and output schemas are unchanged.
- `HashJoinOperator` allocated a right-match set and recorded every match even for inner and left joins, where unmatched-right output is never emitted. Right-match tracking now exists only for right/full joins, missing-hash candidates reuse no empty array, existing buckets are not redundantly reinserted, and join-type checks are hoisted out of the probe loop.
- `HeadBlock.seriesData()` recanonicalized every label set inside each sort comparison, and `TSDB._trackBlock()` sorted the entire block array after each insertion. Head snapshots now sort by the canonical keys already held by the series map, while block tracking uses an upper-bound binary search plus one insertion. Stable createdAt/ID ordering and independent label/sample snapshots are preserved.

Targeted timings are medians of seven runs on Node.js v24.18.0/Windows-x64. Each row measures a 3,000-row eight-column scan, a 4,000-by-3,000-row inner hash join, 1,500-series head snapshots, or one insertion into 4,000 ordered blocks. Legacy reference loops retain the original asynchronous predicate, generic join layout, and key canonicalization costs.

| Profile | Before (ms) | After (ms) | Delta |
|---|---:|---:|---:|
| SQL table-scan row materialization | 9.982 | 8.029 | -19.6% |
| Inner hash-join bookkeeping | 5.294 | 4.436 | -16.2% |
| Head snapshot canonical-key ordering | 1.919 | 0.293 | -84.7% |
| Sorted block insertion | 0.036 | 0.004 | -88.9% |

The architectural insight is to reuse facts already guaranteed by internal state and allocate only state that can affect output. Canonical series identity is already a map key, sorted block order supports direct insertion, inner/left joins need no unmatched-right bookkeeping, and schema keys are immutable for a scan. Large callback results also need iteration rather than argument-list expansion.

The final quick run preserved deterministic operation counts, compression ratio, and Raft virtual-time results. YCSB E throughput increased from 17,165.025 to 18,141.248 ops/sec (+5.7%) and P99 changed from 0.351 to 0.328 ms; TSDB ingest changed from 56,235.721 to 45,078.359 samples/sec in this short run, while other wall timings varied in both directions. Complete final measurements are in `benchmarks/REPORT.md`.

Added `tests/evo-perf-cycle-12.test.mjs` with four tests covering multi-batch scans and async predicates, 140,000-row projection fan-out, 160 randomized nested-loop join comparisons across five join types with null/NaN/signed-zero/bigint keys, input ownership, canonical label ordering with duplicate and out-of-order samples, prototype-named labels, snapshot isolation, 500 stable block insertions, and deterministic microbenchmark diagnostics. The Cycle 12 suite plus existing query/TSDB suites passed 43/43 tests.

Updated `docs/WHITEPAPER.md` with the final checked-in quick measurements. Verification: `node --test tests/evo-perf-cycle-12.test.mjs` passed 4/4 tests, and final `npm test` passed 924/924 tests with zero failures, cancellation, or skips and exit code 0.


## 2026-12-22 — Cycle 12: Security & reliability audit

Reviewed every module in `src/server/`, `src/rpc/`, `src/security/`, and `src/cli/` against the prior audit and Cycle 8 hardening. The review covered authentication races and timing behavior, authorization on every path, malformed and fragmented frames, slow or non-reading clients, listener/timer cleanup, output-buffer growth, write-path crash durability, rollback of reserved budgets, and large-input boundaries. Added 16 focused regressions in `tests/evo-audit-cycle-12.test.mjs`.

- RESP and RPC servers previously buffered encoded responses without a ceiling: a client that stopped reading could grow a socket's write queue without bound. Both servers now track pending output bytes and disconnect clients whose encoded output exceeds `maxWriteBufferBytes` (RESP default 64 MiB, RPC default `maxFrameSize`) after clearing per-client timers; existing healthy clients are unaffected. RESP input processing now also applies socket backpressure, pausing the inbound stream while serialized command work is pending and resuming it afterward.
- RPC `SCAN` accumulated the full result before framing, so a scan whose entries exceeded the frame limit was rejected only after unbounded server-side accumulation. It now stops at the configured frame payload limit and reports `RESPONSE_TOO_LARGE`, leaving later requests on the connection healthy.
- `AuditFileWriter.append()` previously relied on append-mode file handles, so a partially written record after a failed append shifted every later byte and reopened verification failed; a failed close also discarded the retryable handle. Appends now write at a tracked offset with explicit partial-write rollback via truncate (synced when `sync` is enabled), rollback failures poison later appends instead of extending a corrupt chain, and close failures retain a retryable handle.
- `AuditFileWriter` open and `verifyAuditFile()` previously read the entire unbounded audit log into memory before verifying it. Both now stream records through an incrementally decoded line reader, verifying shape, sequence, previous-hash linkage, and SHA-256 integrity one record at a time, so memory is bounded to a single record even for multi-hundred-megabyte logs and multi-byte UTF-8 spanning read chunks round-trips intact.
- `RBAC.authenticate()` validated the password and then authenticated against the pre-verification user record, so a password change or deletion racing the scrypt verification issued a session for stale credentials. Authentication now re-reads the user after verification and requires the same still-enabled record and unchanged password hash before issuing a token.
- `RateLimiter` combined tenant and client checks but kept reservations from earlier successful checks when a later check rejected the request, silently draining unrelated budgets; combined rate admission now rolls back every upstream reservation on rejection. `Governance.admit()` extends the same rollback to QPS quota reservations when rate admission fails or its usage provider throws.
- HTTP SSE clients that stopped reading previously accumulated buffered events without a limit. SSE publishing now closes and destroys clients whose buffered output exceeds `sseMaxBufferBytes` (default 1 MiB), removes all request/response/socket listeners, and never starts an interval for a client closed during its first publish; the initial `retry:` write failure also destroys the response instead of throwing.
- CLI table/CSV cell rendering previously escaped only CR and LF, allowing terminal control sequences (colors, title rewrites, bells) in stored data to reach the operator's terminal; all C0/C1 controls are now hex-escaped. JSON result formatting recursed without a depth bound and leaked its cycle-tracking set on exceptions; it now rejects results nested beyond 128 levels and cleans tracking on every failure path. One-shot `main()` now also reports exit code 1 when database close fails after a successful command.
- `docs/API_REFERENCE.md` documents the new `maxWriteBufferBytes` and `sseMaxBufferBytes` options, RPC `RESPONSE_TOO_LARGE`, audit append rollback/poisoning/retryable-close semantics, streaming audit verification, governance reservation rollback, and CLI escaping/exit-code behavior.

Verification: `node --test tests/evo-audit-cycle-12.test.mjs` passed 16/16 tests; the focused audit/security/CLI/RPC/RESP/HTTP/governance run passed 123/123 tests; `node --test tests/docs.test.mjs` passed 13/13 tests after synchronizing the API reference.


## 2026-12-22 — Cycle 12: Documentation sync and integration polish

Reaudited every source and game-backend module against the API reference, README, architecture, operations handbook, whitepaper, and checked-in benchmark report. Updated the focused verification commands and documented governance release after aborted HTTP admission and same-turn game social-transaction draining. Exported API coverage and YCSB/TSDB/Raft measurements were already synchronized and were retained.

Added five end-to-end regressions in `tests/evo-integration-cycle-12.test.mjs`: aborted HTTP requests release late asynchronous governance admissions and preserve subsequent capacity; game close drains social transactions queued in the same turn before persistent reopen; bounded RPC scan errors preserve healthy requests and real LSM state through close/reopen; unified CDC automatic-retention failures roll back memory, log, high-water state, and consumer files before exact retry and coordinated checkpoint; and audit append/close failures propagate through authenticated engine use without corrupting the chain or preventing retry. Each filesystem scenario checks for leftover `.tmp`, `.checkpoint-tmp`, and `.backup-tmp` artifacts.

Fixed asynchronous HTTP governance completion in `src/server/http-server.mjs`. A response that closed while admission was pending previously ran its completion handler before the admission release callback was installed, permanently retaining load/circuit capacity. Late allowed admissions now complete immediately when the response has already closed, while the normal response path remains single-completion.

Fixed same-turn game shutdown in `examples/game-backend/game-service.mjs`. Social work queued immediately before `close()` previously re-entered the transaction guard after the service had been marked closed and failed with `SERVICE_CLOSED`. Already-queued social commits and their rollback path may now drain during close; new public operations remain rejected.

Verification: `node --test tests/evo-integration-cycle-12.test.mjs tests/docs.test.mjs` passed 18/18 tests and `npm test` passed 953/953 tests with zero failures, cancellation, or skips and exit code 0. The benchmark suite used temporary `--output-dir` destinations; `benchmarks/REPORT.md` and `benchmarks/results/` were unchanged, and `git status` contained no generated temporary artifacts.
