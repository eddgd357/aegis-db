# Task 01: Write-Ahead Log (WAL) Engine (`src/storage/wal.mjs`)

Read `ARCHITECTURE.md`, `src/storage/crc32.mjs`, and `package.json` first.

Implement a production-grade, crash-safe framed Write-Ahead Log in `src/storage/wal.mjs` modeled after LevelDB/RocksDB record framing:

## Requirements
- Fixed block size (`BLOCK_SIZE = 32768` bytes) with record framing:
  - Header: 4-byte masked CRC32C checksum (covers type + payload), 2-byte little-endian payload length, 1-byte record type (`FULL = 1`, `FIRST = 2`, `MIDDLE = 3`, `LAST = 4`).
  - Handle arbitrary record sizes spanning multiple blocks (`FIRST -> MIDDLE* -> LAST`) and end-of-block zero-padding trailers when fewer than 7 bytes remain.
- `WALWriter`:
  - `open()` (append or create), `append(payload)` (returns `{ offset, blockNumber, bytesWritten }`), `appendBatch(payloads)`, `sync()` (fsync via `FileHandle.sync()`), `rotate(newPath)`, `close()`, `size` getter.
  - Optional `syncOnWrite` mode and `maxFileSize` threshold indicator.
- `WALReader`:
  - Async/sync iteration (`readAll({ strict })`, `[Symbol.asyncIterator]()`), verifying masked CRC32C on every physical fragment.
  - Torn-write detection: if a partial header, truncated payload, bad checksum, or incomplete multi-fragment record occurs at EOF, recover all intact records prior to the corruption, report structured diagnostics (`corruptedOffset`, `droppedFragments`, `recoveredRecords`, `reason`), and support `truncateToValid()` recovery helper.
  - In `strict: true` mode, throw `WALCorruptionError` with offset and details on checksum mismatch or invalid fragment sequence.
- Structured record codec helpers (`encodePut(seq, key, value)`, `encodeDelete(seq, key)`, `encodeBatch(seq, ops)`, `decodeRecord(buf)`) supporting binary `Buffer`/`Uint8Array` keys and values with varint/uint32 length prefixes.
- `tests/wal.test.mjs`:
  - Single-block records, exact block boundary fills (leaving 0, 1..6, 7, 8 bytes remaining).
  - Large multi-block records spanning 5+ blocks.
  - Batch encoding/decoding roundtrip with empty keys/values and binary bytes.
  - Simulated crash / torn writes: truncate tail at 15+ different byte offsets (inside header, inside payload, mid-fragment), flip random payload bytes, verify recovery drops only damaged tail records and `strict` throws.
  - Append after crash recovery + rotation + stress test with 5,000 mixed records verifying byte-for-byte replay.

Run `node --test tests/wal.test.mjs` and ensure exit code 0.
