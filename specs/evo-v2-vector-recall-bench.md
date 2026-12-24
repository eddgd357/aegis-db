# Evolution Task: HNSW Vector Benchmark & Report

Inspect `src/vector/hnsw.mjs`, `src/vector/distance.mjs`, `benchmarks/run-all.mjs`, and `tests/vector-hnsw.test.mjs`.
Create `benchmarks/vector-bench.mjs` (supporting `--quick`, `--full`, `--output-dir <dir>`) measuring HNSW vs exact brute-force kNN across multiple dimensions (e.g. 8D, 32D, 128D) and distance metrics (cosine, l2, dot):
- Measure build time, search QPS, P50/P95/P99 latency, recall@10, and snapshot save/load bytes & time.
- Run `node benchmarks/vector-bench.mjs --quick` to generate `benchmarks/VECTOR_REPORT.md` and `benchmarks/results/vector.json`.
- Write `tests/vector-bench.test.mjs` validating deterministic seeding, `--output-dir` isolation (never mutating tracked reports!), and valid recall/latency output shapes.
- Do NOT overwrite `benchmarks/REPORT.md` or touch `.github/` or `scripts/`. Run `npm test` until exit code 0.