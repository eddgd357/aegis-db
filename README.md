# AegisDB

[![Tests](https://github.com/eddgd357/aegis-db/actions/workflows/test.yml/badge.svg)](https://github.com/eddgd357/aegis-db/actions/workflows/test.yml)
![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0_(No_Claude)-orange)

> **License notice (MIT + NO CLAUDE / `MITNC-1.0`):** This project is **not** standard OSI-approved MIT. It uses the custom source-available **MIT + NO CLAUDE License (`MITNC-1.0`)** — free for everyone **except** Anthropic, PBC, its affiliates, employees acting on its behalf, crawlers, training/evaluation pipelines, and Claude models/products (see [LICENSE](LICENSE) and [License details](#license)). Earlier commits prior to `d460a67` were licensed under standard MIT.

AegisDB is a zero-dependency Node.js 24 database engineering suite. It combines an MVCC LSM key/value store with crash-safe group commit, Gorilla-compressed time-series storage, SQL and PromQL engines, full-text/graph/vector/geospatial/columnar indexes, change data capture, deterministic Raft simulation, and TLS-capable HTTP/RESP/binary-RPC protocols. SQL includes CTEs and window functions; HTTP serves OpenAPI 3.1; RESP includes persistent Streams; security supports versioned key rotation; and BM25 supports exact phrases and safe highlights. Source modules use ESM and JSDoc types and depend only on `node:*` built-ins.

The source tree contains **97 `.mjs` modules across 18 directories**: 61 top-level modules plus 36 cohesive internal modules under `src/query/` and `src/tsdb/`. The full checked-in verification suite currently passes **1224/1224 tests** with zero failures, cancellation, or skips.

> **New here?** Open the offline [Interactive Showcase](docs/showcase.html) in a browser, double-click `AegisDB-Start.bat` on Windows, or read the plain-language Chinese guide in [START_HERE.md](START_HERE.md).

## Verified highlights

Measured on Node.js v24.18.0 (`win32/x64`, deterministic seed `714261`):

| Check | Result | Details |
|---|---|---|
| Durable group commit (`syncOnWrite: true`) | **20.1x faster** | `495 → 9,950 puts/s` (`c=32`, 640 × 1 KiB); WAL `fsync`s `640 → 20` |
| OS hard-kill crash endurance | **100 / 100 passed** | 60.4 s, **20,688** WAL records replayed, **579** in-flight writes checked, **0** mismatches |
| Cold-disk YCSB (10k × 1.5 KiB, L4) | **11,596 reads/s** | P50 `0.071 ms`, P99 `0.390 ms`; tiny **128 KiB internal block cache**, `0.74%` internal hit rate, ~15 MB dataset, OS page cache still active |
| Workload E soak (10k scans, 5 epochs) | **Heap plateau** | `-2.05 MB` net heap delta start-to-end |
| TSDB queries (64k samples) | **0.008 / 0.353 ms** | Warm P50 instant / range agg (warm P99: `0.059 / 0.744 ms`) |
| Saturated Raft (500 ops, 64 in-flight) | **12,500 v/s** + **~1,133 commits/s wall-clock** | Clean `500/500` (P99 `7 ms`); faulty `6,410 v/s` (`500/500`, P99 `14 ms`) |

YCSB quick is a small warm microbenchmark using **48 records and 100 ops**. YCSB `--full` uses **2,000 records / 5,000 ops**. The “Cold-disk YCSB” label above describes reads through a tiny **128 KiB internal block cache** (`0.74%` internal hit rate) over a **~15 MB dataset**; the **OS page cache remains active**, so this is not a physically cold disk or an uncached-storage measurement.

Full raw reports: [benchmarks/REPORT.md](benchmarks/REPORT.md), [benchmarks/STRESS_REPORT.md](benchmarks/STRESS_REPORT.md), [benchmarks/CRASH_REPORT.md](benchmarks/CRASH_REPORT.md), and [benchmarks/VECTOR_REPORT.md](benchmarks/VECTOR_REPORT.md). The vector quick report covers nine 350-vector / 32-query scenarios (8D, 32D, and 128D; cosine, L2, and dot), exact-kNN recall@10 ground truth, latencies, build/search throughput, and verified snapshot round-trips.

## Quick start

Use Node.js 24 or newer. No dependency installation or build step is required.

```sh
node --version
npm test
node src/cli/aegis-cli.mjs --help
```

`AegisEngine` is the cohesive entry point. It opens all default components, persists auxiliary indexes on close, and owns every server and file handle it creates:

```js
import { AegisEngine } from './src/engine/index.mjs';

const db = await AegisEngine.open('./aegis-data', {
  cdc: true,                 // persistent LSM change feed
  btree: true,               // optional B+Tree
  vector: { dimension: 3 }, // also accepted as `vectors` or `hnsw`
});

await db.put('hello', 'world');
console.log((await db.get('hello')).toString());
await db.tsdb.ingest('temperature', { room: 'lab' }, Date.now(), 21.5);
await db.search.addDocument('doc-1', 'A unified embedded database');
await db.graph.addVertex('person-1', 'Person', { name: 'Ada' });
await db.vectors.add('doc-1', [0.1, 0.2, 0.3]);
await db.rtree.insert([0, 51, 0, 51], { name: 'Greenwich' });
await db.writeColumnFile('readings.agcf', { id: 'int32', value: 'float64' }, [
  { id: 1, value: 21.5 },
]);

console.log(db.cdc.read());
console.log(db.stats());
await db.close();
```

For a key/value-only application, the storage facade remains directly available:

```sh
node --input-type=module -e "import { LSMStore } from './src/storage/lsm-store.mjs'; const db = await LSMStore.open('./aegis-data-lsm'); await db.put('hello', 'world'); console.log((await db.get('hello')).toString()); await db.close();"
```

## Durability, directories, and compatibility limits

- **WAL durability:** With `syncOnWrite: true`, acknowledged **LSM KV** and **TSDB** writes are WAL-durable across process crashes, subject to the filesystem and hardware honoring synchronization. `LSMStore.open()` defaults to `syncOnWrite: false`; set it explicitly for crash-durable KV writes. The `aegis-start.mjs` launcher explicitly sets `syncOnWrite: true` for both engines and enables group commit.
- **Auxiliary indexes:** **BM25**, **Graph**, **HNSW**, and **RTree** persist on `close()` / `checkpoint()`. Abrupt `SIGKILL` or power loss can lose un-checkpointed auxiliary writes unless the application also mirrors them in WAL-backed LSM state and rebuilds from that mirror, as [the game backend](examples/game-backend/README.md) does for social state.
- **TLS setup:** `node aegis-start.mjs --tls` auto-generates a certificate using the system `openssl` executable. Supplying `--key <file> --cert <file>` uses the existing certificate directly and does not require `openssl`.
- **Data directories:** CLI `--data ./dir` opens the LSM directly in `./dir` and places TSDB data in `./dir/tsdb`. `AegisEngine.open('./dir')` uses the unified layout, with LSM data in `./dir/lsm` and TSDB data in `./dir/tsdb`. Do not point both layouts at the same directory while interpreting them as the same LSM location.
- **RESP:** This is a JSON+base64 compatibility facade over the embedded engines. Commands use a single serial queue. `MULTI`/`EXEC` queues commands but is non-atomic: it does not provide rollback, isolation from every concurrent protocol, or all-or-nothing execution.
- **SQL:** SQL execution is single-statement. For multi-statement transactions, use the JavaScript MVCC API (`beginTransaction()`, transaction reads/writes, and `commit()` / `rollback()`).
- **Raft / Multi-Raft:** These are deterministic in-process simulators for consensus and transaction testing, with virtual time and injected faults. They are not multi-host networked consensus implementations and do not provide a distributed deployment.

## Architecture

```mermaid
flowchart LR
  APP[Application / CLI] --> ENGINE[AegisEngine\nshared lifecycle]
  ENGINE --> LSM[LSMStore\nWAL · MemTable · SSTables]
  ENGINE --> TSDB[TSDB\nHead · Gorilla blocks · Label index]
  ENGINE --> AUX[BM25 · Graph · HNSW · RTree · Column files]
  ENGINE --> CDC[CDCLog]
  LSM --> CDC
  SQL[SQL parser / planner / executor] --> LSM
  PROM[PromQL parser / executor] --> TSDB
  HTTP[HTTP + SSE + Prometheus] --> ENGINE
  RESP[RESP2 / RESP3] --> ENGINE
  RPC[Binary RPC] --> ENGINE
  RAFT[Raft + deterministic simulator] --> MR[Multi-Raft shards\nPercolator 2PC]
```

- **LSM storage:** checksummed framed WAL, SkipList MemTables, prefix-compressed SSTables with Bloom filters and an LRU block cache, leveled compaction, snapshots, and optimistic/pessimistic transactions.
- **Time series:** delta-of-delta timestamps, XOR float compression, inverted label indexes, persistent blocks, tombstones, retention, and explicit downsampling.
- **Auxiliary models:** BM25 documents, property graphs, HNSW vectors, geospatial RTrees, and compressed column files share the engine lifecycle. Search, graph, vector, and RTree state is saved by `checkpoint()` and `close()`.
- **Change data capture:** with `cdc: true` or a CDC configuration, successful LSM puts, deletes, and batches append UTF-8 or base64-safe events. Event metadata includes the LSM sequence and batch position. `db.onCDC(listener)` subscribes to new events.
- **Queries:** SQL parsing, lexically scoped CTEs, ranking and aggregate window functions with frames, rule/cost-based optimization, vectorized batches, and a PromQL evaluator with vector matching and range functions.
- **Search and security:** BM25 exact positional phrases produce Unicode-safe, HTML-escaped snippets and allowlisted highlights. `KeyRing` rotates active envelope-key versions, preserves historical decryption, and rewraps DEKs without changing encrypted payload bytes.
- **Consensus:** seeded virtual-time faults, safety and linearizability checks, consistent-hash shards, and recoverable Percolator commits.

The LSM and TSDB engines retain separate formats and transaction boundaries. `LSMStore.checkpoint()` covers LSM data only. `AegisEngine.checkpoint(emptyDirectory)` creates a reopenable coordinated snapshot containing LSM, flushed TSDB blocks, enabled auxiliary indexes, column files, and CDC state.

## Servers

Start protocols on the same open engine. Passing port `0` asks the operating system for a free port; the assigned port is available on each returned server.

```js
const http = await db.startHTTP({ port: 0 });
const resp = await db.startRESP({ port: 0 });
const rpc = await db.startRPC({ port: 0 });

console.log(http.port, resp.port, rpc.port);
// HTTP dashboard: http://127.0.0.1:<http.port>/

await db.stopHTTP();
await db.stopRESP();
await db.stopRPC();
// db.close() also stops all three and closes connected clients.
```

HTTP exposes health/readiness, KV, SQL, PromQL, TSDB ingestion, statistics, Prometheus metrics, SSE, and a deterministic OpenAPI 3.1 document at `GET /openapi.json`. RESP provides strings, hashes, lists, sorted sets, keyspace operations, persistent Streams (`XADD`, `XLEN`, `XRANGE`, `XREVRANGE`, `XREAD`, `XDEL`), Pub/Sub, and transactions. The binary RPC client is in `src/rpc/rpc-client.mjs`.

To enforce RBAC, supply an `RBAC` instance as `rbac`. HTTP uses `Authorization: Bearer <session-token>`, RESP uses `AUTH token` or `AUTH username password`, and `RPCClient` accepts `{ authToken }` or its `authenticate(token)` method. KV permissions are enforced consistently across all three protocols. `src/security/envelope-crypto.mjs` additionally provides versioned key rotation, historical decryption, verified DEK rewrapping, and retirement.

## CLI

Use the interactive CLI, or execute one command and exit:

```sh
node src/cli/aegis-cli.mjs --data ./aegis-data
node src/cli/aegis-cli.mjs --data ./aegis-data --exec '.tables' --format json
node src/cli/aegis-cli.mjs --data ./aegis-data --exec '.promql telemetry 0 300000 60s'
node src/cli/aegis-cli.mjs --data ./aegis-data --exec '.checkpoint ./aegis-backup'
```

The CLI opens its LSM store directly in `--data` and its TSDB in the `tsdb` child directory. It is intentionally independent of the unified engine's `lsm/` subdirectory layout.

## Tests and benchmarks

Run the complete suite, the unified integration suite, focused documentation/showcase verification, or the newer feature suites:

```sh
npm test
node --test tests/unified-engine.test.mjs
node --test tests/evo-integration-cycle-17.test.mjs
node --test tests/evo-audit-cycle-17.test.mjs
node --test tests/docs.test.mjs tests/docs-showcase.test.mjs
node --test tests/lsm-store.test.mjs
node --test tests/sql-cte-window.test.mjs tests/http-openapi.test.mjs tests/resp-streams.test.mjs
node --test tests/crypto-key-rotation.test.mjs tests/bm25-phrase-highlight.test.mjs
node --test tests/vector-bench.test.mjs tests/example-iot-telemetry.test.mjs tests/example-semantic-notes.test.mjs
```

The verified full run is **1224/1224 tests passing** with exit code 0 and no failures, cancellation, or skips.

Reproduce all quick benchmarks (YCSB A–F at the small warm **48-record / 100-op** scale, TSDB, and clean/faulty Raft), run YCSB `--full` at **2,000 records / 5,000 ops**, or run the hot-path profile:

```sh
node benchmarks/run-all.mjs --quick
node benchmarks/run-all.mjs --full
node benchmarks/vector-bench.mjs --quick
node benchmarks/vector-bench.mjs --full
node benchmarks/optimization-profile.mjs
```

By default, `run-all.mjs` rewrites `benchmarks/REPORT.md` and `benchmarks/results/latest.json`; `vector-bench.mjs` similarly writes `benchmarks/VECTOR_REPORT.md` and `benchmarks/results/vector.json`. For verification runs that must preserve checked-in reports, pass a separate destination such as `node benchmarks/run-all.mjs --quick --output-dir ./tmp/benchmark-results` or `node benchmarks/vector-bench.mjs --quick --output-dir ./tmp/vector-results`; remove those directories afterward. Results depend on the host and filesystem; compare runs using the same runtime, seed, mode, and machine.

## Module map

The 18 source directories contain 97 modules: 61 at directory top level and 36 internal decomposition modules.

- `src/common/` — shared byte, option-validation, and directory-sync helpers.
- `src/engine/` — `AegisEngine`, coordinated checkpoints, CDC mirroring, component ownership, and protocol lifecycle.
- `src/storage/` — LSM storage, WAL/SSTable formats, compaction, and MVCC.
- `src/btree/` — optional page-backed B+Tree and buffer pool.
- `src/tsdb/` — compression facade, label indexes, blocks, analytics, and TSDB facade; `src/tsdb/compression/` contains seven focused codec modules.
- `src/search/` — text analysis and persistent BM25 indexing with positional phrases and safe highlights.
- `src/graph/` — property graph storage, traversal, algorithms, and pattern queries.
- `src/vector/` — HNSW approximate nearest-neighbor indexing and distance metrics.
- `src/geo/` — geohashing and geospatial RTree queries.
- `src/columnar/` — typed encodings and compressed column file readers/writers.
- `src/cdc/` — persistent change log, consumer offsets, and materialized views.
- `src/query/` — SQL/PromQL parsers, public optimizer/executor facades, and hybrid queries; `src/query/optimizer/` and `src/query/executor/` contain 29 internal planning/execution modules.
- `src/security/` — RBAC, session tokens, audit chains, envelope encryption, key rotation, and TLS helpers.
- `src/ops/` — verified full/incremental backups, staged restore, and retention pruning.
- `src/raft/` — Raft, deterministic simulation, linearizability, hashing, and Multi-Raft.
- `src/server/` — RESP codec/server with Streams, HTTP server with OpenAPI 3.1, governance, and dashboard.
- `src/rpc/` — framed binary protocol, pooled client, and multiplexed server.
- `src/cli/` — interactive REPL and administration commands.
- `tests/` — unit, property, integration, crash, chaos, audit, documentation, and benchmark tests using `node:test`.
- `benchmarks/` — reproducible YCSB, TSDB, Raft, HNSW-versus-exact vector, and optimization workloads.
- `examples/game-backend/` — persistent players, atomic trades, social graph, telemetry, HTTP service, and deterministic load simulation.
- `examples/iot-telemetry/` — persistent sensor ingestion, rollups, retention, PromQL alerts, and HTTP service.
- `examples/semantic-notes/` — persistent notes, local deterministic embeddings, BM25/HNSW hybrid search, HTTP API, and browser UI.

## Documentation

- [Technical whitepaper](docs/WHITEPAPER.md) — goals, architecture, isolation, consensus methodology, measured results, and trade-offs.
- [Internals](docs/INTERNALS.md) — exact WAL, SSTable, manifest, Gorilla, posting-list, and query-pipeline layouts.
- [API reference](docs/API_REFERENCE.md) — public exports, options, return shapes, errors, HTTP routes, RESP commands, and CLI commands.
- [Operations handbook](docs/OPERATIONS.md) — setup, tuning, backup/restore, corruption recovery, dashboard metrics, and Prometheus alerts.
- [Architecture overview](ARCHITECTURE.md) — subsystem map and project conventions.
- [Security and correctness audit](docs/AUDIT_REPORT.md) — reviewed findings, fixes, limits, and regression coverage.
- [Optimization log](docs/OPTIMIZATION_LOG.md) — profiling methodology and before/after measurements.
- [Benchmark report](benchmarks/REPORT.md) — checked-in quick YCSB, TSDB, and Raft measurements.
- [Realistic stress report](benchmarks/STRESS_REPORT.md) — cold-disk YCSB, Workload E soak, 64k-sample TSDB, and saturated Raft results.
- [Crash-endurance report](benchmarks/CRASH_REPORT.md) — 100 consecutive real OS hard-kill recovery cycles with 0 mismatches.
- [Vector benchmark report](benchmarks/VECTOR_REPORT.md) — nine HNSW/exact scenarios with recall, latency, throughput, build, and snapshot measurements.
- [Interactive showcase](docs/showcase.html) — offline bilingual browser overview with benchmark charts, feature summaries, and copyable quick-start/example commands.
- [Quick start (中文入门)](START_HERE.md) — plain-language guide for `AegisDB-Start.bat`, TLS/auth, and crash testing.
- [Game backend example](examples/game-backend/README.md) — HTTP API, embedded service, conservation checks, and load simulator.
- [IoT telemetry example](examples/iot-telemetry/README.md) — sensor ingestion, completed-window rollups, retention, and PromQL alerts.
- [Semantic notes example](examples/semantic-notes/README.md) — local CRUD/browser UI and BM25 + character n-gram + HNSW search with RRF.

## License

AegisDB is currently licensed under the custom source-available **MIT + NO CLAUDE License (`MITNC-1.0`)**, **not** a standard OSI-approved MIT license. It grants permissive MIT-style rights to everyone except Anthropic, PBC, its affiliates, employees acting on its behalf, crawlers, training/evaluation pipelines, and Claude products/models (see [LICENSE](LICENSE) for the complete terms and SPDX identifier `LicenseRef-MITNC-1.0`).

Earlier commits published prior to the license switch (`d460a67`) were licensed under the standard MIT License.
