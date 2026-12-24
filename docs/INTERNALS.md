# AegisDB Internals

This guide is derived from the implementation in `src/`. The tree contains 97 `.mjs` modules across 18 directories: 61 top-level modules and 36 internal modules. Stable facades delegate to `src/query/optimizer/`, `src/query/executor/`, and `src/tsdb/compression/` without changing their public APIs or binary formats. The current full-suite verification is 1223/1223 passing tests with zero failures, cancellation, or skips.

Unless stated otherwise, multibyte integers in storage framing are **little-endian**; TSDB chunk, posting-list, and block-index metadata use **big-endian**. CRC fields contain unsigned 32-bit values. `varint` below means unsigned base-128 LEB128: seven payload bits per byte and bit 7 as the continuation flag. WAL and SSTable varints accept at most ten bytes and require exact JavaScript safe-integer results.

## LSM write-ahead log

Source: `src/storage/wal.mjs`.

### Physical blocks and frames

A WAL is a sequence of 32,768-byte blocks. Every logical record is divided into physical fragments that never cross a block boundary. A block's final one through six bytes are zero-filled when they cannot hold a frame header.

```text
32 KiB block
+0                         +N                              +32768
+---------------------------+---------------------------------+
| crc32c (4) | length (2) | type (1) | fragment payload ...  |
+---------------------------+---------------------------------+

WAL fragment header: 7 bytes
  0..3   masked CRC32C, uint32 LE
  4..5   fragment payload length, uint16 LE
  6      fragment type, uint8
  7..    exactly `length` payload bytes

checksum = maskCrc(crc32c(payload, crc32cByte(type)))
maskCrc(x) = rotateRight(x, 15) + 0xa282ead8 (all uint32)
```

Fragment types are `FULL=1`, `FIRST=2`, `MIDDLE=3`, and `LAST=4`. A short record has one `FULL`; a fragmented record has `FIRST`, zero or more `MIDDLE`, then `LAST`. `WALWriter.append()` returns the first fragment's file offset, block number, and total bytes including any block-trailer padding.

### Logical record payloads

The WAL record type byte is distinct from the SSTable internal-key type byte.

```text
PUT, tag 1
+--------+----------------+------------+-----+--------------+-------+
| 01     | varint(seq)    | varint(kl) | key | varint(vl)   | value |
+--------+----------------+------------+-----+--------------+-------+

DELETE, tag 2
+--------+----------------+------------+-----+
| 02     | varint(seq)    | varint(kl) | key |
+--------+----------------+------------+-----+

BATCH, tag 3
+--------+----------------+--------------+---------------------------------+
| 03     | varint(baseSeq)| varint(count)| count nested operations ...     |
+--------+----------------+--------------+---------------------------------+
Nested PUT:    01 | varint(kl) | key | varint(vl) | value
Nested DELETE: 02 | varint(kl) | key
```

`encodeBatch(baseSeq, operations)` does not serialize per-operation sequence properties; `decodeRecord()` assigns `baseSeq + index` to each nested operation. `LSMStore.writeBatch()` deliberately uses the same commit sequence for every in-memory operation even though the generic WAL decoder exposes per-index sequences. Keys and values use unsigned 32-bit length limits. Decoding rejects trailing bytes, unknown tags, truncation, overlong varints, and unsafe values. Returned key/value buffers are copies.

### Recovery diagnostics and repair

`WALReader` stops at the first damaged logical record. It reports `corruptedOffset`, `validOffset`, `fileSize`, `recoveredRecords`, `droppedFragments`, and one stable reason: `partial-header`, `invalid-fragment-length`, `truncated-payload`, `checksum-mismatch`, `invalid-record-type`, `invalid-fragment-sequence`, `incomplete-record`, or `record-size-exceeded`. Strict mode throws `WALCorruptionError`; non-strict mode returns complete preceding records. `truncateToValid()` fsyncs a truncation to `validOffset`.

Defaults are a 256 MiB input-file limit and a 64 MiB reassembled-record limit; both are configurable independently of `WALWriter.maxFileSize`, which controls rotation.

## SSTable format

Source: `src/storage/sstable.mjs`, with Bloom serialization in `src/storage/bloom.mjs`.

### File order and block trailer

