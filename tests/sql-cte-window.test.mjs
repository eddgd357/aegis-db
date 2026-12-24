import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  QueryExecutionError,
  QueryExecutor,
} from '../src/query/executor.mjs';
import {
  Catalog,
  CatalogError,
  CteRef,
  Window,
  explainPlan,
  optimizeQuery,
  planQuery,
} from '../src/query/optimizer.mjs';
import {
  SqlSyntaxError,
  astToSql,
  parse,
} from '../src/query/sql-parser.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'aegis-sql-cte-window-'));
  const store = await LSMStore.open(directory, {
    backgroundFlush: false,
    backgroundCompaction: false,
  });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const executor = new QueryExecutor(store, { batchSize: 2 });
  await executor.execute('CREATE TABLE samples (id INTEGER PRIMARY KEY, grp TEXT, score INTEGER, value DOUBLE)');
  await executor.execute(`INSERT INTO samples VALUES
    (1, 'a', 10, 10),
    (2, 'a', 10, NULL),
    (3, 'a', 20, 30),
    (4, 'a', NULL, NULL),
    (5, 'b', 5, 5),
    (6, 'b', 5, 15),
    (7, 'b', NULL, 7),
    (8, NULL, 40, 40)`);
  return executor;
}

function planNodes(plan, type, result = []) {
  if (plan.type === type) result.push(plan);
  if (Array.isArray(plan.inputs)) {
    for (const input of plan.inputs) planNodes(input, type, result);
  } else if (plan.left && plan.right) {
    planNodes(plan.left, type, result);
    planNodes(plan.right, type, result);
  } else if (plan.input) {
    planNodes(plan.input, type, result);
  }
  return result;
}

test('parser represents single and chained CTEs with optional column lists and round-trips them', () => {
  const sql = `WITH base AS (SELECT 1 AS n, 'first' AS label),
    renamed(number, name) AS (SELECT n, label FROM base),
    final AS (SELECT number + 1 AS number FROM renamed)
    SELECT number FROM final ORDER BY number`;
  const ast = parse(sql);
  assert.equal(ast.type, 'Select');
  assert.equal(ast.with.recursive, false);
  assert.deepEqual(ast.with.ctes.map((cte) => cte.name.name), ['base', 'renamed', 'final']);
  assert.deepEqual(ast.with.ctes[1].columns.map((column) => column.name), ['number', 'name']);
  assert.equal(ast.with.ctes[1].query.from.name.parts[0].name, 'base');
  assert.equal(ast.orderBy.length, 1);
  assert.deepEqual(parse(astToSql(ast)), ast);
});

test('a single CTE executes once as a relation and applies declared column names', async (t) => {
  const executor = await fixture(t);
  const result = await executor.execute(`WITH selected(sample_id, amount) AS (
      SELECT id, value FROM samples WHERE id <= 3
    )
    SELECT sample_id, amount FROM selected WHERE sample_id >= $1 ORDER BY sample_id`, [2]);
  assert.deepEqual(result.columns, ['sample_id', 'amount']);
  assert.deepEqual(result.values, [[2, null], [3, 30]]);
  assert.equal(result.rowCount, 2);
});

test('chained CTEs see earlier definitions, preserve aliases, and support star expansion', async (t) => {
  const executor = await fixture(t);
  const result = await executor.execute(`WITH base AS (
      SELECT id, grp, value FROM samples WHERE id <= 4
    ), totals AS (
      SELECT grp, sum(value) AS total FROM base GROUP BY grp
    ), labeled(group_name, group_total) AS (
      SELECT grp, total FROM totals WHERE total >= 10
    )
    SELECT * FROM labeled ORDER BY group_name`);
  assert.deepEqual(result.columns, ['group_name', 'group_total']);
  assert.deepEqual(result.values, [['a', 40]]);
});

test('nested WITH scopes shadow outer names without changing the outer CTE', async (t) => {
  const executor = await fixture(t);
  const result = await executor.execute(`WITH item AS (SELECT 1 AS n)
    SELECT inner_item.n AS inner_n, outer_item.n AS outer_n
    FROM (
      WITH item AS (SELECT 2 AS n)
      SELECT n FROM item
    ) AS inner_item
    CROSS JOIN item AS outer_item`);
  assert.deepEqual(result.values, [[2, 1]]);

  const outerVisible = await executor.execute(`WITH base AS (SELECT 3 AS n),
    derived AS (
      WITH doubled AS (SELECT n * 2 AS n FROM base)
      SELECT n FROM doubled
    )
    SELECT n FROM derived`);
  assert.deepEqual(outerVisible.values, [[6]]);
});

