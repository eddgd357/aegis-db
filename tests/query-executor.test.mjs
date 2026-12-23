import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import {
  BATCH_SIZE,
  ColumnBatch,
  FilterOperator,
  HashAggregateOperator,
  HashJoinOperator,
  LimitOperator,
  ProjectOperator,
  QueryExecutionError,
  QueryExecutor,
  SetOpOperator,
  SortOperator,
  TableScanOperator,
  TopNOperator,
  WindowOperator,
} from '../src/query/executor.mjs';
import { PromQLExecutor, PromQLExecutionError } from '../src/query/promql-executor.mjs';

async function temporaryDirectory(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function openStore(t) {
  const directory = await temporaryDirectory(t, 'aegis-query-');
  const store = await LSMStore.open(directory, {
    backgroundFlush: false,
    backgroundCompaction: false,
  });
  t.after(() => store.close());
  return { store, directory, executor: new QueryExecutor(store, { batchSize: 64 }) };
}

async function fixture(t) {
  const context = await openStore(t);
  const { executor } = context;
  await executor.execute(`CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    team TEXT,
    score DOUBLE DEFAULT 0,
    active BOOLEAN DEFAULT TRUE
  )`);
  await executor.execute(`CREATE TABLE orders (
    id INTEGER PRIMARY KEY,
    user_id INTEGER,
    amount DOUBLE,
    note TEXT
  )`);
  await executor.execute(`INSERT INTO users (id, name, team, score, active) VALUES
    (1, 'Ada', 'core', 10, TRUE),
    (2, 'Bob', 'core', 20, TRUE),
    (3, 'Cyd', 'edge', NULL, FALSE),
    (4, 'Dee', NULL, 40, TRUE)`);
  await executor.execute(`INSERT INTO orders (id, user_id, amount, note) VALUES
    (10, 1, 5.5, 'a%b'),
    (11, 1, 15, 'abc'),
    (12, 2, 25, NULL),
    (13, 9, 35, 'orphan')`);
  return context;
}

function values(result) {
  return result.values;
}

function numeric(value) {
  return Number(value);
}

function closeTo(actual, expected, tolerance = 1e-8) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
}

async function promFixture(t) {
  const directory = await temporaryDirectory(t, 'aegis-promql-');
  const db = await TSDB.open(directory, { syncOnWrite: false, lookbackMs: 15_000 });
  t.after(() => db.close());
  await db.ingestBatch([
    { metric: 'requests', labels: { job: 'api', instance: 'a' }, timestamp: 0, value: 0 },
    { metric: 'requests', labels: { job: 'api', instance: 'a' }, timestamp: 10_000, value: 10 },
    { metric: 'requests', labels: { job: 'api', instance: 'a' }, timestamp: 20_000, value: 2 },
    { metric: 'requests', labels: { job: 'api', instance: 'a' }, timestamp: 30_000, value: 12 },
    { metric: 'requests', labels: { job: 'api', instance: 'b' }, timestamp: 30_000, value: 8 },
    { metric: 'requests', labels: { job: 'worker', instance: 'c' }, timestamp: 30_000, value: 4 },
    { metric: 'capacity', labels: { job: 'api', instance: 'a', zone: 'z1' }, timestamp: 30_000, value: 2 },
    { metric: 'capacity', labels: { job: 'api', instance: 'b', zone: 'z2' }, timestamp: 30_000, value: 4 },
    { metric: 'latency_bucket', labels: { job: 'api', le: '1' }, timestamp: 30_000, value: 5 },
    { metric: 'latency_bucket', labels: { job: 'api', le: '5' }, timestamp: 30_000, value: 10 },
    { metric: 'latency_bucket', labels: { job: 'api', le: '+Inf' }, timestamp: 30_000, value: 10 },
    { metric: 'gauge', labels: { job: 'api' }, timestamp: 0, value: 2 },
    { metric: 'gauge', labels: { job: 'api' }, timestamp: 10_000, value: 6 },
    { metric: 'gauge', labels: { job: 'api' }, timestamp: 20_000, value: 4 },
    { metric: 'gauge', labels: { job: 'api' }, timestamp: 30_000, value: 10 },
  ]);
  return { db, executor: new PromQLExecutor(db, { lookbackMs: 15_000, defaultStepMs: 10_000 }) };
}

