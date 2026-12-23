# Task Spec: Storage Primitives (`crc32`, `skiplist`, `bloom`)

Read `ARCHITECTURE.md` and `package.json` first. Implement production-grade, zero-dependency Node.js 24 ESM modules with comprehensive JSDoc annotations:

1. `src/storage/crc32.mjs`
   - Fast lookup-table implementations of both CRC32-IEEE and CRC32C (Castagnoli, preferred for WAL/SSTable frames).
   - Functions: `crc32(buf, seed)`, `crc32c(buf, seed)`, `createCrc32cHasher()` (incremental `update(chunk)` + `digest()` + `reset()`), `maskCrc(crc)` and `unmaskCrc(masked)` (LevelDB/RocksDB-compatible masking).
   - Accept `Uint8Array` / `Buffer` / `string` (UTF-8 encoded). Validate inputs cleanly.

2. `src/storage/skiplist.mjs`
   - Probabilistic ordered `SkipList` with configurable `maxLevel` (default 16), `probability` (default 0.25), optional custom `comparator`, and optional seeded PRNG function `random` for deterministic tests.
   - Operations: `set(key, value)`, `get(key)`, `has(key)`, `delete(key)`, `clear()`, `size` getter, `min()`, `max()`, `seek(key)` (first entry >= key), `range(startKey, endKey, { inclusiveStart, inclusiveEnd })`, `entries()`, `keys()`, `values()`, `[Symbol.iterator]()`.
   - Maintain approximate `byteSize` tracking for MemTable flushing thresholds.
   - Support Buffer/Uint8Array keys with lexicographic default comparison when using `Buffer.compare` or generic ordered comparison.

3. `src/storage/bloom.mjs`
   - Cache-friendly `BloomFilter` with optimal `m` (bits) and `k` (hash functions) computed from `expectedItems` and `falsePositiveRate`.
   - Uses Kirsch-Mitzenmacher double hashing backed by two independent 32-bit hashes (e.g. MurmurHash3/FNV-1a + CRC32C).
   - Methods: `add(key)`, `mightContain(key)`, `estimatedFillRatio()`, `estimatedFalsePositiveRate()`, `serialize()` (compact binary header + bitset + CRC32C checksum), static `deserialize(buf)`, static `build(keys, falsePositiveRate)`.
   - Include `PrefixBloomFilter` or helper supporting `addMany` and strict checksum validation on deserialize.

4. `tests/storage-primitives.test.mjs`
   - Comprehensive `node:test` + `node:assert/strict` suite covering:
     - Known CRC32 & CRC32C standard test vectors (`"123456789"` -> IEEE `0xCBF43926`, Castagnoli `0xE3069283`), empty input, incremental multi-chunk hashing, mask/unmask roundtrip.
     - SkipList ordering, overwrite, delete, seek, bounded range scans, duplicate/boundary cases, custom comparator, Buffer keys, deterministic seeded behavior, randomized differential test against sorted `Map` over 5,000+ operations.
     - Bloom filter zero false negatives across 10,000 keys, measured false positive rate within reasonable bound of target (e.g., target 1% -> actual < 2.5%), serialize/deserialize roundtrip, corrupted buffer rejection via checksum.

Run `node --test tests/storage-primitives.test.mjs` and ensure all tests pass with exit code 0 before finishing. Print a brief summary of created files and test results.
