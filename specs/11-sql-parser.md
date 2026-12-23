# Task 11: SQL Subset Lexer & Recursive-Descent Parser (`src/query/sql-parser.mjs`)

Read `ARCHITECTURE.md` and `package.json` first.

Implement a clean, zero-dependency SQL subset lexer, AST definitions, and recursive-descent parser in `src/query/sql-parser.mjs`:

## Requirements
- **Lexer**:
  - Keywords (case-insensitive), identifiers (including double-quoted and backtick-quoted), numeric literals (int, float, scientific), string literals (single-quoted with `''` escaping), boolean/null literals, operators (`=`, `!=`, `<>`, `<`, `<=`, `>`, `>=`, `+`, `-`, `*`, `/`, `%`, `||`), punctuation, line (`--`) and block (`/* */`) comments.
  - Tracks precise `{ line, col, offset }` positions for every token and produces clear `SqlSyntaxError` diagnostics with line/col snippets.
- **Supported Statements**:
  - `CREATE TABLE [IF NOT EXISTS] name (col type [PRIMARY KEY] [NOT NULL] [DEFAULT expr], ...)`
  - `DROP TABLE [IF EXISTS] name`
  - `INSERT INTO name [(cols)] VALUES (...), (...)`
  - `UPDATE name SET col = expr, ... [WHERE expr]`
  - `DELETE FROM name [WHERE expr]`
  - `EXPLAIN [ANALYZE] <stmt>`
  - `SELECT` with:
    - `WITH [RECURSIVE] cte_name [(cols)] AS (SELECT ...) [, ...]`
    - `DISTINCT`, column aliases (`AS`), `*`, `tbl.*`
    - `FROM` table / subquery / `JOIN` (`INNER`, `LEFT`, `RIGHT`, `FULL`, `CROSS`) with `ON` or `USING`
    - `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY ... [ASC|DESC] [NULLS FIRST|LAST]`, `LIMIT n [OFFSET m]`
    - Set operations: `UNION [ALL]`, `INTERSECT`, `EXCEPT`
- **Expressions**:
  - Operator precedence: `OR` < `AND` < `NOT` < comparisons/`IS [NOT] NULL`/`[NOT] IN`/`[NOT] BETWEEN`/`[NOT] LIKE` < `+`/`-`/`||` < `*`/`/`/`%` < unary `-`/`+` < primary.
  - `CASE WHEN ... THEN ... ELSE ... END`, `CAST(expr AS type)`, scalar subqueries, `EXISTS (SELECT ...)`.
  - Function calls and **window functions**: `fn(...) OVER ([PARTITION BY ...] [ORDER BY ...] [frame])`.
  - Parameter placeholders (`?` and `$1`).
- Also provide an `astToSql(node)` formatter (pretty-printer) enabling roundtrip parse -> print -> parse equivalence tests.
- `tests/sql-parser.test.mjs`:
  - Thorough tests for every statement type, precedence edge cases, CTEs, correlated subqueries, joins, window functions, `CASE`, comments, escaping, syntax error line/col accuracy, and `parse(astToSql(parse(q)))` roundtrip tests across 30+ complex queries.

Run `node --test tests/sql-parser.test.mjs` and ensure exit code 0.
