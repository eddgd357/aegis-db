# Evolution Task: Vector Similarity Engine (Cycle 1)

Read `ARCHITECTURE.md` and `package.json`.

Implement an approximate nearest-neighbor vector search engine in `src/vector/`:
- `src/vector/distance.mjs`: Float32Array cosine, Euclidean (L2), squared L2, dot-product distances, normalization, plus int8 scalar quantization (SQ8) encoder/decoder.
- `src/vector/hnsw.mjs`: Hierarchical Navigable Small World (HNSW) graph index with configurable `M`, `efConstruction`, `efSearch`, seeded level generation, deletion tombstones, metadata filter hook, and binary snapshot save/load with CRC32C verification.
- `tests/vector-hnsw.test.mjs`: exact brute-force baseline comparison measuring recall@10 (>= 0.90 on clustered/random synthetic vectors), SQ8 compression accuracy bounds, filtered search, persistence roundtrip, and boundary validation.

Run `node --test tests/vector-hnsw.test.mjs` until exit code 0.