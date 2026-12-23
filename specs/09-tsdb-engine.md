# Task 09: TSDB Head Chunk, Time-Partitioned Blocks, Retention & Downsampling (`src/tsdb/tsdb.mjs`)

Read `ARCHITECTURE.md`, `src/tsdb/compression.mjs`, `src/tsdb/index.mjs`, and `src/storage/crc32.mjs` first.

Implement the full time-series storage engine in `src/tsdb/tsdb.mjs` (plus `src/tsdb/block.mjs` for persistent blocks):

## Requirements
- **HeadBlock (in-memory active window)**:
  - Accepts out-of-order samples within configurable window, handles duplicate timestamps (`keep-last` policy), appends to active `GorillaChunkEncoder` per series, and writes to a lightweight TSDB WAL for crash durability.
  - Exposes `append(labels, timestamp, value)`, `appendBatch(samples)`, `queryRange(matchers, startTs, endTs)`, `queryInstant(matchers, ts, lookbackMs)`.
- **Persistent Time-Partitioned Block (`src/tsdb/block.mjs`)**:
  - Immutable disk directory per block (`block-<ulid-or-id>/`) containing:
    - `meta.json`: `{ id, minTime, maxTime, numSeries, numSamples, compactionLevel, resolutionMs, createdAt, parents }`
    - `chunks.bin`: packed Gorilla chunks with CRC32C checksums
    - `index.bin`: serialized inverted label index + series chunk table offsets
  - Atomic creation via temp directory + fsync + rename.
- **Compaction, Retention & Downsampling**:
  - Flush Head window to a Level-0 persistent block when span >= `blockDurationMs` or sample limit hit.
  - Merge overlapping/adjacent small blocks into larger blocks (exponential compaction levels), purging tombstoned/deleted series.
  - **Retention policy**: drop blocks whose `maxTime < now - retentionMs`.
  - **Downsampling / Rollups**: configurable retention tiers (e.g., raw -> 1m avg/min/max/sum/count -> 1h rollups) stored as separate series or rollup blocks with explicit resolution metadata.
- **TSDB Facade (`src/tsdb/tsdb.mjs`)**:
  - `open(dir, opts)`, `ingest(metric, labels, ts, value)`, `ingestBatch(records)`, `query(matchers, startTs, endTs, opts)`, `queryLatest(matchers, opts)`, `deleteSeries(matchers, startTs, endTs)`, `flush()`, `compact()`, `applyRetention(nowMs)`, `downsample(rule)`, `stats()`, `close()`.
  - Re-open recovery: loads persisted blocks + replays head WAL cleanly.
- `tests/tsdb-engine.test.mjs`:
  - High-volume ingest (20,000+ samples across 200 series), out-of-order inserts, duplicate handling.
  - Flush -> reopen -> query equivalence against raw oracle.
  - Multi-block compaction, series deletion + tombstone GC, retention expiry dropping old blocks.
  - Downsampling rollup verification (exact min/max/sum/count/avg accuracy).
  - Simulated crash (unclosed head) WAL replay recovery test.

Run `node --test tests/tsdb-engine.test.mjs` and ensure exit code 0.
