# Task 14: Vectorized Columnar Execution Engine (`src/query/executor.mjs`)

Read `ARCHITECTURE.md`, `src/query/sql-parser.mjs`, `src/query/promql-parser.mjs`, `src/query/optimizer.mjs`, `src/storage/lsm-store.mjs`, `src/tsdb/tsdb.mjs`, and `src/tsdb/analytics.mjs` first.

Implement a vectorized batch execution engine integrated with both `LSMStore` (relational tables encoded cleanly over KV) and `TSDB` (PromQL execution):

## Requirements
- **ColumnBatch**:
  - Columnar batch (default `BATCH_SIZE = 1024`) storing typed column arrays + null bitmap/mask + optional selection vector (zero-copy filtering).
- **SQL Table Engine over `LSMStore`**:
  - Encodes table schema metadata, rows (primary-key sorted keys), and optional secondary indexes inside `LSMStore`.
  - Executes `CREATE TABLE`, `DROP TABLE`, `INSERT`, `UPDATE`, `DELETE`, `EXPLAIN`, and `SELECT`.
- **Vectorized Physical Operators**:
  - `TableScanOperator` (with pushed-down range bounds and predicate filter).
  - `FilterOperator`, `ProjectOperator` (full expression evaluator including `CASE`, `CAST`, arithmetic, string/null semantics, `LIKE`, `IN`, `BETWEEN`).
  - `HashJoinOperator` (`inner`, `left`, `right`, `full`, `cross`).
  - `HashAggregateOperator` (`COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `GROUP BY`, `HAVING`, `DISTINCT`).
  - `WindowOperator` (`ROW_NUMBER`, `RANK`, `DENSE_RANK`, `SUM/AVG/COUNT OVER`, `LAG`, `LEAD`).
  - `SortOperator` / `TopNOperator`, `LimitOperator`, `SetOpOperator` (`UNION [ALL]`, `INTERSECT`, `EXCEPT`).
  - CTE execution & subquery evaluation.
- **PromQL Executor over `TSDB`** (`src/query/promql-executor.mjs`):
  - Executes parsed PromQL instant queries and range queries over a `TSDB` instance using `src/tsdb/analytics.mjs` (`rate`, `irate`, `increase`, `delta`, `deriv`, `histogram_quantile`, `avg_over_time`, `sum_over_time`, vector matching `on`/`ignoring`/`group_left`/`group_right`, aggregations `by`/`without`, `topk`/`bottomk`).
- `tests/query-executor.test.mjs`:
  - End-to-end SQL tests backed by real temp `LSMStore`: DDL, inserts, updates, deletes, complex joins, `GROUP BY` + `HAVING`, CTEs, `UNION`/`EXCEPT`, window functions (`ROW_NUMBER`, `RANK`, `LAG`/`LEAD`), `NULL` handling, `EXPLAIN` output.
  - End-to-end PromQL tests backed by real temp `TSDB`: instant/range queries, `rate` with counter resets, `histogram_quantile`, `sum by`, binary ops with `on`/`group_left`.
  - Cross-restart persistence check: close and reopen `LSMStore`, run SQL `SELECT`, verify identical results.

Run `node --test tests/query-executor.test.mjs` and ensure exit code 0.
