# Task 25: Performance Profiling & Optimization Pass

Read `benchmarks/REPORT.md`, `benchmarks/run-all.mjs`, and hot-path modules in `src/storage/`, `src/tsdb/`, `src/query/`, and `src/server/`.

## Requirements
1. Run `node benchmarks/run-all.mjs --quick` and save baseline numbers.
2. Profile hot paths (using `node:perf_hooks`, allocation inspection, or targeted microbenchmarks):
   - Zero-copy Buffer slicing / reusable scratch buffers in CRC32C, varint, WAL framing, and SSTable prefix encoding.
   - SkipList / BlockCache / Bloom filter hot-path allocation reduction.
   - Gorilla BitWriter/BitReader typed-array growth and BigInt overhead reduction.
   - Vectorized executor selection vector reuse and hash aggregate map key optimization.
   - RESP codec buffer ring / streaming parse efficiency.
3. Apply clean, maintainable optimizations with zero correctness compromises (and document each optimization in `docs/OPTIMIZATION_LOG.md`).
4. Re-run `node benchmarks/run-all.mjs --quick` and append a detailed before/after comparison table to `docs/OPTIMIZATION_LOG.md`.
5. Run full `npm test` and confirm every single test passes with exit code 0.