test('ColumnBatch stores typed columns, null masks, and zero-copy selection vectors', () => {
  assert.equal(BATCH_SIZE, 1024);
  const source = new ColumnBatch({
    id: [1, 2, 3],
    score: [1.5, null, 3.5],
    name: ['a', null, 'c'],
  });
  assert.ok(source.columns.id instanceof Float64Array);
  assert.ok(source.columns.score instanceof Float64Array);
  assert.equal(source.isNull(1, 'score'), true);
  assert.deepEqual(source.getValue(1, 'score'), null);
  const selected = source.select([2, 0]);
  assert.equal(selected.columns.id, source.columns.id);
  assert.equal(selected.nullMasks.score, source.nullMasks.score);
  assert.deepEqual(selected.toRows(), [
    { id: 3, score: 3.5, name: 'c' },
    { id: 1, score: 1.5, name: 'a' },
  ]);
  const chained = selected.select([1]);
  assert.deepEqual(chained.toRows(), [{ id: 1, score: 1.5, name: 'a' }]);
  assert.throws(() => source.select([3]), RangeError);
});

test('standalone vector operators filter, project, hash aggregate, sort, limit, and set operations', async () => {
  const relation = {
    columns: [{ name: 'id', key: 'c0' }, { name: 'grp', key: 'c1' }],
    rows: [
      { c0: 3, c1: 'a' }, { c0: 1, c1: 'a' }, { c0: 2, c1: 'b' },
    ],
  };
  const filtered = await new FilterOperator(relation, (row) => row.c0 > 1).collect();
  assert.equal(filtered.rows.length, 2);
  const projected = await new ProjectOperator(filtered, [
    { expression: (row) => row.c0 * 2, alias: 'double' },
  ]).collect();
  assert.deepEqual(projected.rows.map((row) => row.c0), [6, 4]);
  const aggregated = await new HashAggregateOperator(relation, {
    groupBy: [(row) => row.c1],
    aggregates: [{ name: 'sum', args: [(row) => row.c0], alias: 'total' }],
  }).collect();
  assert.deepEqual(aggregated.rows, [{ c0: 'a', c1: 4 }, { c0: 'b', c1: 2 }]);
  const order = [{ expression: (row) => row.c0, direction: 'DESC' }];
  assert.deepEqual((await new SortOperator(relation, order).collect()).rows.map((row) => row.c0), [3, 2, 1]);
  assert.deepEqual((await new TopNOperator(relation, order, 1, 1).collect()).rows.map((row) => row.c0), [2]);
  assert.deepEqual((await new LimitOperator(relation, 1, 1).collect()).rows.map((row) => row.c0), [1]);
  const left = { columns: [{ name: 'x', key: 'c0' }], rows: [{ c0: 1 }, { c0: 2 }] };
  const right = { columns: [{ name: 'x', key: 'c0' }], rows: [{ c0: 2 }, { c0: 2 }] };
  assert.equal((await new SetOpOperator(left, right).collect()).rows.length, 2);
  assert.equal((await new SetOpOperator(left, right, { all: true }).collect()).rows.length, 4);
  assert.equal((await new SetOpOperator(left, right, { operator: 'INTERSECT' }).collect()).rows.length, 1);
  assert.equal((await new SetOpOperator(left, right, { operator: 'EXCEPT' }).collect()).rows.length, 1);
});

