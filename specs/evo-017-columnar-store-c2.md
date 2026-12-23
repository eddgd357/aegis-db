# Evolution Task: Columnar Analytics Store (Cycle 2)

Read `ARCHITECTURE.md`, `src/storage/crc32.mjs`, and `src/query/executor.mjs`.

Implement a lightweight Parquet-inspired columnar format in `src/columnar/`:
- `src/columnar/encodings.mjs`: dictionary encoding, Run-Length Encoding (RLE), delta-binary bit packing for integers, null validity bitmaps, and roundtrip codecs for `int32`, `float64`, `string`, and `bool`.
- `src/columnar/column-file.mjs`: row-group writer/reader with per-column **zone maps** (min/max/nullCount/distinctEstimate), optional Bloom filter, CRC32C page checksums, predicate pushdown row-group skipping, and late materialization scans.
- `tests/columnar.test.mjs`: roundtrip tests across skewed, sparse, constant, and random data; verify compression ratios, row-group pruning skips irrelevant groups, and corrupted page checksum rejection.

Run `node --test tests/columnar.test.mjs` until exit code 0.