# AegisDB Technical Whitepaper

AegisDB is an embeddable database engineering suite for Node.js 24. It combines a versioned log-structured key/value store, a label-indexed time-series database, SQL and PromQL execution, deterministic Raft simulation, persistent auxiliary indexes, and local HTTP/RESP/binary-RPC interfaces. All implementation modules use ECMAScript modules and JSDoc types and depend only on `node:*` built-ins.

The current package version is `0.1.0`. This document describes behavior in the checked-in source; it is not a compatibility promise for other databases.

## Design goals

1. **Deterministic correctness.** Sequence-numbered MVCC reads, checksum-protected durable formats, atomic file publication, and seeded virtual-time consensus tests make failures reproducible.
2. **Two workload-specific engines.** The LSM engine optimizes ordered binary keys and point/range access. The TSDB engine optimizes append-heavy samples, label selection, and time-partitioned scans. They share no implicit storage format or transaction boundary.
3. **Inspectability.** WALs, SSTables, manifests, persistent chunks, plans, traces, and metrics are available through public modules and the CLI. [Internals](INTERNALS.md) gives byte-level layouts.
4. **Explicit durability and ownership.** Callers open and close stores and servers. `syncOnWrite`, flush-on-close, and background scheduling are configuration choices rather than hidden global services.
5. **Zero-dependency operability.** HTTP, SSE, Prometheus text, RESP2/RESP3, SQL/PromQL, compression, CRCs, and the dashboard are implemented with Node.js built-ins.

## Dual-engine architecture

```mermaid
flowchart TB
  APP[Application / CLI] --> KV[LSMStore]
  APP --> TS[TSDB]
  HTTP[HTTPServer] --> KV
  HTTP --> TS
  RESP[RESPServer] --> KV
  SQL[QueryExecutor] --> KV
  PROM[PromQLExecutor] --> TS

  KV --> WAL[Framed WAL]
  KV --> MEM[Active + immutable MemTables]
  MEM --> FLUSH[FlushManager]
  FLUSH --> SST[L0 SSTables]
  SST --> COMP[Leveled Compaction]
  COMP --> LEVELS[L1-L6 SSTables]
  KV --> VER[VersionSet + ManifestLog]
  VER --> SST
  KV --> TX[MVCC TransactionManager]

  TS --> TWAL[head.wal]
  TS --> HEAD[HeadBlock]
  HEAD --> PB[PersistentBlock]
  PB --> CHUNKS[Gorilla chunks.bin]
  PB --> INDEX[Inverted index.bin]
  TS --> TOMB[tombstones.json]
  TS --> ROLL[Retention + downsampling]
```

### Unified ownership and auxiliary models

`AegisEngine` composes the two storage engines with optional B+Tree and CDC, BM25 search, property graphs, HNSW vectors, geospatial RTrees, typed column files, RBAC, and envelope encryption. It also owns HTTP, RESP, and binary-RPC servers. Close stops protocol ingress before flushing and closing components, waits for queued checkpoints, and attempts every cleanup even when one close fails. LSM close drains direct writes and transaction commits that were already queued before closing its WAL. Failed startup closes components already acquired.

Engine checkpoints contain the LSM checkpoint, flushed TSDB files, enabled auxiliary snapshots, optional B+Tree/CDC state, and column files. The CDC copy is bounded by the completed LSM checkpoint sequence, so mirrored changes cannot outrun the captured store; direct CDC events remain available and consumer offsets are capped at the copied high-water mark. The separate `src/ops/backup.mjs` format adds full/incremental chains, per-file SHA-256 and CRC32C verification, optional per-payload AES-256-GCM encryption, atomic staging, exact ordered restore, and retention pruning. These formats have different scopes: an engine checkpoint reopens through `AegisEngine`, while a backup restore returns independent `lsmDir` and `tsdbDir` paths.

### LSM path

`LSMStore` serializes writes through a WAL and applies them to a SkipList-backed `MemTable`. Each batch has one commit sequence. Concurrent durable batches can share one group fsync; a group write or synchronization failure rejects every caller and truncates the WAL back to its original prefix. Internal keys sort by user bytes ascending, sequence descending, then type descending, so the first entry at or below a snapshot is its visible version. Full batches use one sequence for all final operations; a `WriteBatch` first collapses repeated keys in deterministic byte order. Recovery applies bounded WAL file/record reads and derives a flushed-sequence watermark from SSTable metadata, preventing stale segments from resurrecting values already superseded on disk. A directory-lock release failure retains lock ownership so store close can be retried safely.