```text
+---------------+-------------+---------------+-------------+------------+----------+
| data block 0  | data ... N  | index block   | filter block| meta block | footer   |
+---------------+-------------+---------------+-------------+------------+----------+

Every data/index/filter/meta stored block:
+--------------------------+------+-------------------+
| stored payload (N bytes) | type | masked CRC32C (4) |
+--------------------------+------+-------------------+
                           1 byte + uint32 LE = 5-byte trailer
```

Compression type is `0` for none or `1` for zlib deflate. Deflate is retained only when it is smaller than the raw payload. The checksum seeds CRC32C with the type byte, covers the stored (possibly compressed) payload, and applies the same mask as the WAL. Metadata is always stored uncompressed. Inflation is limited to 64 MiB.

### Prefix-compressed data and index blocks

```text
entry 0:
  varint(shared=0) | varint(nonShared) | varint(valueLength) | keySuffix | value
entry i:
  varint(shared)   | varint(nonShared) | varint(valueLength) | keySuffix | value
...
restartOffset[0] (uint32 LE) | ... | restartOffset[R-1] | R (uint32 LE)
```

Every `restartInterval` entries (default 16), `shared` resets to zero. Restart offsets point to entry starts, strictly increase, and begin at zero for a nonempty block. The final restart count lets a reader binary-search restart keys, then scan at most one interval. Data-block values are user values. Index entries use the last internal key of each data block as key and a 12-byte block handle as value.

```text
BlockHandle, 12 bytes
+0                    +4                     +8             +12
| offset low uint32LE | offset high uint32LE | size uint32LE |
```

`offset = high * 2^32 + low`; `size` includes the five-byte block trailer. Handles must remain before the footer and within the file.

### Internal keys

An LSM SSTable stores `userKey || tag`, where the eight-byte tag is `(seq << 8) | type` as an unsigned 64-bit little-endian integer:

```text
+0                  +(N-1)  N      N+1..N+3          N+4..N+7
| user key bytes           | type | sequence low 24 | sequence high bits |
                           uint8   little-endian      little-endian
SSTable PUT = 1, DELETE = 0. Sequence is a safe integer.
```

Comparison is user bytes ascending, sequence descending, then type descending (`PUT` before `DELETE`). This layout is not the WAL record tag layout.

### Bloom filter block

After optional outer block compression, the Bloom payload is:

```text
offset size encoding  meaning
0      4    uint32LE  magic 0x4d4c4241
4      1    uint8     version 1
5      1    uint8     hash count
6      2    bytes     reserved zero
8      4    uint32LE  expected item count
12     4    uint32LE  bit count
16     8    float64LE configured false-positive rate
24     ceil(bitCount/8)       bit set, bit i at byte i>>3, mask 1<<(i&7)
end-4  4    uint32LE  unmasked CRC32C over all preceding bytes
```

Hashes are FNV-1a and CRC32C with double hashing. SSTable filters contain user keys, not internal-key suffixes.

### Footer and metadata

The fixed 48-byte footer is the final structure:

```text
0..11   index BlockHandle
12..23  filter BlockHandle
24..35  metadata BlockHandle
36..43  magic uint64LE = 0xAE615DB1557AB1E0
44..47  masked CRC32C of footer bytes 0..43, uint32LE
```

The metadata block payload is UTF-8 JSON with `version`, base64-or-null `minKey`/`maxKey`, `entryCount`, `minSeq`, `maxSeq`, `rawSize`, `compressedSize`, `tombstoneCount`, ISO `createdAt`, `level`, `internalKeys`, `blockCount`, `restartInterval`, `blockSize`, and `compression`. `compressedSize` is the complete file size and is iterated to a fixed point before publication. A builder writes a temporary file, fsyncs it, closes it, renames it, and syncs the containing directory.

## Manifest and VersionEdits

Source: `src/storage/manifest.mjs` and `src/storage/versionset.mjs`.

A manifest is itself a WAL containing one JSON `VersionEdit` per logical record. There is no separate tag-number binary VersionEdit format. `CURRENT` contains exactly a manifest basename such as `MANIFEST-000001` followed by `\n`.

```json
{
  "addFiles": [{
    "level": 0,
    "fileNumber": 7,
    "fileSize": 12345,
    "minKey": "AAEC",
    "maxKey": "/wA=",
    "minSeq": 10,
    "maxSeq": 20,
    "entryCount": 100,
    "tombstoneCount": 2
  }],
  "deleteFiles": [{ "level": 0, "fileNumber": 3 }],
  "lastSequence": 20,
  "nextFileNumber": 8,
  "logNumber": 8,
  "prevLogNumber": 7,
  "compactPointers": [{ "level": 0, "key": "AAEC" }]
}
```