test('planner isolates nested CTE definitions and does not leak them into enclosing scopes', () => {
  const plan = planQuery(`WITH item AS (SELECT 1 AS n)
    SELECT * FROM (
      WITH item AS (SELECT 2 AS n)
      SELECT n FROM item
    ) AS inner_item
    CROSS JOIN item AS outer_item`);
  const references = planNodes(plan, 'CteRef');
  assert.equal(references.length, 2);
  assert.ok(references.every((reference) => reference instanceof CteRef));
  assert.equal(references[0].definition.expressions[0].expression.value, 2);
  assert.equal(references[1].definition.expressions[0].expression.value, 1);

  assert.throws(
    () => planQuery(`SELECT * FROM (
        WITH local_only AS (SELECT 1 AS n) SELECT n FROM local_only
      ) AS inner_query CROSS JOIN local_only`, new Catalog()),
    (error) => error instanceof CatalogError && /Unknown table: local_only/u.test(error.message),
  );

  const catalog = new Catalog([{ name: 'analytics.samples', columns: { id: { type: 'INTEGER' } } }]);
  const qualified = planQuery('WITH samples AS (SELECT 999 AS id) SELECT id FROM analytics.samples', catalog);
  assert.equal(planNodes(qualified, 'Scan')[0].table, 'analytics.samples');
  assert.equal(planNodes(qualified, 'CteRef').length, 0);
});

test('CTE definitions reject duplicate names, duplicate columns, wrong arity, and forward references', async (t) => {
  const executor = await fixture(t);
  const invalid = [
    ['WITH x AS (SELECT 1 AS n), x AS (SELECT 2 AS n) SELECT * FROM x', /Duplicate CTE/u],
    ['WITH x(n, n) AS (SELECT 1, 2) SELECT * FROM x', /duplicate column/iu],
    ['WITH x(n) AS (SELECT 1, 2) SELECT * FROM x', /wrong number of columns/u],
    ['WITH earlier AS (SELECT n FROM second), second AS (SELECT 1 AS n) SELECT * FROM earlier', /Unknown table/u],
  ];
  for (const [sql, message] of invalid) {
    await assert.rejects(executor.execute(sql), message, sql);
  }
});

test('ROW_NUMBER, RANK, and DENSE_RANK handle partitions, ties, NULL keys, and stable row numbering', async (t) => {
  const executor = await fixture(t);
  const result = await executor.execute(`SELECT id,
      row_number() OVER (PARTITION BY grp ORDER BY score ASC NULLS LAST, id) AS rn,
      rank() OVER (PARTITION BY grp ORDER BY score ASC NULLS LAST) AS rank,
      dense_rank() OVER (PARTITION BY grp ORDER BY score ASC NULLS LAST) AS dense_rank
    FROM samples
    ORDER BY id`);
  assert.deepEqual(result.values, [
    [1, 1, 1, 1],
    [2, 2, 1, 1],
    [3, 3, 3, 2],
    [4, 4, 4, 3],
    [5, 1, 1, 1],
    [6, 2, 1, 1],
    [7, 3, 3, 2],
    [8, 1, 1, 1],
  ]);
});

test('all five aggregate window forms support empty OVER and SQL NULL semantics', async (t) => {
  const executor = await fixture(t);
  const result = await executor.execute(`SELECT id,
      sum(value) OVER () AS total,
      count(*) OVER () AS row_count,
      count(value) OVER () AS present,
      avg(value) OVER () AS average,
      min(value) OVER () AS minimum,
      max(value) OVER () AS maximum
    FROM samples WHERE id <= 4 ORDER BY id`);
  assert.deepEqual(result.values, [
    [1, 40, 4, 2, 20, 10, 30],
    [2, 40, 4, 2, 20, 10, 30],
    [3, 40, 4, 2, 20, 10, 30],
    [4, 40, 4, 2, 20, 10, 30],
  ]);
});

test('partitioned aggregate windows include peer groups and ignore NULL arguments', async (t) => {
  const executor = await fixture(t);
  const result = await executor.execute(`SELECT id,
      sum(value) OVER (PARTITION BY grp ORDER BY score ASC NULLS LAST) AS running_sum,
      count(value) OVER (PARTITION BY grp ORDER BY score ASC NULLS LAST) AS running_count,
      avg(value) OVER (PARTITION BY grp ORDER BY score ASC NULLS LAST) AS running_avg,
      min(value) OVER (PARTITION BY grp ORDER BY score ASC NULLS LAST) AS running_min,
      max(value) OVER (PARTITION BY grp ORDER BY score ASC NULLS LAST) AS running_max
    FROM samples WHERE grp = 'a' ORDER BY id`);
  assert.deepEqual(result.values, [
    [1, 10, 1, 10, 10, 10],
    [2, 10, 1, 10, 10, 10],
    [3, 40, 2, 20, 10, 30],
    [4, 40, 2, 20, 10, 30],
  ]);
});

