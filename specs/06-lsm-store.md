# Task 06: Unified `LSMStore` Facade & Crash-Recovery Fuzz Suite (`src/storage/lsm-store.mjs`)

Read `ARCHITECTURE.md` and all existing files in `src/storage/` (`crc32.mjs`, `skiplist.mjs`, `bloom.mjs`, `wal.mjs`, `sstable.mjs`, `memtable.mjs`, `manifest.mjs`, `versionset.mjs`, `flush.mjs`, `compaction.mjs`, `mvcc.mjs`).

Implement:
1. `src/storage/lsm-store.mjs`:
   - Unified `LSMStore` class combining WAL, MemTableManager, BlockCache, VersionSet, ManifestLog, FlushManager, CompactionEngine, and TransactionManager.
   - Public API:
     - `static async open(dir, options)` (acquires simple advisory dir lock, recovers Manifest + VersionSet + replays uncommitted WAL segments cleanly, initializes background/explicit flush & compaction).
     - `put(key, value, opts)`, `delete(key, opts)`, `get(key, opts)`, `has(key, opts)`, `writeBatch(ops, opts)` (atomic!).
     - `scan(startKey, endKey, opts)` (async/sync merged iterator across active MemTable, immutable MemTables, L0 SSTables, L1..Ln SSTables with tombstone filtering, deduplication, `limit`, `reverse`).
     - `beginTransaction(opts)` (delegates to `TransactionManager` backed by real `LSMStore` reads and atomic `writeBatch` commits).
     - `createSnapshot()` / `releaseSnapshot(snap)`.
     - `flush()`, `compact({ full })`, `stats()` (comprehensive JSON snapshot of memory, WAL, SSTable levels, BlockCache hit rate, flush/compaction/write-amplification, MVCC stats).
     - `checkpoint(destDir)` (consistent point-in-time backup using hardlinks or copies + manifest snapshot).
     - `close()` (flushes or syncs safely, stops background schedulers, releases handles & lockfile).
   - Export all storage errors and key types cleanly from `src/storage/index.mjs`.

2. `tests/lsm-store.test.mjs`:
   - Full lifecycle tests: open, put/get/delete, atomic batch, flush, reopen persistence across multiple restarts.
   - Range scans (forward, reverse, limit, prefix, empty boundaries) across mixed MemTable + L0 + L1 + L2 data.
   - Snapshot isolation during concurrent writes, flushes, and full compactions.
   - Simulated crash recovery: write records with `syncOnWrite: true`, simulate unclosed shutdown (skip `close()`), corrupt/truncate tail of active WAL, reopen and verify every previously synced intact entry matches oracle `Map`.
   - Checkpoint backup + restore into new directory + verify equality.
   - **Seeded fuzz test**: 10,000+ randomized operations (put, overwrite, delete, batch, range scan, snapshot, reopen, flush, compact) comparing every result against an in-memory oracle `Map`.

Run `npm test` across the entire repo and ensure every test passes with exit code 0.