A size threshold or WAL rotation threshold freezes the active table. `FlushManager` writes internal-key SSTables into L0 and publishes a `VersionEdit`. `VersionSet` supplies referenced immutable views; readers and compactions retain their views while obsolete readers and files are reclaimed later. Bloom filters reject impossible point reads, prefix-compressed blocks reduce storage, and an LRU `BlockCache` reuses decoded data blocks.

Compaction merges L0 into deeper levels using size scores and overlap expansion. Versions newer than the oldest active snapshot are retained. One visible version at the oldest snapshot is retained; older versions are dropped. A deletion can be discarded only when it is older than that snapshot and no higher-level overlap can resurrect an older value. Full compaction additionally rewrites L6 to collect versions retained by an earlier snapshot.

### TSDB path

`TSDB.ingest()` adds `__name__` to normalized labels and appends `{ type: 'append' }` records to `head.wal` before exposing samples in `HeadBlock`. Identical series/timestamp pairs replace the previous value. The head enforces the configured out-of-order window and flushes on sample count or time span. Persistent blocks contain sorted Gorilla chunks, a checksummed inverted-index/chunk table, and JSON metadata. WAL reset normally succeeds before the block becomes visible. If reset fails after truncation but before reopening the WAL, the durable block is published and the head is cleared before the error is reported, preventing a later retry from duplicating samples.

Exact, negative, regex, and negative-regex label matchers resolve to sorted `PostingList` IDs. Small lists use arrays; lists above 4096 entries use growable bitmap words and can compact back to arrays. Queries merge head and persistent samples, apply tombstones, select a resolution, and return canonical-series order. Retention removes whole expired blocks. Downsampling creates `avg`, `min`, `max`, `sum`, and `count` rollup series marked with `__rollup__`. Compaction waits for every parent removal, retains failed parents for retry, and preserves valid replacements through reopen even when cleanup reports an error.

## MVCC and SSI-style isolation

`SnapshotRegistry` issues nonnegative safe-integer sequences. A `Snapshot` pins one sequence until all references are released. Reads select the newest committed version at or below that sequence, while compaction uses the oldest active snapshot as its retention floor.

`TransactionManager` supports two isolation names and two concurrency modes:

| Setting | Behavior |
|---|---|
| `SNAPSHOT_ISOLATION` | Stable snapshot reads, read-your-own-writes, and first-committer-wins write/write validation. |
| `SERIALIZABLE` | Adds optimistic read/write revalidation and range-phantom validation before commit. |
| `OCC` | Buffer writes, then validate at prepare/commit. |
| `PESSIMISTIC` | Acquire per-key locks for writes and `getForUpdate()`, with FIFO waiters, wait-for-cycle detection, and lock timeouts. |

The serializable mode is SSI-style: it retains snapshots and detects conflicts at commit rather than claiming a lock-based predicate implementation. For every point read it remembers the observed version sequence; a later version makes commit fail with `WriteConflictError` and `reason: 'read-write'`. Every range read records its bounds and inclusivity; a version newer than the snapshot inside those bounds produces `reason: 'phantom-read-write'`. Writes check their snapshot—or their lock-acquisition sequence in pessimistic mode—for write/write conflicts.

Pessimistic transactions use a wait-for graph. Cycles raise `DeadlockError` and abort the selected victim; finite waits can raise `LockTimeoutError`. Savepoints roll back only buffered operations. `prepare()` performs validation and optional store hooks without committing. A successful commit returns the commit sequence, or the snapshot sequence for a read-only transaction.

SQL statements executed directly by `QueryExecutor` are storage batches, not implicit multi-statement serializable transactions. Applications needing transaction scope should use `LSMStore.beginTransaction()` explicitly. Multi-Raft transactions use the separate Percolator protocol below.

## Raft and deterministic chaos methodology

`RaftNode` implements follower/candidate/leader transitions, optional pre-vote, current-term-only leader commits, pipelined bounded appends, conflict-directed repair, log snapshots, chunked `InstallSnapshot`, and ReadIndex quorum confirmation. Durable state is supplied through `persistedState` and a `persist` callback; the node itself does not choose a filesystem or socket implementation.

`RaftSimulator` replaces wall time with a virtual-time min-heap. Events with equal timestamps use insertion sequence as a tie-breaker. `Mulberry32` drives latency and fault choices. Given the same seed, initial state, and API calls, the event trace is reproducible.

