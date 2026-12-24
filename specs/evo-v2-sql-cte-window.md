# Evolution Task: SQL CTEs and Window Functions

Inspect `src/query/sql-parser.mjs`, `src/query/optimizer.mjs`, `src/query/executor.mjs`, and `docs/API_REFERENCE.md`.
Implement clean, zero-dependency support for:
1. Non-recursive SQL CTEs: `WITH name [(cols)] AS (SELECT ...) [, ...] SELECT ...` (including chained CTE references and proper column scoping).
2. Window functions over `PARTITION BY ... ORDER BY ...`: `ROW_NUMBER()`, `RANK()`, `DENSE_RANK()`, and aggregate window forms `SUM/COUNT/AVG/MIN/MAX(...) OVER (...)` (including empty `OVER ()`).
3. Keep all existing SQL queries, plans, and tests 100% backward compatible.
4. Write thorough tests in `tests/sql-cte-window.test.mjs` covering single/chained CTEs, partitions, ties, NULL handling, empty result sets, syntax errors, and `EXPLAIN`.
5. Update `docs/API_REFERENCE.md` so `node --test tests/docs.test.mjs` passes. Do NOT touch `.github/` or `scripts/`. Run `npm test` until exit code 0.