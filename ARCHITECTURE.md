# AegisDB Architecture

AegisDB is a pure Node.js 24 ESM (+ JSDoc strict type annotations) zero-dependency database engineering suite designed for deterministic correctness, observability, and performance.

The implementation contains **97 `.mjs` modules in 18 source directories**: 61 top-level modules and 36 internal modules. The public facades remain stable while `src/query/optimizer/`, `src/query/executor/`, and `src/tsdb/compression/` separate planning, vector execution, and compression concerns. The current full-suite verification is **1224/1224 passing tests**, with zero failures, cancellation, or skips.

## Core Subsystems

1. **LSM Storage Engine (`src/storage/`)**
   - `crc32.mjs`: IEEE / Castagnoli CRC32 checksums with fast lookup tables and incremental streaming API.
   - `skiplist.mjs`: Probabilistic ordered SkipList with MVCC-aware comparator support and range iterators.
   - `bloom.mjs`: Cache-friendly Bloom filter with optimal bit/hash sizing and binary serialization.
   - `wal.mjs`: Framed Write-Ahead Log with CRC32C checksums, torn-write detection, descriptor-bounded crash recovery, and atomic rollback of failed single and grouped appends.
   - `sstable.mjs`: Immutable SSTable binary format (data blocks with prefix compression, restart points, index block, Bloom filter block, footer).
   - `memtable.mjs`, `manifest.mjs`, `versionset.mjs`: Active/immutable MemTable flush pipeline and atomic version manifest.
   - `compaction.mjs`: Leveled compaction (L0 -> L1 -> Ln), overlap picking, tombstone garbage collection, and write-amplification metrics.
   - `mvcc.mjs`: Snapshot isolation, optimistic/pessimistic transactions, conflict detection, and deadlock cycle detection.
   - `lsm-store.mjs`: Unified `LSMStore` facade integrating WAL, MemTable, SSTables, Compaction, and MVCC transactions.

2. **Time-Series Engine (`src/tsdb/`)**
   - Gorilla XOR float64 compression + Delta-of-Delta timestamp bit-packing.
   - Inverted label/tag index with compressed posting lists and exact/regex/negation matchers.
   - Head chunk + persistent time-partitioned blocks, retention policies, and downsampling compaction; durable flush/compaction outputs survive late WAL-reset and parent-cleanup failures for retry or reopen recovery.
   - Sliding/tumbling window aggregators (`rate`, `irate`, `histogram_quantile`, `moving_avg`, `holt_winters`, z-score anomaly detection).
   - `compression.mjs` remains the public facade while `compression/bit-stream.mjs`, `timestamp.mjs`, `float.mjs`, `gorilla.mjs`, `varint.mjs`, `simple8b.mjs`, and `shared.mjs` own focused codec implementations.

3. **Query & Planner Engine (`src/query/`)**
   - SQL lexer and recursive-descent parser (DDL/DML/SELECT/JOIN/GROUP BY/HAVING/ORDER BY/LIMIT), including lexically scoped CTEs, subqueries, ranking/aggregate window functions, frames, and EXPLAIN integration.
   - PromQL subset lexer and parser (instant/range vectors, label matchers, binary ops, vector matching, aggregations).
   - Logical planner with rule-based optimizer (predicate pushdown, projection pruning, constant folding, join reordering) and cost-based optimizer using equi-depth histograms.
   - Vectorized columnar batch execution engine wired to `LSMStore` and `TSDB`; a per-store queue serializes SQL schema/row/index validation with its atomic writes across executor instances.
   - `optimizer.mjs` and `executor.mjs` retain the public APIs. Their internal `optimizer/` and `executor/` modules separate catalogs, logical/physical plans, rewrites, batches, relations, expressions, mutations, SELECT processing, and vector operators.

4. **Raft Consensus & Deterministic Chaos Simulator (`src/raft/`)**
   - Complete Raft state machine (Follower/Candidate/Leader, Pre-Vote, AppendEntries, RequestVote, InstallSnapshot, log compaction).
   - Deterministic discrete-event network simulator (seeded PRNG, latency, drops, duplication, reordering, asymmetric partitions, crash/restart).
   - Linearizability checker (Wing-Gong / Porcupine-style history verifier) and multi-seed chaos suites.
   - Multi-Raft sharded KV with consistent hashing ring and Percolator/2PC distributed transactions.