```mermaid
sequenceDiagram
  participant C as Client test
  participant S as RaftSimulator
  participant N as FaultInjectingNetwork
  participant R as RaftNode quorum
  C->>S: submit operation at virtual time
  S->>N: leader AppendEntries
  N-->>N: latency / drop / duplicate / reorder / directed block
  N->>R: scheduled RPC delivery
  R-->>S: votes and append acknowledgements
  S->>S: apply commits; capture history and witnesses
  S->>S: verify safety after every event
  C->>S: waitForCommit / verifySafety
```

After every event, `verifySafety()` checks election safety, log matching, state-machine safety, and leader completeness. Crashes discard volatile node state but retain injected persisted state; restarts reconstruct nodes and state machines. Partitions are directed link sets, allowing asymmetric failures. `linearizability.mjs` separately searches sequential histories with real-time precedence, optional per-key partitioning, custom state specifications, and a bounded search budget. `detectStaleReads()` and `checkStrictSerializability()` add real-time read witnesses, while `historyToASCII()` and `historyToSVG()` render timelines.

## Multi-Raft Percolator 2PC

`MultiRaftCluster` routes keys by a 32-bit consistent-hash space into independent `MultiRaftShard` groups. Each shard has its own Raft simulator and replicated `MVCCStateMachine`. A `TimestampOracle` allocates strictly increasing start and commit timestamps.

A `PercolatorTransaction` buffers mutations and reads at `startTs`. Commit proceeds as follows:

1. Sort keys with the primary first. Prewrite every key through its owning Raft group. A prewrite fails on another lock or a commit newer than `startTs`; the coordinator rolls back all mutation keys.
2. Allocate `commitTs` and commit the primary. Its replicated write record is the transaction's atomic decision point.
3. Commit secondaries using the primary's `commitTs`. Once primary commit succeeds, the transaction is committed even if secondary work is deferred or interrupted.

`crashAfterPrimaryCommit` and `asyncSecondaryCommit` exercise that boundary. `recoverTransaction(primaryKey, startTs)` reads the primary's replicated write record: a commit record rolls matching locks forward with the same commit timestamp; otherwise locks roll back. Commit and rollback handlers are idempotent where the stored decision permits it. This preserves snapshot reads and recoverability without relying on coordinator memory.

Shard splitting quiesces a shard, snapshots the canonical state machine, partitions keys at a hash boundary, and creates a new independent Raft group. Rebalancing similarly reconstructs a shard on a new preference list.

## Query architecture

SQL passes through `SqlLexer` and `SqlParser`, `LogicalPlanner`, fixed-point `RuleBasedOptimizer`, histogram-guided `CardinalityEstimator`, and `CostBasedOptimizer`. `QueryExecutor` can also execute the AST directly against ordered SQL records in `LSMStore`. Columnar `ColumnBatch` objects separate values, null masks, and selection vectors. Operators cover scans, filters, projection, joins, sorting/TopN, limits, set operations, aggregates, and windows. A per-store mutation queue keeps constraint validation and each schema, row, or index write atomic across executor instances; a rejected mutation does not block later work. SQL `NULL` follows three-valued boolean and comparison behavior. Integer literals beyond the safe-double range retain bigint arithmetic through evaluation and aggregation; lossy casts and mixed bigint/fractional arithmetic fail with structured query errors. Parsers and stored-value validation bound nesting and reject cyclic inputs, while per-execution parameter state isolates concurrent unnumbered parameters.

PromQL has an independent parser and evaluator. Selectors resolve through the TSDB inverted index; instant selectors use lookback, range selectors collect samples, and subqueries evaluate vectors over time. Aggregations, binary operators, `on`/`ignoring`, `group_left`/`group_right`, rate functions, histogram quantiles, and scalar/vector conversions produce Prometheus-shaped result objects with timestamps in seconds. Function arities are checked explicitly, overflowing numeric literals are rejected, and aggregate means and interpolated quantiles avoid overflow across opposite finite extremes. TSDB ingestion and query timestamps use milliseconds. Range and subquery evaluation rejects steps that cannot advance at large timestamps rather than looping indefinitely.

## Measured benchmark highlights

The following is the checked-in **quick**, single-machine report generated on 2026-12-24 with Node.js `v24.18.0`, Windows/x64, and deterministic seed `714261`. It is a point-in-time result, not an SLA. Latencies are milliseconds and write amplification/cache hit rates are fractions.