Empty arrays and undefined counters are omitted. Keys are base64 strings; optional keys can decode from `null`. Applying an edit copies state, replaces or removes numbered files, advances monotonic counters, records compact pointers, and sorts L0 newest-file-first and other levels by minimum user key. `writeSnapshot()` writes a complete state to a new manifest, atomically replaces `CURRENT`, then removes older manifests. SSTable names are six-digit-or-wider `NNNNNN.sst`; LSM WAL names are `NNNNNN.wal`.

## Gorilla time-series chunks

Source: `src/tsdb/compression.mjs`.

### Chunk envelope

A serialized chunk has a 64-byte big-endian header, separate timestamp and value bitstreams, and a four-byte unmasked big-endian CRC32C over everything before the checksum.

```text
offset size type       meaning
0      4    bytes      ASCII "AGR1" (41 47 52 31)
4      1    uint8      version 1
5      1    uint8      timestamp output type: 0 number, 1 bigint
6      2    uint16BE   header size = 64
8      4    uint32BE   sample count
12     4    bytes      reserved zero
16     8    int64BE    minimum timestamp, zero for empty
24     8    int64BE    maximum timestamp, zero for empty
32     8    uint64BE   raw bytes = sampleCount * 16
40     8    uint64BE   timestampBytes + valueBytes
48     8    float64BE  raw/compressed ratio, 1 for empty
56     4    uint32BE   timestamp bitstream byte count
60     4    uint32BE   value bitstream byte count
64     T    bits       timestamp stream, padded in final byte
64+T   V    bits       float64 XOR stream, padded in final byte
end-4  4    uint32BE   CRC32C over bytes [0, end-4)
```

Bit order is most-significant-bit first within each byte. A raw sample counts as eight timestamp bytes plus eight float64 bytes. `compressedByteSize` on the encoder excludes the 64-byte header, four-byte checksum, and standalone stream count headers; `rawByteSize` is exactly `16 * count`.

### Delta-of-delta timestamps

The standalone `TimestampCodec.toBuffer()` prefixes its bitstream with one type byte and a four-byte big-endian count. `GorillaChunkEncoder` embeds only the bitstream because its envelope already has count and type.

```text
sample 0: signed timestamp in 64 two's-complement bits
sample 1: signed (t1 - t0) in 64 two's-complement bits
sample i >= 2, dod = (ti - ti-1) - (ti-1 - ti-2):
  0                    dod = 0
  10 + 7 bits          -63..64, encoded dod + 63
  110 + 9 bits         -255..256, encoded dod + 255
  1110 + 12 bits       -2047..2048, encoded dod + 2047
  1111 + 64 bits       any signed 64-bit dod
```

Signed 64-bit wrapping is explicit. Numeric timestamps must be safe integers; bigint timestamps accept the full signed 64-bit range.

### Float64 XOR values

`FloatCodec.toBuffer()` prefixes its bitstream with a four-byte big-endian count. The chunk embeds only the bitstream.

```text
first value: 64 raw IEEE-754 bits
subsequent value, XOR with predecessor:
  0                                  unchanged value
  10 + meaningful bits               reuse previous leading/trailing window
  11 + leading(6) + length(6) + bits new window
```

`length=0` denotes 64 meaningful bits; otherwise it is the literal length. Leading is clamped to at most 63. Meaningful bits are the XOR shifted right by its trailing-zero count. The decoder validates window bounds and the minimum required stream size before allocation.

### Other compression helpers

`Varint` implements arbitrary-width unsigned LEB128 and signed ZigZag + LEB128. `Simple8b` starts with a type byte and count varint, followed by big-endian 64-bit words. Selector 0 encodes 240 zeros, selector 1 encodes 120 ones, and selectors 2–15 pack 60×1, 30×2, 20×3, 15×4, 12×5, 10×6, 8×7, 7×8, 6×10, 5×12, 4×15, 3×20, 2×30, or 1×60-bit unsigned values.

## Roaring-like PostingLists

Source: `src/tsdb/index.mjs`.

In memory, a `PostingList` stores sorted unique unsigned 32-bit IDs in an array until cardinality exceeds `ARRAY_CONTAINER_LIMIT` (4096), then converts to a `Uint32Array` bitmap. Bitmap ID `id` is bit `1 << (id & 31)` in word `id >>> 5`. Removal below or at 4096 converts back to an array. Serialization always uses delta varints; the container flag records the in-memory type at serialization time but does not alter the payload.

