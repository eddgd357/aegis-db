# Evolution Task: Decompose TSDB Compression

Inspect `src/tsdb/compression.mjs` (~1,778 lines), `src/tsdb/index.mjs`, `docs/API_REFERENCE.md`, and `tests/tsdb-compression.test.mjs`.
Goal: Split `src/tsdb/compression.mjs` into cohesive submodules (e.g. bit-stream/varint, gorilla, simple8b) while keeping `src/tsdb/compression.mjs` as a clean facade with 100% identical public exports, binary wire compatibility, and performance.
Constraints:
- Do NOT touch `.github/`, `scripts/`, `benchmarks/REPORT.md`, or `tests/cli.test.mjs`.
- Update `docs/API_REFERENCE.md` if required so `node --test tests/docs.test.mjs` passes 100%.
- Run `npm test` until exit code 0.