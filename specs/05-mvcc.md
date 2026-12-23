# Task 05: MVCC Snapshot Isolation & Transaction Manager (`src/storage/mvcc.mjs`)

Read `ARCHITECTURE.md`, `src/storage/memtable.mjs`, and `src/storage/versionset.mjs` first.

Implement a complete MVCC Snapshot Isolation & Transaction Manager in `src/storage/mvcc.mjs`:

## Requirements
- **SnapshotRegistry**:
  - Allocates monotonically increasing sequence numbers / timestamps.
  - Tracks live snapshots with refcounts; exposes `oldestActiveSnapshot()` so compaction never GCs needed versions.
- **Wait-For Graph & Deadlock Detector**:
  - Tracks directed edges `txA -> txB` when `txA` waits for a lock held by `txB`.
  - Runs DFS cycle detection on lock wait insertion and aborts the youngest/chosen victim transaction with a typed `DeadlockError` containing the cycle path.
- **LockManager (for pessimistic 2PL mode)**:
  - Per-key exclusive locks with async wait queues, FIFO wakeups, per-lock timeout (`LockTimeoutError`), and clean release on commit/abort.
- **TransactionManager**:
  - Supports both **Optimistic Concurrency Control (OCC)** (snapshot read set + write-write / read-write validation at commit with `WriteConflictError`) and **Pessimistic Concurrency Control (2PL)** (lock-on-write / `getForUpdate` + deadlock detection).
  - Isolation modes: `SNAPSHOT_ISOLATION` (prevents dirty read, non-repeatable read, phantom read via snapshot; rejects write-write conflicts) and `SERIALIZABLE` (SSI-style validation rejecting write-skew anomalies!).
  - Full read-your-own-writes buffering via per-transaction `WriteBatch` (puts, deletes, rollback to `savepoint(name)` / `rollbackTo(name)`).
  - Clean two-phase commit hook (`prepare` / `commit` / `rollback`) so higher layers (Raft/2PC) can integrate seamlessly.
  - Metrics: `txStarted`, `txCommitted`, `txAborted`, `conflicts`, `deadlocksDetected`, `lockTimeouts`, `activeTransactions`.
- `tests/mvcc.test.mjs`:
  - Read-your-own-writes, savepoints & partial rollback, atomic commit visibility.
  - Dirty read, non-repeatable read, and phantom prevention checks.
  - Concurrent write-write conflict detection under OCC and lock serialization under Pessimistic 2PL.
  - Classic **write-skew** anomaly test: allowed under `SNAPSHOT_ISOLATION` vs rejected under `SERIALIZABLE`.
  - Classic 2-tx and 3-tx deadlock cycle detection verifying victim abort and survivor commit without hanging.
  - Randomized concurrent bank-account transfer invariant test (100+ transactions, sum of balances strictly conserved).

Run `node --test tests/mvcc.test.mjs` and ensure exit code 0.