test('DDL enforces schema and constraints, IF EXISTS forms, and DROP TABLE', async (t) => {
  const { executor } = await openStore(t);
  assert.equal((await executor.execute('CREATE TABLE t (id INT PRIMARY KEY, value TEXT NOT NULL)')).affectedRows, 0);
  assert.equal((await executor.execute('CREATE TABLE IF NOT EXISTS t (id INT PRIMARY KEY, value TEXT NOT NULL)')).affectedRows, 0);
  await assert.rejects(executor.execute('CREATE TABLE t (id INT PRIMARY KEY)'), QueryExecutionError);
  await assert.rejects(executor.execute('INSERT INTO t (id, value) VALUES (1, NULL)'), /NOT NULL/);
  await executor.execute('INSERT INTO t (id, value) VALUES (1, \'ok\')');
  await assert.rejects(executor.execute('INSERT INTO t (id, value) VALUES (1, \'duplicate\')'), /Duplicate primary key/);
  await assert.rejects(executor.execute('INSERT INTO t (id, missing) VALUES (2, 1)'), /Unknown column/);
  assert.equal((await executor.execute('DROP TABLE IF EXISTS missing')).affectedRows, 0);
  assert.equal((await executor.execute('DROP TABLE t')).type, 'DROP TABLE');
  await assert.rejects(executor.execute('SELECT * FROM t'), /Unknown table/);
});

test('INSERT defaults, simultaneous UPDATE, filtered DELETE, and affected row counts', async (t) => {
  const { executor } = await fixture(t);
  await executor.execute('INSERT INTO users (id, name) VALUES (5, \'Eve\')');
  assert.deepEqual((await executor.execute('SELECT score, active FROM users WHERE id = 5')).rows, [{ score: 0, active: true }]);
  const updated = await executor.execute('UPDATE users SET score = id * 2, name = upper(name) WHERE id IN (1, 3, 5)');
  assert.equal(updated.affectedRows, 3);
  assert.deepEqual(values(await executor.execute('SELECT name, score FROM users WHERE id IN (1, 3, 5) ORDER BY id')), [
    ['ADA', 2], ['CYD', 6], ['EVE', 10],
  ]);
  assert.equal((await executor.execute('DELETE FROM users WHERE active = FALSE')).affectedRows, 1);
  assert.equal((await executor.execute('DELETE FROM users WHERE id < 0')).affectedRows, 0);
  assert.equal((await executor.execute('SELECT count(*) n FROM users')).rows[0].n, 4);
});

test('table scan emits multiple batches and applies primary-key range pushdown', async (t) => {
  const { executor, store } = await openStore(t);
  await executor.execute('CREATE TABLE numbers (id INTEGER PRIMARY KEY, payload TEXT)');
  const tuples = Array.from({ length: BATCH_SIZE + 50 }, (_, index) => `(${index + 1}, 'v${index + 1}')`).join(',');
  await executor.execute(`INSERT INTO numbers (id, payload) VALUES ${tuples}`);
  const schema = await executor._requireSchema('numbers');
  const scan = new TableScanOperator(store, schema, { batchSize: BATCH_SIZE, lowerBound: [1], upperBound: [1074] });
  await scan.open();
  const first = await scan.next();
  const second = await scan.next();
  assert.equal(first.size, BATCH_SIZE);
  assert.equal(second.size, 50);
  assert.equal(await scan.next(), null);
  await scan.close();
  assert.deepEqual(values(await executor.execute('SELECT id FROM numbers WHERE id >= 1060 AND id < 1070 ORDER BY id')), Array.from({ length: 10 }, (_, i) => [1060 + i]));
});

