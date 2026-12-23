# Evolution Task: Hybrid Multi-Model Query Layer

Read `ARCHITECTURE.md`, `src/query/executor.mjs`, `src/search/bm25-index.mjs`, `src/vector/hnsw.mjs`, `src/geo/rtree.mjs`, and `src/graph/pattern-query.mjs`.

Implement `src/query/hybrid-query.mjs` uniting AegisDB's specialized engines behind one composable query API:
- Reciprocal Rank Fusion (RRF) combining BM25 full-text scores and HNSW vector similarity scores with configurable weights and deterministic tie-breaking.
- Geo-filtered hybrid search (radius/bbox/kNN pre-filter or post-filter + attribute predicates).
- Graph-expanded recommendations (e.g., find top-k similar items linked within k hops of a user vertex).
- Query explain/trace output showing candidate counts, pruning ratios, and per-stage latency.
- Write thorough tests in `tests/hybrid-query.test.mjs` comparing fused rankings, geo-filtered recall, graph expansion, empty/missing/boundary inputs, and explain trace accuracy against exact brute-force oracles.

Run `node --test tests/hybrid-query.test.mjs` and `npm test` until exit code 0.