5. **Network Protocols, Server, CLI & Web Dashboard (`src/server/`, `src/rpc/`, `src/cli/`)**
   - RESP2/RESP3 TCP server (KV, Hash, List, ZSet, persistent Streams, Pub/Sub, Transactions, Pipelines), including `XADD`, `XLEN`, `XRANGE`, `XREVRANGE`, `XREAD`, and `XDEL` with durable last-ID state.
   - HTTP/1.1 REST + SSE live metrics + JSON query API + Prometheus `/metrics` + deterministic OpenAPI 3.1 discovery at `GET /openapi.json`.
   - Multiplexed, CRC-protected binary RPC with pooling, compression, cancellation, retries, authentication, and bounded graceful shutdown.
   - Zero-dependency single-file Web Monitoring Dashboard (live charts, LSM levels, Raft topology, SQL/PromQL playground).
   - Interactive CLI REPL & admin diagnostics tool (`src/cli/aegis-cli.mjs`).

6. **Unified Engine (`src/engine/`)**
   - `AegisEngine` owns component startup, checkpoints, CDC mirroring, RBAC enforcement, and HTTP/RESP/RPC shutdown ordering; LSM shutdown drains direct writes and already-queued transaction commits before closing the WAL.
   - Atomically published coordinated checkpoints include LSM, flushed TSDB, optional B+Tree/CDC, enabled auxiliary indexes, and column files; mirrored CDC entries are bounded by the completed LSM checkpoint sequence, and failed captures remove their staging directories.

7. **Auxiliary Data Models (`src/btree/`, `src/search/`, `src/graph/`, `src/vector/`, `src/geo/`, `src/columnar/`, `src/cdc/`)**
   - Page-backed B+Tree with checked pages and an LRU-K buffer pool; persistent BM25, property graph, HNSW, and geospatial RTree indexes.
   - BM25 quoted/direct phrase matching uses analyzed token positions; Unicode-safe snippets HTML-escape source text and support an allowlisted highlight tag.
   - Typed, compressed column files with zone maps, Bloom filters, page pruning, and checksums.
   - Persistent CDC logs, consumer offsets, and incremental materialized views; hybrid text/vector/graph/geo query fusion lives in `src/query/hybrid-query.mjs`.

8. **Security, Backups & Example Integration (`src/security/`, `src/ops/`, `examples/`)**
   - Scrypt password hashing, signed/revocable sessions, key-scoped RBAC, hash-chained audit logs, and context-bound AES-256-GCM envelopes.
   - `KeyRing` activates new key versions while retaining historical versions for decryption; DEK rewrapping rotates wrapping keys without rewriting encrypted payloads, and retirement blocks subsequent use of retired non-active versions.
   - Checksummed full/incremental LSM+TSDB backups with optional encryption, staged restore, chain verification, and retention pruning.
   - `examples/game-backend/` combines persistent players, atomic trades, social graphs, telemetry, HTTP error mapping, and ordered shutdown.
   - `examples/iot-telemetry/` adds WAL-backed sensor ingestion, completed-bucket rollups, retention, PromQL alerts, and an HTTP service. `examples/semantic-notes/` adds persistent notes, local deterministic character n-gram embeddings, BM25/HNSW reciprocal-rank fusion, and a browser UI.

9. **Benchmarks, Audits & Documentation (`benchmarks/`, `docs/`)**
   - YCSB-style workloads A-F and TSDB ingest/query benchmarks generating JSON + Markdown reports.
   - `vector-bench.mjs` compares HNSW with exact brute-force kNN over 8D/32D/128D cosine/L2/dot scenarios, measuring recall@10, latency, throughput, build time, and verified snapshot round-trips. Checked-in quick results are in `benchmarks/VECTOR_REPORT.md`.
   - Security, correctness, memory-leak, and concurrency audits with regression tests.
   - Performance optimization passes with before/after benchmarks.
   - Whitepaper, API reference, internals guide, operations handbook, and self-contained bilingual showcase.

## Conventions
- Pure Node.js 24 built-in modules only (`node:*`), zero external npm dependencies.
- ES Modules (`.mjs`) with JSDoc type annotations and explicit error types.
- Unit, property, integration, and stress tests live in `tests/` using `node:test` and `node:assert/strict`.
- Every module stays cohesive, deterministic where seeded, and leaves zero leaked timers or open file descriptors.