test('expression evaluator implements CASE, CAST, arithmetic, LIKE, IN, BETWEEN, and SQL NULL semantics', async (t) => {
  const { executor } = await fixture(t);
  const result = await executor.execute(`SELECT users.id,
    CASE WHEN score IS NULL THEN 'missing' WHEN score >= 20 THEN 'high' ELSE 'low' END AS grade,
    CAST(users.id AS TEXT) || '-' AS label,
    score + 2 AS added,
    note LIKE 'a%b' AS matched,
    users.id IN (1, 3, 8) AS included,
    score BETWEEN 5 AND 20 AS bounded
    FROM users LEFT JOIN orders ON users.id = orders.user_id AND orders.id = 10 ORDER BY users.id`);
  assert.deepEqual(values(result), [
    [1, 'low', '1-', 12, true, true, true],
    [2, 'high', '2-', 22, null, false, true],
    [3, 'missing', '3-', null, null, true, null],
    [4, 'high', '4-', 42, null, false, false],
  ]);
  const nulls = await executor.execute(`SELECT
    NULL = NULL AS a, NULL IS NULL AS b, NULL IS NOT NULL AS c,
    TRUE AND NULL AS d, FALSE AND NULL AS e, TRUE OR NULL AS f, FALSE OR NULL AS g,
    1 NOT IN (2, NULL) AS h, 1 IN (1, NULL) AS i,
    'a_c' LIKE 'a!_c' ESCAPE '!' AS j,
    CASE 2 WHEN 1 THEN 'x' WHEN 2 THEN 'y' END AS k,
    CAST('12.9' AS INTEGER) AS l, 5 / 0 AS m`);
  assert.deepEqual(nulls.rows, [{ a: null, b: true, c: false, d: null, e: false, f: true, g: null, h: null, i: true, j: true, k: 'y', l: 12, m: null }]);
});

test('scalar functions, numbered parameters, aliases, distinct, ordering, and limits work', async (t) => {
  const { executor } = await fixture(t);
  const result = await executor.execute(`SELECT DISTINCT upper(name) AS person, coalesce(score, -1) AS adjusted
    FROM users WHERE id >= $1 ORDER BY adjusted DESC NULLS LAST LIMIT 2 OFFSET 1`, [1]);
  assert.deepEqual(values(result), [['BOB', 20], ['ADA', 10]]);
  assert.deepEqual((await executor.execute("SELECT substr('abcdef', 2, 3) s, round(1.2345, 2) r, nullif(2, 2) n, greatest(1, 5, 3) g")).rows, [
    { s: 'bcd', r: 1.23, n: null, g: 5 },
  ]);
  await assert.rejects(executor.execute('SELECT * FROM users LIMIT -1'), /LIMIT and OFFSET/);
});

test('inner, left, right, full, cross, and USING joins preserve match and NULL rows', async (t) => {
  const { executor } = await fixture(t);
  assert.deepEqual(values(await executor.execute(`SELECT u.id, o.id FROM users u JOIN orders o ON u.id = o.user_id ORDER BY o.id`)), [[1, 10], [1, 11], [2, 12]]);
  assert.deepEqual(values(await executor.execute(`SELECT u.id, o.id FROM users u LEFT JOIN orders o ON u.id = o.user_id ORDER BY u.id, o.id`)), [[1, 10], [1, 11], [2, 12], [3, null], [4, null]]);
  assert.deepEqual(values(await executor.execute(`SELECT u.id, o.id FROM users u RIGHT JOIN orders o ON u.id = o.user_id ORDER BY o.id`)), [[1, 10], [1, 11], [2, 12], [null, 13]]);
  const full = await executor.execute('SELECT u.id uid, o.id oid FROM users u FULL JOIN orders o ON u.id = o.user_id ORDER BY oid, uid');
  assert.deepEqual(values(full), [[1, 10], [1, 11], [2, 12], [null, 13], [3, null], [4, null]]);
  assert.equal((await executor.execute('SELECT count(*) n FROM users CROSS JOIN orders')).rows[0].n, 16);
  assert.deepEqual(values(await executor.execute('SELECT id, amount FROM (SELECT 1 id, 50 amount) a JOIN (SELECT 1 id) b USING (id)')), [[1, 50]]);
});

test('GROUP BY, HAVING, DISTINCT aggregates, all five aggregates, and empty inputs work', async (t) => {
  const { executor } = await fixture(t);
  const result = await executor.execute(`SELECT team, count(*) n, count(DISTINCT score) unique_scores,
    sum(score) total, avg(score) average, min(score) minimum, max(score) maximum
    FROM users GROUP BY team HAVING sum(score) >= 20 ORDER BY team NULLS LAST`);
  assert.deepEqual(values(result), [
    ['core', 2, 2, 30, 15, 10, 20],
    [null, 1, 1, 40, 40, 40, 40],
  ]);
  assert.deepEqual((await executor.execute('SELECT count(*) n, sum(score) s, avg(score) a FROM users WHERE id < 0')).rows, [{ n: 0, s: null, a: null }]);
  assert.deepEqual(values(await executor.execute('SELECT count(DISTINCT team) n FROM users')), [[2]]);
});

