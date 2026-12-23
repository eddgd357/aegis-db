# Task 07: TSDB Gorilla XOR & Delta-of-Delta Compression (`src/tsdb/compression.mjs`)

Read `ARCHITECTURE.md` and `package.json` first.

Implement high-ratio time-series compression codecs in `src/tsdb/compression.mjs` following the Facebook Gorilla paper:

## Requirements
- **BitWriter / BitReader**:
  - Variable-width bit packing over dynamically growing `Uint8Array` (MSB-first), supporting `writeBit`, `writeBits(val, count)`, `writeBigIntBits(val, count)`, `readBit`, `readBits(count)`, `readBigIntBits(count)`, `toBuffer()`.
- **TimestampCodec (Delta-of-Delta)**:
  - Stores first timestamp verbatim (64-bit signed/BigInt or epoch ms safe int), second as delta.
  - Subsequent timestamps encode `D = (t[i] - t[i-1]) - (t[i-1] - t[i-2])` using Gorilla buckets:
    - `D == 0`: `0` (1 bit)
    - `-63 <= D <= 64`: `10` + 7 bits
    - `-255 <= D <= 256`: `110` + 9 bits
    - `-2047 <= D <= 2048`: `1110` + 12 bits
    - otherwise: `1111` + 64 bits (ZigZag or two's complement full range)
- **FloatCodec (Gorilla XOR)**:
  - IEEE 754 float64 converted via `DataView` to BigInt 64-bit patterns.
  - First value written verbatim (64 bits); subsequent values XORed with previous:
    - `xor == 0`: `0` (1 bit)
    - meaningful bits fit in previous leading/trailing zero window: `10` + meaningful bits
    - otherwise: `11` + 6 bits leading zeros (clamped properly!) + 6 bits block length (handling length=64 carefully!) + meaningful bits.
  - Handle `NaN`, `+Infinity`, `-Infinity`, `-0.0`, `+0.0`, subnormals, and extreme values losslessly (exact bit-for-bit or `Object.is` preservation!).
- **GorillaChunkEncoder / GorillaChunkDecoder**:
  - Combined `(timestamp, value)` chunk encoder/decoder with magic header, sample count, `minTs`, `maxTs`, raw vs compressed byte sizes, compression ratio, and CRC32C checksum (reuse `src/storage/crc32.mjs`).
  - Support streaming append + snapshot freeze + random decode + range-filtered decode.
- **Simple8b / Varint integer codec** helper for posting lists / counters.
- `tests/tsdb-compression.test.mjs`:
  - Edge cases: empty chunk, 1 sample, 2 samples, constant values, monotonic regular timestamps, jittered timestamps, step functions, NaN/Inf/-0.0/subnormals, negative delta-of-delta, huge timestamp jumps.
  - Exact bit-for-bit (`Object.is`) roundtrip property test across 20,000+ synthetic CPU/mem/sine/random samples.
  - Compression ratio assertions: regular 10s telemetry series compresses well (> 5x smaller than 16 bytes/sample raw).
  - Checksum corruption rejection test.

Run `node --test tests/tsdb-compression.test.mjs` and ensure exit code 0.
