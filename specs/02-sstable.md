# Task 02: SSTable Binary Format & Block Reader/Writer (`src/storage/sstable.mjs`)

Read `ARCHITECTURE.md`, `src/storage/crc32.mjs`, `src/storage/bloom.mjs`, and `package.json` first.

Implement a complete immutable SSTable (Sorted String Table) binary format in `src/storage/sstable.mjs`:

## Requirements
- Binary layout:
  - Sequence of **Data Blocks** (default target 4 KiB) with key **prefix compression** and **restart points** every `restartInterval` entries (default 16) for binary search within each block.
  - Each block ends with trailer: 1-byte compression type (`0=NONE`, `1=RLE/DEFLATE-optional` via `node:zlib` when beneficial) + 4-byte masked CRC32C checksum.
  - **Filter Block**: serialized `BloomFilter` built over all user keys in the SSTable (for point lookup pruning).
  - **Meta/Properties Block**: JSON or binary metadata (`minKey`, `maxKey`, `entryCount`, `minSeq`, `maxSeq`, `rawSize`, `compressedSize`, `tombstoneCount`, `createdAt`, `level`).
  - **Index Block**: separator keys mapped to `{ offset, size }` block handles, binary-searchable.
  - **Footer** (fixed 48 bytes): handles for index/filter/meta blocks + magic number (`0xAE615DB1557AB1E0n` or 8-byte ASCII/hex magic).
- Key format helper supporting internal keys `(userKey, seq, type)` where `type` is `PUT=1` or `DELETE=0`, ordered by `userKey ASC, seq DESC, type DESC`.
- `SSTableBuilder`: `add(key, value)`, `finish()` (atomic write + fsync + return metadata), `estimatedSize`. Enforce strictly sorted key insertion.
- `SSTableReader`:
  - `open(filePath, { blockCache })`, `get(key)` (checks min/max bounds, Bloom filter, index binary search, block cache, in-block restart binary search), `newIterator()`, `range(startKey, endKey)`, `verifyChecksum()` (validates every block & footer), `close()`.
  - Built-in lightweight LRU `BlockCache` (exported as well) with byte capacity accounting, hit/miss stats, and eviction.
- `tests/sstable.test.mjs`:
  - Write & read 10,000 sorted keys (including shared long prefixes and random binary blobs).
  - Point lookups (existing, missing, before min, after max), verifying Bloom filter skips disk/block reads for non-existent keys.
  - Full scan and bounded range scan equivalence check against source sorted array.
  - Corrupt data block byte, corrupt filter block, corrupt footer magic -> verify checksum errors are raised cleanly.
  - Unsorted insertion rejection, block cache hit rate verification, internal MVCC key lookup (finding newest version <= snapshot seq).
  - Verify all temp files are cleaned up after tests.

Run `node --test tests/sstable.test.mjs` and ensure exit code 0.
