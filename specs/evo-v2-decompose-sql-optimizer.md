# Evolution Task: Decompose SQL Optimizer

Inspect `src/query/optimizer.mjs` (~2,450 lines), `src/query/index.mjs`, `docs/API_REFERENCE.md`, and `tests/query-optimizer.test.mjs`.
Goal: Split `src/query/optimizer.mjs` into cohesive, zero-dependency ESM submodules (e.g. under `src/query/optimizer/`) while keeping `src/query/optimizer.mjs` as a clean facade with 100% identical public exports and behavior.
Constraints:
- Do NOT touch `.github/`, `scripts/`, `benchmarks/REPORT.md`, or `tests/cli.test.mjs`.
- Update `docs/API_REFERENCE.md` if required so `node --test tests/docs.test.mjs` passes 100%.
- Run `npm test` until exit code 0.