```text
offset size encoding  meaning
0      4    bytes      ASCII "AGPL" (41 47 50 4c)
4      1    uint8      version 1
5      1    uint8      0 array, 1 bitmap
6      2    bytes      reserved zero
8      4    uint32BE   ID count
12     4    uint32BE   delta payload length P
16     P    varints    first ID, then strictly positive deltas
16+P   4    uint32BE   unmasked CRC32C over all preceding bytes
```

The deserializer enforces canonical at-most-five-byte uint32 varints, exact total length, increasing IDs, no trailing payload, and the checksum.

## Persistent TSDB blocks and WAL

A `block-<id>` directory contains `meta.json`, `index.bin`, and `chunks.bin`. Chunks are concatenated Gorilla envelopes. `index.bin` contains:

```text
0..3    ASCII "AGTB"
4       version 1
5       flags = 0
6..7    header size = 16, uint16BE
8..11   JSON payload byte length, uint32BE
12..15  unmasked CRC32C(chunks.bin), uint32BE
16..    UTF-8 JSON: series chunk table and inverted label postings
end-4   unmasked CRC32C(index.bin excluding this field), uint32BE
```

Each series table row has `id`, normalized `labels`, `offset`, and `length`. `meta.json` contains block bounds, counts, compaction level, resolution, creation time, and parent IDs. Opening validates both CRCs, every Gorilla chunk, contiguous IDs, and metadata/count agreement.

`head.wal` uses independent frames: `length uint32BE | crc32c(payload) uint32BE | JSON payload`. The payload limit is 64 MiB. Replay stops before the first malformed frame and truncates the damaged suffix before appending.

## SQL and PromQL pipelines

```mermaid
flowchart LR
  SQL[SQL text] --> LEX[SqlLexer tokens]
  LEX --> PARSE[SqlParser AST]
  PARSE --> LOGICAL[LogicalPlanner]
  LOGICAL --> RBO[RuleBasedOptimizer\nconstant folding, pushdown, pruning]
  RBO --> CARD[CardinalityEstimator\nequi-depth histograms]
  CARD --> CBO[CostBasedOptimizer\nscan + join selection/order]
  CBO --> EXEC[QueryExecutor]
  EXEC --> COL[ColumnBatch values + null masks + selection]
  COL --> ROWS[columns, rows, values, rowCount]
```

`QueryExecutor` also has a direct storage path: schemas, rows, and secondary-index entries live under `\0aegis:sql:v1:` in `LSMStore`. Primary-key bounds and exact secondary-index prefixes reduce scans before filter/projection/join/aggregate/window/sort/limit processing. `EXPLAIN` builds a catalog from actual rows and returns the optimized plan; `EXPLAIN ANALYZE` also executes the statement.

```mermaid
flowchart LR
  PQL[PromQL text] --> TOK[tokenizePromQL]
  TOK --> PAST[parsePromQL AST]
  PAST --> EV[PromQLExecutor]
  EV --> SEL[Vector / matrix / subquery selection]
  SEL --> IDX[InvertedIndex matcher postings]
  IDX --> MERGE[Head + persistent block merge]
  MERGE --> FUNC[Functions, aggregation, binary/vector matching]
  FUNC --> OUT[Prometheus-shaped scalar / vector / matrix]
```

Evaluation time is milliseconds internally. Instant output values are `[seconds, stringValue]`; range output series contain `metric` and `values`. Range-vector functions operate on timestamp-sorted samples, while vector matching derives keys from `on`/`ignoring` and adds `group_left`/`group_right` include labels.

### CTE materialization and window execution

`src/query/executor/select.mjs` copies the visible CTE map for each SELECT scope and materializes definitions in declaration order. Later definitions can consume earlier relations, nested scopes can shadow names, and a copied outer map prevents nested declarations from leaking into their caller. Declared CTE column lists rename the public relation schema after arity validation. The planner emits `CteRef`; physical EXPLAIN labels the materialized relation scan `CteScan`.

`src/query/executor/operators/window.mjs` sorts each partition by its window ordering and precomputes peer groups. Ranking functions use those peer boundaries; aggregate windows support ROWS, GROUPS, and RANGE frames with NULL-aware aggregate state. Ordered cumulative frames fold each newly entering row once and publish at row or peer-group boundaries. Offset RANGE bounds use binary search. Empty OVER is one all-row partition, while ORDER BY without an explicit aggregate frame defaults to RANGE through the current peer group.

