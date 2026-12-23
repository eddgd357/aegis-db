# Task 04: Leveled Compaction Engine (`src/storage/compaction.mjs`)

Read `ARCHITECTURE.md`, `src/storage/sstable.mjs`, `src/storage/versionset.mjs`, and `src/storage/manifest.mjs` first.

Implement a production-grade leveled compaction engine (RocksDB-style `L0 -> L1 -> ... -> L6`) in `src/storage/compaction.mjs`:

## Requirements
- Configurable compaction policy: `numLevels` (7), `l0FileTrigger` (4), `l1MaxBytes` (default configurable, e.g. small in tests like 64 KiB, larger in prod like 64 MiB), `levelMultiplier` (10), `targetFileSizeBase`, `maxCompactionBytes`.
- **Compaction Picker** (`pickCompaction(version)`):
  - Compute per-level compaction scores: `L0 = fileCount / l0FileTrigger`, `Li = totalBytes / levelMaxBytes(i)`.
  - Pick highest-scoring level >= 1.0 (prioritizing L0 if congested).
  - For L0, gather all overlapping L0 files and compute combined `[minKey, maxKey]`; for `Li`, use round-robin `compactPointer[i]` to select next file(s) and expand trivial overlaps cleanly.
  - Gather all overlapping files in `L(i+1)`.
  - Detect **trivial move** optimization (single file in `Li`, zero overlaps in `L(i+1)`, and minimal grandparent overlap) — move metadata in `VersionEdit` without rewriting bytes!
- **K-Way Merge Iterator** (`MergeIterator`):
  - Min-heap backed merge over arbitrary sorted SSTable iterators (plus live `MemTable` iterators for unified scans).
  - Strictly deduplicates internal keys ordered by `(userKey ASC, seq DESC, type DESC)`.
- **Compaction Executor** (`runCompaction(job)`):
  - Respect active snapshot sequence numbers (`oldestSnapshotSeq`): keep older versions visible to live snapshots; only drop shadowed versions and bottommost tombstones (`DELETE` when no file in higher levels can contain the key and `seq < oldestSnapshotSeq`).
  - Split output SSTables at `targetFileSize(outLevel)` and avoid crossing large grandparent overlap boundaries.
  - Atomically commit via `VersionSet.logAndApply(edit)` and safely delete unreferenced obsolete SSTable files (respecting active `Version` refcounts).
  - Track rich metrics: `compactionsCompleted`, `trivialMoves`, `bytesRead`, `bytesWritten`, `writeAmplification` (`bytesWritten / logicalBytesFlushed`), `tombstonesDropped`, `versionsDropped`, `durationMs`.
- `tests/compaction.test.mjs`:
  - Trigger L0 -> L1 and multi-level L1 -> L2 -> L3 compactions with small thresholds.
  - Verify trivial move fires when no overlap exists.
  - Verify snapshot preservation: live snapshot at `seq=5` still reads overwritten/deleted values after compaction; after releasing snapshot and compacting to bottommost level, tombstones and stale versions are garbage-collected.
  - Differential test against a reference `Map` across thousands of random puts/overwrites/deletes across 3+ levels of compaction.
  - Verify write-amplification stats, SSTable checksums after compaction, and zero orphaned SSTable files after unref.

Run `node --test tests/compaction.test.mjs` and ensure exit code 0.
