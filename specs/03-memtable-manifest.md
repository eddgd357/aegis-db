# Task 03: MemTable, Flush Pipeline, Manifest & VersionSet (`src/storage/`)

Read `ARCHITECTURE.md`, `src/storage/skiplist.mjs`, `src/storage/wal.mjs`, and `src/storage/sstable.mjs` first.

Implement:
1. `src/storage/memtable.mjs`:
   - `MemTable` backed by `SkipList` using internal key comparator `(userKey ASC, seq DESC, valueType DESC)`.
   - Methods: `put(seq, key, value)`, `delete(seq, key)`, `get(key, snapshotSeq)` (returns `{ found: true, type: 'put'|'delete', value, seq }` or `{ found: false }`), `approximateMemoryUsage()`, `shouldFlush()`, `entries()`, `range(startKey, endKey)`, `ref()`/`unref()` lifecycle tracking, `id`, `walPath`.
   - `MemTableManager` managing one active MemTable and a queue of immutable MemTables waiting to flush, ensuring reads check active -> immutable (newest to oldest).

2. `src/storage/manifest.mjs` and `src/storage/versionset.mjs`:
   - `VersionEdit`: serializable delta encoding `addFiles` (`{ level, fileNumber, fileSize, minKey, maxKey, minSeq, maxSeq, entryCount, tombstoneCount }`), `deleteFiles` (`{ level, fileNumber }`), `lastSequence`, `nextFileNumber`, `logNumber`, `prevLogNumber`, `compactPointers`.
   - `ManifestLog`: CRC32C-framed append-only manifest writer/reader (reusing `WALWriter`/`WALReader` framing) with snapshot compaction (`MANIFEST-XXXXXX` + atomic `CURRENT` file pointer swap via temp file + rename).
   - `Version` & `VersionSet`: immutable point-in-time snapshots of SSTable files per level (`L0..L6`), ref-counted so active readers keep SSTables alive until safe GC, `logAndApply(edit)` persisting to manifest before publishing the new `Version`, `getOverlappingFiles(level, minKey, maxKey)`, `levelSize(level)`, `totalFiles()`, and `recover()` rebuilding exact state from `CURRENT` + `MANIFEST`.

3. `src/storage/flush.mjs`:
   - `FlushManager`: flushes an immutable `MemTable` to an L0 `SSTable`, builds Bloom/Index/Meta blocks, records a `VersionEdit` in `VersionSet`, updates `logNumber`, and cleans up obsolete WAL files once no active version references them.
   - Safe single-flight + retry handling, metrics (`flushesCompleted`, `bytesFlushed`, `lastFlushDurationMs`, `failures`).

4. `tests/memtable-manifest.test.mjs`:
   - Internal key ordering and snapshot visibility (`seq` shadowing, tombstones hiding older puts).
   - Multi-MemTable read precedence (active vs multiple immutables).
   - `VersionEdit` serialization roundtrip, `VersionSet.logAndApply`, `CURRENT` atomic swap, full crash recovery from disk across 30+ edits.
   - Simulated interrupted flush (orphan `.sst` not in manifest is ignored; partial manifest tail truncated gracefully).
   - End-to-end MemTable -> FlushManager -> L0 SSTable -> VersionSet -> point/range read verification.

Run `node --test tests/memtable-manifest.test.mjs` and ensure exit code 0.