test('window functions compute row numbers, ranks, frames, LAG, and LEAD', async (t) => {
  const { executor } = await openStore(t);
  await executor.execute('CREATE TABLE w (id INT PRIMARY KEY, grp TEXT, value INT)');
  await executor.execute("INSERT INTO w VALUES (1,'a',10),(2,'a',10),(3,'a',30),(4,'b',5),(5,'b',15)");
  const result = await executor.execute(`SELECT id,
    row_number() OVER (PARTITION BY grp ORDER BY value, id) rn,
    rank() OVER (PARTITION BY grp ORDER BY value) rank,
    dense_rank() OVER (PARTITION BY grp ORDER BY value) dense,
    sum(value) OVER (PARTITION BY grp ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) running,
    avg(value) OVER (PARTITION BY grp) average,
    count(*) OVER (PARTITION BY grp) members,
    lag(value) OVER (PARTITION BY grp ORDER BY id) previous,
    lead(value, 1, -1) OVER (PARTITION BY grp ORDER BY id) next_value
    FROM w ORDER BY id`);
  assert.deepEqual(values(result), [
    [1, 1, 1, 1, 10, 50 / 3, 3, null, 10],
    [2, 2, 1, 1, 20, 50 / 3, 3, 10, 30],
    [3, 3, 3, 2, 40, 50 / 3, 3, 10, -1],
    [4, 1, 1, 1, 5, 10, 2, null, 15],
    [5, 2, 2, 2, 20, 10, 2, 5, -1],
  ]);
});

test('CTEs, column aliases, scalar/correlated subqueries, IN, and EXISTS execute', async (t) => {
  const { executor } = await fixture(t);
  const result = await executor.execute(`WITH totals(user_id, total) AS (
      SELECT user_id, sum(amount) FROM orders GROUP BY user_id
    ), expensive AS (SELECT * FROM totals WHERE total > 10)
    SELECT u.name, e.total,
      (SELECT count(*) FROM orders o WHERE o.user_id = u.id) order_count
    FROM users u JOIN expensive e ON e.user_id = u.id
    WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)
      AND u.id IN (SELECT user_id FROM orders)
    ORDER BY u.id`);
  assert.deepEqual(values(result), [['Ada', 20.5, 2], ['Bob', 25, 1]]);
  assert.deepEqual(values(await executor.execute('SELECT (SELECT max(amount) FROM orders) max_amount')), [[35]]);
  assert.deepEqual(values(await executor.execute('SELECT (SELECT amount FROM orders WHERE id < 0) none')), [[null]]);
});

test('recursive CTE generates a finite series with UNION ALL', async (t) => {
  const { executor } = await openStore(t);
  const result = await executor.execute(`WITH RECURSIVE nums(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 6
  ) SELECT n FROM nums ORDER BY n`);
  assert.deepEqual(values(result), [[1], [2], [3], [4], [5], [6]]);
});

test('UNION, UNION ALL, INTERSECT, and EXCEPT apply set semantics', async (t) => {
  const { executor } = await openStore(t);
  assert.deepEqual(values(await executor.execute('SELECT 1 x UNION SELECT 1 UNION SELECT 2 ORDER BY x')), [[1], [2]]);
  assert.deepEqual(values(await executor.execute('SELECT 1 x UNION ALL SELECT 1 UNION ALL SELECT 2 ORDER BY x')), [[1], [1], [2]]);
  assert.deepEqual(values(await executor.execute('SELECT 1 x UNION ALL SELECT 2 INTERSECT SELECT 2 UNION ALL SELECT 3')), [[2], [3]]);
  assert.deepEqual(values(await executor.execute('SELECT 1 x UNION ALL SELECT 2 EXCEPT SELECT 2')), [[1]]);
});