## OpenAPI and RESP Stream internals

`src/server/http-server.mjs` owns a deterministic built-in OpenAPI `3.1.0` document with JSON Schema 2020-12 dialect metadata. `GET /openapi.json` returns that document through the normal JSON/CORS path and follows the dashboard authentication policy. Path templates, methods, parameters, bodies, responses, local component references, and Bearer security are declared statically, so serving discovery performs no runtime source scanning and generates no files.

RESP Streams in `src/server/resp-server.mjs` use ordered `(milliseconds, sequence)` pairs with unsigned 64-bit components. Automatic IDs remain strictly above the durable last ID even when the injected clock moves backward; explicit IDs must also exceed it. Entries, binary-safe field/value arrays, expiration, and the last ID occupy the same JSON+base64 record in `LSMStore`, so one store write persists each mutation. Range commands apply inclusive or `(id`-exclusive bounds and optional counts. XREAD filters strictly after each supplied ID from a snapshot and omits empty streams; deleting every entry deliberately retains the last ID for subsequent monotonic allocation.

## Key rotation and DEK rewrapping

`src/security/envelope-crypto.mjs` keeps versioned 32-byte keys in `KeyRing`. Rotation adds and activates a version without deleting historical versions. Encryption records the active key ID in the existing authenticated AES-256-GCM envelope; decryption selects the envelope's version and authenticates the context before releasing plaintext. Legacy single-key envelopes remain compatible with an equivalent ring.

Data-encryption keys are wrapped under the separate `aegis-db/dek-wrap/v1` context. `rewrapKey()` authenticates and unwraps only the DEK with the source key/ring, then wraps that same DEK with the destination version. Payload envelopes encrypted by the DEK therefore remain byte-for-byte unchanged. `verifyKeyRotation()` requires a nonempty collection in which every historical and current envelope decrypts. A non-active retired key is denied for encryption, decryption, export, unwrapping, and reactivation; old wrapped DEKs must be rewrapped before retiring their wrapping key.

## BM25 phrase positions and safe highlights

`src/search/bm25-index.mjs` stores analyzed token positions in each document posting. A phrase starts at each position of its first analyzed term and requires every later term at `firstPosition + termPosition - basePosition`. This preserves stopword gaps, repetitions, stemming, and ordered adjacency while phrase frequency contributes to BM25 ranking. `searchPhrase()` treats operators and fuzzy suffixes as literal phrase text.

Snippet generation works in Unicode code points, anchors on a real phrase occurrence when available, and does not split surrogate pairs. Source fragments are HTML-escaped before an allowlisted paired highlight element is inserted. The 180-code-point default excerpt bound excludes markup and ellipses. Positions and analyzed document state are serialized with the index so phrases, snippets, and ranking survive reopen.

## Vector benchmark methodology

`benchmarks/vector-bench.mjs` generates seeded Float32 vectors and compares HNSW against exact brute-force kNN for 8D, 32D, and 128D cosine, L2, and dot scenarios. Quick mode uses 350 vectors, 32 measured queries, four warmups, `M=16`, `efConstruction=160`, and `efSearch=100`; full mode uses 3,000 vectors, 200 queries, 20 warmups, `efConstruction=200`, and `efSearch=120`. Recall@10 is the mean intersection with exact top-10 IDs. Search timings exclude generation, construction, warmups, and snapshots. Every scenario also saves, reloads, and verifies an HNSW snapshot. The checked-in quick matrix and raw numbers are in [the vector report](../benchmarks/VECTOR_REPORT.md).

## Runnable example data flows

- [IoT telemetry](../examples/iot-telemetry/README.md) treats WAL-backed LSM records as authoritative for raw samples, rollup checkpoints, and alert timestamps. Completed buckets are rebuilt after late samples, TSDB retention tiers apply resolution-specific lifetimes, and the HTTP layer delegates ingestion, raw/PromQL queries, maintenance, and alerts to `TelemetryService` without background timers.
- [Semantic notes](../examples/semantic-notes/README.md) writes each note to WAL-backed LSM before updating BM25 and HNSW. Reopen rebuilds both indexes from those records. Deterministic signed feature hashing over normalized Unicode character n-grams supplies local vectors; reciprocal rank fusion combines keyword and vector rankings without an external model or API.
