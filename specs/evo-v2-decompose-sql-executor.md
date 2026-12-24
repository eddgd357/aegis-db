# Evolution Task: Decompose SQL Executor

Inspect `src/query/executor.mjs` (~2,650 lines), `src/query/index.mjs`, `docs/API_REFERENCE.md`, and `tests/query-executor.test.mjs`.
Goal: Split `src/query/executor.mjs` into cohesive, zero-dependency ESM submodules (e.g. under `src/query/executor/`) while keeping `src/query/executor.mjs` as a clean facade with 100% identical public exports, behavior, and error types.
Constraints:
- Do NOT touch `.github/`, `scripts/`, `benchmarks/REPORT.md`, or `tests/cli.test.mjs`.
- Reuse `src/common/utils.mjs` where identical helpers already exist.
- Update `docs/API_REFERENCE.md` if required so `node --test tests/docs.test.mjs` passes 100%.
- Keep all changes strictly behavior-preserving; run `npm test` until exit code 0.