test('secondary indexes persist, support lookups and uniqueness, and survive updates and deletes', async (t) => {
  const { executor } = await fixture(t);
  await executor.createIndex('users', 'name', { unique: true });
  await executor.createIndex('orders', ['user_id']);
  assert.deepEqual(values(await executor.execute("SELECT id FROM users WHERE name = 'Bob'")), [[2]]);
  assert.deepEqual(values(await executor.execute('SELECT id FROM orders WHERE user_id = 1 ORDER BY id')), [[10], [11]]);
  await assert.rejects(executor.execute("UPDATE users SET name = 'Ada' WHERE id = 2"), /Unique index/);
  await executor.execute("UPDATE users SET name = 'Robert' WHERE id = 2");
  assert.deepEqual(values(await executor.execute("SELECT id FROM users WHERE name = 'Robert'")), [[2]]);
  await executor.execute('DELETE FROM orders WHERE user_id = 1');
  assert.equal((await executor.execute('SELECT * FROM orders WHERE user_id = 1')).rows.length, 0);
  assert.equal(await executor.dropIndex('orders', 'orders_user_id_idx'), true);
  assert.equal(await executor.dropIndex('orders', 'missing'), false);
});

test('WHERE pushdown combines index equality, primary-key ranges, and residual predicates', async (t) => {
  const { executor } = await fixture(t);
  await executor.createIndex('users', 'name', { unique: true });
  await executor.createIndex('orders', ['user_id']);
  // Equality on a secondary index is answered from the index; the residual term still filters.
  assert.deepEqual(values(await executor.execute("SELECT id FROM users WHERE name = 'Bob' AND score >= 10")), [[2]]);
  assert.deepEqual(values(await executor.execute("SELECT id FROM users WHERE name = 'Bob' AND score >= 100")), []);
  // Range conjuncts on the primary key bound the scan while other terms stay in the filter.
  assert.deepEqual(values(await executor.execute('SELECT id FROM users WHERE id >= 2 AND id <= 4 AND active = TRUE ORDER BY id')), [[2], [4]]);
  assert.deepEqual(values(await executor.execute('SELECT id FROM users WHERE id BETWEEN 1 AND 3 AND team = \'core\' ORDER BY id')), [[1], [2]]);
  // Conjuncts referencing the joined table are not pushed into the base scan.
  assert.deepEqual(values(await executor.execute(
    "SELECT o.id FROM users u JOIN orders o ON o.user_id = u.id WHERE u.name = 'Ada' AND o.amount > 10",
  )), [[11]]);
  // Subquery conjuncts execute in the filter, not the scan.
  assert.deepEqual(values(await executor.execute(
    'SELECT id FROM users WHERE id IN (SELECT user_id FROM orders WHERE amount > 20) ORDER BY id',
  )), [[2]]);
});

test('LSM close and reopen preserves schemas, rows, indexes, and identical SELECT output', async (t) => {
  const directory = await temporaryDirectory(t, 'aegis-restart-');
  const options = { backgroundFlush: false, backgroundCompaction: false };
  let store = await LSMStore.open(directory, options);
  let executor = new QueryExecutor(store);
  await executor.execute('CREATE TABLE persisted (id INT PRIMARY KEY, value TEXT)');
  await executor.execute("INSERT INTO persisted VALUES (1,'one'),(2,'two')");
  await executor.createIndex('persisted', 'value');
  const expected = await executor.execute('SELECT * FROM persisted ORDER BY id');
  await store.close();
  store = await LSMStore.open(directory, options);
  t.after(() => store.close());
  executor = new QueryExecutor(store);
  const actual = await executor.execute('SELECT * FROM persisted ORDER BY id');
  assert.deepEqual(actual.rows, expected.rows);
  assert.deepEqual((await executor.execute("SELECT id FROM persisted WHERE value = 'two'")).rows, [{ id: 2 }]);
});

