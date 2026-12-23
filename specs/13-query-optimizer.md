# Task 13: Logical Planner, RBO & Cost-Based Optimizer (`src/query/optimizer.mjs`)

Read `ARCHITECTURE.md`, `src/query/sql-parser.mjs`, and `package.json` first.

Implement a relational algebra logical planner, Rule-Based Optimizer (RBO), Equi-Depth Histogram cardinality estimator, and Cost-Based Optimizer (CBO) in `src/query/optimizer.mjs`:

## Requirements
- **Catalog & Schema Registry**:
  - Tracks tables, column types, primary keys, indexes, row counts, null fractions, distinct counts, and **Equi-Depth Histograms** (`EquiDepthHistogram` with bucket boundaries, frequencies, NDV estimation, and selectivity methods for `=`, `<`, `<=`, `>`, `>=`, `BETWEEN`, `IN`).
- **Logical Plan Nodes**:
  - `Scan`, `Filter`, `Project`, `Join` (`inner`/`left`/`right`/`full`/`cross`), `Aggregate`, `Sort`, `Limit`, `Union`, `Window`, `CteRef`, `Values`.
  - Clean `explainPlan(plan)` ASCII tree printer displaying estimated rows, selectivity, cost, and physical operator hints.
- **Logical Planner**:
  - Converts parsed `SELECT` AST from `src/query/sql-parser.mjs` into an initial logical plan tree (validating column references against catalog when provided).
- **Rule-Based Optimizer (RBO)** with fixed-point iteration and rule trace log:
  - Constant folding & boolean simplification (`1 + 2 -> 3`, `TRUE AND p -> p`, `FALSE AND p -> FALSE`).
  - Predicate pushdown past `Project`, `Aggregate` (when referencing grouping keys), and into `Join` inputs (splitting conjuncts).
  - Projection pruning (drop unused columns early).
  - Limit pushdown (e.g., `Limit` above `Sort` -> `TopN`).
  - Dead filter elimination / redundant sort elimination.
- **Cost-Based Optimizer (CBO)**:
  - Estimates output cardinality using `EquiDepthHistogram` + independence/containment assumptions.
  - Physical join algorithm selection: chooses between `HashJoin`, `IndexNestedLoopJoin`, and `SortMergeJoin` based on estimated rows and indexes.
  - **Join order optimization**: dynamic programming (DPccp / subset DP for <= 8 tables, greedy fallback for > 8 tables) minimizing total estimated I/O + CPU cost.
- `tests/query-optimizer.test.mjs`:
  - Histogram construction & selectivity accuracy across uniform and skewed distributions.
  - Constant folding, predicate pushdown through joins/projects, projection pruning, TopN rewrite verification.
  - Join reorder test verifying small selective table is joined first over large tables (lower cost confirmed).
  - Physical plan `explainPlan` output validation and multi-table DP optimizer stress test.

Run `node --test tests/query-optimizer.test.mjs` and ensure exit code 0.
