# Task 12: PromQL Subset Lexer & Parser (`src/query/promql-parser.mjs`)

Read `ARCHITECTURE.md` and `package.json` first.

Implement a Prometheus Query Language (PromQL) subset lexer, AST, parser, and formatter in `src/query/promql-parser.mjs`:

## Requirements
- **Lexer**:
  - Metric/identifier names (`[a-zA-Z_:][a-zA-Z0-9_:]*`), durations (`15s`, `5m`, `1h`, `2d`, `1w`, compound like `1h30m`), numbers (float, int, hex, `Inf`, `NaN`), strings (`"..."`, `'...'`, `` `...` `` with escapes), label matchers (`=`, `!=`, `=~`, `!~`), binary ops (`+`, `-`, `*`, `/`, `%`, `^`, `==`, `!=`, `>`, `<`, `>=`, `<=`, `and`, `or`, `unless`), `offset`, `@` modifier, comments (`#`).
  - Clear `PromQLSyntaxError` with position info.
- **AST & Parser**:
  - Instant vector selectors (`http_requests_total{env="prod", status=~"5.."}`, bare `{__name__=~"node_.*"}`).
  - Range vector selectors (`metric{a="b"}[5m]`).
  - Subqueries (`rate(metric[1m])[30m:15s]`).
  - `offset` and `@ timestamp` modifiers.
  - Aggregations with grouping clauses: `sum by (host, env) (expr)`, `avg without (instance) (expr)`, `topk(5, expr)`, `bottomk`, `count`, `min`, `max`, `stddev`, `stdvar`, `quantile`.
  - Function calls (`rate`, `irate`, `increase`, `delta`, `deriv`, `histogram_quantile`, `avg_over_time`, `sum_over_time`, `label_replace`, etc.).
  - Binary expressions with full precedence and **vector matching modifiers**: `on (labels)`, `ignoring (labels)`, `group_left (labels)`, `group_right (labels)`, and `bool` modifier.
  - Unary expressions (`-`, `+`), parenthesized expressions.
  - `formatPromQL(ast)` roundtrip printer.
- `tests/promql-parser.test.mjs`:
  - All selector forms, duration parsing (including compound and invalid durations), matcher types, aggregation `by`/`without`, `topk`/`quantile` arg ordering, binary precedence + `on`/`ignoring`/`group_left`/`group_right`/`bool`, subqueries, `offset`, `@` modifier, syntax error cases, and roundtrip format tests.

Run `node --test tests/promql-parser.test.mjs` and ensure exit code 0.