test('EXPLAIN returns physical operators and EXPLAIN ANALYZE executes the query', async (t) => {
  const { executor } = await fixture(t);
  const explain = await executor.execute('EXPLAIN SELECT u.name, sum(o.amount) total FROM users u JOIN orders o ON u.id = o.user_id WHERE u.id = 1 GROUP BY u.name ORDER BY total');
  assert.match(explain.plan, /HashAggregate/);
  assert.match(explain.plan, /Join/);
  assert.match(explain.plan, /IndexScan/);
  const analyzed = await executor.execute('EXPLAIN ANALYZE SELECT name FROM users WHERE id = 1');
  assert.match(analyzed.plan, /Actual rows: 1/);
  assert.deepEqual(analyzed.analyzed.rows, [{ name: 'Ada' }]);
});

test('PromQL instant, range, scalar, selector matchers, offset, and @ modifier work', async (t) => {
  const { executor } = await promFixture(t);
  const instant = await executor.executeInstant('requests{job="api",instance=~"a|b"}', { time: 30_000 });
  assert.equal(instant.resultType, 'vector');
  assert.deepEqual(instant.result.map((entry) => entry.value), [[30, '12'], [30, '8']]);
  const range = await executor.executeRange('requests{instance="a"}', { start: 0, end: 30_000, step: 10_000 });
  assert.equal(range.resultType, 'matrix');
  assert.deepEqual(range.result[0].values, [[0, '0'], [10, '10'], [20, '2'], [30, '12']]);
  assert.deepEqual((await executor.executeInstant('2 + 3 * 4', { time: 1000 })).result, [1, '14']);
  assert.deepEqual((await executor.executeInstant('requests{instance="a"} offset 10s', { time: 30_000 })).result[0].value, [30, '2']);
  assert.deepEqual((await executor.executeInstant('requests{instance="a"} @ 10', { time: 30_000 })).result[0].value, [10, '10']);
});

test('PromQL rate handles counter resets; irate, increase, delta, deriv, and over-time functions work', async (t) => {
  const { executor } = await promFixture(t);
  const rateResult = await executor.executeInstant('rate(requests{instance="a"}[30s])', { time: 30_000 });
  closeTo(numeric(rateResult.result[0].value[1]), 22 / 30);
  closeTo(numeric((await executor.executeInstant('increase(requests{instance="a"}[30s])', { time: 30_000 })).result[0].value[1]), 22);
  closeTo(numeric((await executor.executeInstant('irate(requests{instance="a"}[30s])', { time: 30_000 })).result[0].value[1]), 1);
  closeTo(numeric((await executor.executeInstant('delta(gauge[30s])', { time: 30_000 })).result[0].value[1]), 8);
  closeTo(numeric((await executor.executeInstant('deriv(gauge[30s])', { time: 30_000 })).result[0].value[1]), 0.22);
  assert.equal((await executor.executeInstant('sum_over_time(gauge[30s])', { time: 30_000 })).result[0].value[1], '22');
  assert.equal((await executor.executeInstant('avg_over_time(gauge[30s])', { time: 30_000 })).result[0].value[1], '5.5');
  assert.equal((await executor.executeInstant('min_over_time(gauge[30s])', { time: 30_000 })).result[0].value[1], '2');
  assert.equal((await executor.executeInstant('max_over_time(gauge[30s])', { time: 30_000 })).result[0].value[1], '10');
  assert.equal((await executor.executeInstant('count_over_time(gauge[30s])', { time: 30_000 })).result[0].value[1], '4');
  assert.equal((await executor.executeInstant('rate(requests{instance="b"}[30s])', { time: 30_000 })).result.length, 0);
});

test('histogram_quantile groups histograms and interpolates cumulative buckets', async (t) => {
  const { executor } = await promFixture(t);
  const result = await executor.executeInstant('histogram_quantile(0.5, latency_bucket)', { time: 30_000 });
  assert.deepEqual(result.result, [{ metric: { job: 'api' }, value: [30, '1'] }]);
  assert.equal((await executor.executeInstant('histogram_quantile(1, latency_bucket)', { time: 30_000 })).result[0].value[1], '5');
});