test('empty OVER and partitioned windows distinguish whole partitions from ordered frames', async (t) => {
  const executor = await fixture(t);
  const result = await executor.execute(`SELECT id,
      count(*) OVER (PARTITION BY grp) AS members,
      sum(value) OVER (PARTITION BY grp) AS partition_sum,
      row_number() OVER () AS sequence,
      rank() OVER () AS all_tied,
      dense_rank() OVER () AS all_dense_tied
    FROM samples WHERE id <= 2 ORDER BY id`);
  assert.deepEqual(result.values, [
    [1, 2, 10, 1, 1, 1],
    [2, 2, 10, 2, 1, 1],
  ]);
});

test('CTEs and window functions return no rows for empty inputs without fabricating aggregates', async (t) => {
  const executor = await fixture(t);
  const result = await executor.execute(`WITH empty_samples AS (
      SELECT id, value FROM samples WHERE id < 0
    ), chained AS (
      SELECT * FROM empty_samples
    )
    SELECT id, count(*) OVER () AS row_count, sum(value) OVER () AS total,
      min(value) OVER () AS minimum, max(value) OVER () AS maximum
    FROM chained`);
  assert.deepEqual(result.values, []);
  assert.deepEqual(result.columns, ['id', 'row_count', 'total', 'minimum', 'maximum']);
  assert.equal(result.rowCount, 0);
});

test('window functions compose inside select expressions and outer ORDER BY', async (t) => {
  const executor = await fixture(t);
  const result = await executor.execute(`SELECT id,
      row_number() OVER (PARTITION BY grp ORDER BY id) * 10 AS position
    FROM samples WHERE id <= 6 ORDER BY position DESC, id`);
  assert.deepEqual(result.values, [
    [4, 40], [3, 30], [2, 20], [6, 20], [1, 10], [5, 10],
  ]);
});

test('EXPLAIN and EXPLAIN ANALYZE expose CTE scans and window operators with correct results', async (t) => {
  const executor = await fixture(t);
  const sql = `WITH selected AS (SELECT id, grp, value FROM samples WHERE id <= 4)
    SELECT id, min(value) OVER (PARTITION BY grp) AS minimum,
      max(value) OVER (PARTITION BY grp) AS maximum
    FROM selected ORDER BY id`;
  const explained = await executor.execute(`EXPLAIN ${sql}`);
  assert.match(explained.plan, /CteRef/u);
  assert.match(explained.plan, /physical=CteScan/u);
  assert.match(explained.plan, /Window/u);
  assert.match(explained.plan, /physical=Window/u);

  const analyzed = await executor.execute(`EXPLAIN ANALYZE ${sql}`);
  assert.deepEqual(analyzed.analyzed.values, [
    [1, 10, 30], [2, 10, 30], [3, 10, 30], [4, 10, 30],
  ]);
  assert.match(analyzed.plan, /Actual rows: 4/u);

  const optimized = optimizeQuery(sql);
  assert.equal(planNodes(optimized, 'Window').length, 1);
  assert.ok(planNodes(optimized, 'Window')[0] instanceof Window);
  assert.match(explainPlan(optimized), /min\(value\) OVER/u);
});

test('malformed CTE and window syntax fails with positioned SQL syntax errors', () => {
  const invalid = [
    'WITH AS (SELECT 1) SELECT 1',
    'WITH x AS SELECT 1 SELECT 1',
    'WITH x AS (SELECT 1 SELECT 1',
    'WITH x(n,) AS (SELECT 1) SELECT 1',
    'WITH x AS (SELECT 1), SELECT 1',
    'SELECT row_number() OVER (PARTITION id) FROM samples',
    'SELECT sum(value) OVER (ORDER id) FROM samples',
    'SELECT rank() OVER (ORDER BY)',
    'SELECT sum(value) OVER (',
  ];
  for (const sql of invalid) {
    assert.throws(() => parse(sql), (error) => {
      assert.ok(error instanceof SqlSyntaxError, sql);
      assert.ok(Number.isInteger(error.line));
      assert.ok(Number.isInteger(error.column));
      assert.match(error.message, /\^/u);
      return true;
    }, sql);
  }
});

test('invalid window function signatures produce structured execution errors', async (t) => {
  const executor = await fixture(t);
  const invalid = [
    'SELECT row_number(1) OVER () FROM samples',
    'SELECT rank(DISTINCT id) OVER () FROM samples',
    'SELECT sum() OVER () FROM samples',
    'SELECT count() OVER () FROM samples',
    'SELECT min(*) OVER () FROM samples',
    'SELECT median(value) OVER () FROM samples',
  ];
  for (const sql of invalid) {
    await assert.rejects(executor.execute(sql), QueryExecutionError, sql);
  }
});