| Workload | Ops/sec | P99 | Write amplification | Cache hit |
|---|---:|---:|---:|---:|
| YCSB A, update-heavy | 37,184.397 | 0.102 | 1.416 | 1.000 |
| YCSB B, read-mostly | 61,667.489 | 0.135 | 2.516 | 0.985 |
| YCSB C, read-only | 114,547.537 | 0.021 | 1.000 | 0.990 |
| YCSB D, read-latest | 81,353.726 | 0.087 | 2.674 | 0.986 |
| YCSB E, short scans | 18,543.931 | 0.277 | 2.668 | 0.990 |
| YCSB F, read-modify-write | 21,435.768 | 0.185 | 2.176 | 0.974 |

The TSDB run ingested 384 samples (6 series × 64) at 61,041.521 samples/sec. Gorilla used 8.487 bytes/sample (1.885× raw/compressed). Instant-query P99 was 1.323 ms and range-aggregation P99 was 6.047 ms. Clean and faulty Raft scenarios each committed 20/20 operations at 104.167 virtual commits/sec; faulty-network wall throughput was 2,516.135 commits/sec with P99 virtual commit latency of 13 ms. The preceding run recorded 45,078.359 samples/sec, 1.206 ms instant-query P99, 6.308 ms range-aggregation P99, and 443.932 faulty-network wall commits/sec. An earlier run recorded 56,235.721 samples/sec, 1.194 ms instant-query P99, 6.052 ms range-aggregation P99, and 430.866 faulty-network wall commits/sec. Another run recorded 50,469.869 samples/sec, 1.314 ms instant-query P99, 6.291 ms range-aggregation P99, and 434.929 faulty-network wall commits/sec. A run from 2026-12-20 recorded 35,657.576 samples/sec, 1.468 ms instant-query P99, 8.290 ms range-aggregation P99, and 379.099 faulty-network wall commits/sec. See [the full benchmark report](../benchmarks/REPORT.md), machine-local comparison history in [the optimization log](OPTIMIZATION_LOG.md), and reproducible commands in [Operations](OPERATIONS.md#tests-and-benchmarks).

## Design trade-offs and limits

- **Write durability versus latency.** `syncOnWrite: true` fsyncs before exposure; disabling it reduces syscall cost but allows recent OS-buffered writes to be lost on a machine crash. LSM defaults to `false`; TSDB defaults to `true`.
- **Read amplification versus write amplification.** More L0 files can delay ingestion stalls but increase point/range work. Lower `l0FileTrigger` compacts sooner at higher rewrite cost. Deeper levels improve lookup locality at the cost of background I/O and space during rewrites.
- **Memory versus disk reads.** `BlockCache` stores decoded blocks and is charged by uncompressed block byte length. Larger caches reduce reads but increase heap pressure. Reverse LSM scans materialize the selected result before reversing it.
- **Version retention versus snapshot age.** Long-lived snapshots preserve repeatable reads but pin SSTables and old MVCC versions, delaying reclamation. Release snapshots and close transactions promptly.
- **Compression versus CPU and ceilings.** Deflate is used only when smaller; inflated SSTable blocks are capped at 64 MiB. WAL recovery defaults to a 256 MiB file limit and 64 MiB logical-record limit and reads accepted files into memory.
- **Regex flexibility versus resource safety.** TSDB regexes are anchored, length-limited, cached, and conservatively reject backreferences and unsafe repeated groups. SQL `LIKE` and RESP glob matching use linear wildcard algorithms instead of backtracking regexes.
- **Simulation fidelity.** Simulator messages and snapshots are trusted in-process values, not authenticated network traffic. Linearizability search is exponential in adversarial histories and bounded by `maxSteps`; budget exhaustion is reported as a non-linearizable result with an explicit reason.
- **Backup scope.** `LSMStore.checkpoint()` is an LSM checkpoint. `AegisEngine.checkpoint()` adds the enabled unified components, while `src/ops/backup.mjs` provides verified full/incremental LSM+TSDB chains and staged restore. RESP values are ordinary LSM records and are included in each LSM capture.
- **Interface scope.** RESP supports the commands listed in the API reference, not all Redis features. Its MULTI/EXEC queues commands and returns per-command results; it does not provide rollback or cross-command isolation. Binary RPC provides the documented KV/batch/scan/ping/stats/auth operations and custom handlers rather than a general remote SQL interface. Optional RBAC sessions are enforced across local, HTTP, RESP, and RPC facades; network transport protection remains necessary outside a trusted local environment.

Further hardening details and resolved findings are recorded in the [audit report](AUDIT_REPORT.md).