test('PromQL aggregations support by, without, topk, bottomk, quantile, and count', async (t) => {
  const { executor } = await promFixture(t);
  const sum = await executor.executeInstant('sum by (job) (requests)', { time: 30_000 });
  assert.deepEqual(sum.result, [
    { metric: { job: 'api' }, value: [30, '20'] },
    { metric: { job: 'worker' }, value: [30, '4'] },
  ]);
  assert.deepEqual((await executor.executeInstant('sum without (instance) (requests{job="api"})', { time: 30_000 })).result, [{ metric: { job: 'api' }, value: [30, '20'] }]);
  assert.equal((await executor.executeInstant('count(requests)', { time: 30_000 })).result[0].value[1], '3');
  assert.deepEqual((await executor.executeInstant('topk(1, requests)', { time: 30_000 })).result[0].value[1], '12');
  assert.deepEqual((await executor.executeInstant('bottomk(1, requests)', { time: 30_000 })).result[0].value[1], '4');
  assert.equal((await executor.executeInstant('quantile(0.5, requests)', { time: 30_000 })).result[0].value[1], '8');
});

test('PromQL binary arithmetic, comparisons, bool, set operators, and scalar-vector operations work', async (t) => {
  const { executor } = await promFixture(t);
  assert.deepEqual((await executor.executeInstant('requests{instance="b"} * 2', { time: 30_000 })).result[0].value, [30, '16']);
  assert.equal((await executor.executeInstant('requests > 7', { time: 30_000 })).result.length, 2);
  assert.deepEqual((await executor.executeInstant('requests{instance="c"} > bool 7', { time: 30_000 })).result[0].value, [30, '0']);
  assert.equal((await executor.executeInstant('requests and on(job, instance) capacity', { time: 30_000 })).result.length, 2);
  assert.equal((await executor.executeInstant('requests unless on(job, instance) capacity', { time: 30_000 })).result.length, 1);
  assert.equal((await executor.executeInstant('requests or on(job, instance) capacity', { time: 30_000 })).result.length, 3);
});

test('PromQL on/group_left and group_right copy labels and respect vector cardinality', async (t) => {
  const { executor } = await promFixture(t);
  const left = await executor.executeInstant('requests / on(job, instance) group_left(zone) capacity', { time: 30_000 });
  assert.deepEqual(left.result, [
    { metric: { job: 'api', instance: 'a', zone: 'z1' }, value: [30, '6'] },
    { metric: { job: 'api', instance: 'b', zone: 'z2' }, value: [30, '2'] },
  ]);
  const right = await executor.executeInstant('capacity * on(job, instance) group_right() requests', { time: 30_000 });
  assert.deepEqual(right.result.map((entry) => entry.value), [[30, '24'], [30, '32']]);
  const ignored = await executor.executeInstant('sum by(job) (requests) / on(job) group_left() sum by(job) (capacity)', { time: 30_000 });
  assert.equal(ignored.result[0].value[1], '3.3333333333333335');
});

test('PromQL subqueries and range aggregation feed later instant expressions', async (t) => {
  const { executor } = await promFixture(t);
  const result = await executor.executeInstant('avg_over_time((requests{instance="a"})[30s:10s] @ 30)', { time: 30_000 });
  assert.equal(result.result[0].value[1], '6');
  const range = await executor.executeRange('sum by(job) (requests)', { start: 20_000, end: 30_000, step: 10_000 });
  assert.equal(range.resultType, 'matrix');
  assert.equal(range.result.length, 2);
});

test('PromQL rejects invalid result shapes, unsupported functions, and many-to-many matches', async (t) => {
  const { executor } = await promFixture(t);
  await assert.rejects(executor.executeInstant('requests[1m]', { time: 30_000 }), PromQLExecutionError);
  await assert.rejects(executor.executeInstant('not_a_function(requests)', { time: 30_000 }), /Unsupported PromQL function/);
  await assert.rejects(executor.executeInstant('requests + on(job) capacity', { time: 30_000 }), /Many-to-many|one side/);
  await assert.rejects(executor.executeRange('requests', { start: 2, end: 1, step: 1 }), /start must not exceed/);
});
