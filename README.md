# AegisDB

[![Tests](https://github.com/eddgd357-afk/aegis-db/actions/workflows/test.yml/badge.svg)](https://github.com/eddgd357-afk/aegis-db/actions/workflows/test.yml)

AegisDB is a zero-dependency Node.js 24 database engineering suite. It combines an MVCC LSM key/value store with crash-safe group commit, Gorilla-compressed time-series storage, SQL and PromQL engines, full-text/graph/vector/geospatial/columnar indexes, change data capture, deterministic Raft simulation, and TLS-capable HTTP/RESP/binary-RPC protocols. Source modules use ESM and JSDoc types and depend only on `node:*` built-ins.

> **New here?** Open the offline [Interactive Showcase](docs/showcase.html) in a browser, double-click `AegisDB-Start.bat` on Windows, or read the plain-language Chinese guide in [START_HERE.md](START_HERE.md).

## Verified highlights

Measured on Node.js v24.18.0 (`win32/x64`, deterministic seed `714261`):

| Check | Result | Details |
|---|---|---|
| Durable group commit (`syncOnWrite: true`) | **20.1x faster** | `495 → 9,950 puts/s` (`c=32`, 640 × 1 KiB); WAL `fsync`s `640 → 20` |
| OS hard-kill crash endurance | **100 / 100 passed** | 60.4 s, **20,688** WAL records replayed, **579** in-flight writes checked, **0** mismatches |
| Cold-disk YCSB (10k × 1.5 KiB, L4) | **11,596 reads/s** | P50 `0.071 ms`, P99 `0.390 ms` at `0.74%` cache hit rate |
| Workload E soak (10k scans, 5 epochs) | **Heap plateau** | `-2.05 MB` net heap delta start-to-end |
| TSDB queries (64k samples) | **0.008 / 0.353 ms** | Warm P50 instant / range agg (warm P99: `0.059 / 0.744 ms`) |
| Saturated Raft (500 ops, 64 in-flight) | **12,500 v/s** | Clean `500/500` (P99 `7 ms`); faulty `6,410 v/s` (`500/500`, P99 `14 ms`) |

Full raw reports: [benchmarks/REPORT.md](benchmarks/REPORT.md), [benchmarks/STRESS_REPORT.md](benchmarks/STRESS_REPORT.md), and [benchmarks/CRASH_REPORT.md](benchmarks/CRASH_REPORT.md).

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
- **Queries:** SQL parsing, rule/cost-based optimization, vectorized batches, and a PromQL evaluator with vector matching and range functions.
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

HTTP exposes health/readiness, KV, SQL, PromQL, TSDB ingestion, statistics, Prometheus metrics, and SSE. RESP provides strings, hashes, lists, sorted sets, keyspace operations, Pub/Sub, and transactions. The binary RPC client is in `src/rpc/rpc-client.mjs`.

To enforce RBAC, supply an `RBAC` instance as `rbac`. HTTP uses `Authorization: Bearer <session-token>`, RESP uses `AUTH token` or `AUTH username password`, and `RPCClient` accepts `{ authToken }` or its `authenticate(token)` method. KV permissions are enforced consistently across all three protocols.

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

Run the complete suite, the unified integration suite, or focused documentation verification:

```sh
npm test
node --test tests/unified-engine.test.mjs
node --test tests/evo-integration-cycle-12.test.mjs
node --test tests/docs.test.mjs
node --test tests/lsm-store.test.mjs
```

Reproduce all quick benchmarks (YCSB A–F, TSDB, and clean/faulty Raft), or run the full scales and hot-path profile:

```sh
node benchmarks/run-all.mjs --quick
node benchmarks/run-all.mjs --full
node benchmarks/optimization-profile.mjs
```

By default, `run-all.mjs` rewrites `benchmarks/REPORT.md` and `benchmarks/results/latest.json`. For verification runs that must preserve the checked-in report, pass a separate destination such as `node benchmarks/run-all.mjs --quick --output-dir ./tmp/benchmark-results`; remove that directory afterward. Results depend on the host and filesystem; compare runs using the same runtime, seed, mode, and machine.

## Module map

- `src/engine/` — `AegisEngine`, coordinated checkpoints, CDC mirroring, component ownership, and protocol lifecycle.
- `src/storage/` — LSM storage, WAL/SSTable formats, compaction, and MVCC.
- `src/btree/` — optional page-backed B+Tree and buffer pool.
- `src/tsdb/` — compression, label indexes, blocks, analytics, and TSDB facade.
- `src/search/` — text analysis and persistent BM25 indexing.
- `src/graph/` — property graph storage, traversal, algorithms, and pattern queries.
- `src/vector/` — HNSW approximate nearest-neighbor indexing and distance metrics.
- `src/geo/` — geohashing and geospatial RTree queries.
- `src/columnar/` — typed encodings and compressed column file readers/writers.
- `src/cdc/` — persistent change log, consumer offsets, and materialized views.
- `src/query/` — SQL/PromQL parsers, planners, optimizers, and executors.
- `src/security/` — RBAC, session tokens, audit chains, and envelope encryption.
- `src/ops/` — verified full/incremental backups, staged restore, and retention pruning.
- `src/raft/` — Raft, deterministic simulation, linearizability, hashing, and Multi-Raft.
- `src/server/` — RESP codec/server, HTTP server, and dashboard.
- `src/rpc/` — framed binary protocol, pooled client, and multiplexed server.
- `src/cli/` — interactive REPL and administration commands.
- `tests/` — unit, property, integration, crash, chaos, audit, and benchmark tests using `node:test`.
- `benchmarks/` — reproducible YCSB, TSDB, Raft, and optimization workloads.
- `examples/game-backend/` — persistent players, atomic trades, social graph, telemetry, HTTP service, and deterministic load simulation.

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
- [Interactive showcase](docs/showcase.html) — offline bilingual browser overview with benchmark charts and copyable quick-start commands.
- [Quick start (中文入门)](START_HERE.md) — plain-language guide for `AegisDB-Start.bat`, TLS/auth, and crash testing.
- [Game backend example](examples/game-backend/README.md) — HTTP API, embedded service, conservation checks, and load simulator.
