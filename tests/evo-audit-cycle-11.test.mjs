import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphCorruptionError, GraphStore } from '../src/graph/graph-store.mjs';
import { executePattern } from '../src/graph/pattern-query.mjs';
import {
  ColumnBatch,
  QueryExecutionError,
  QueryExecutor,
  VectorOperator,
  evaluateExpression,
} from '../src/query/executor.mjs';
import { EquiDepthHistogram, foldExpression } from '../src/query/optimizer.mjs';
import { PromQLExecutionError, PromQLExecutor } from '../src/query/promql-executor.mjs';
import { parsePromQL, PromQLSyntaxError } from '../src/query/promql-parser.mjs';
import { parseExpression } from '../src/query/sql-parser.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';

async function openStore(t) {
  const directory = await mkdtemp(join(tmpdir(), 'aegis-audit-c11-'));
  const store = await LSMStore.open(directory, { backgroundFlush: false, backgroundCompaction: false });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return store;
}

function numericLiteral(value) {
  return { type: 'NumberLiteral', value, raw: String(value) };
}

test('SQL mutations serialize validation and writes across executors sharing a store', async (t) => {
  const store = await openStore(t);
  const first = new QueryExecutor(store);
  const second = new QueryExecutor(store);
  const created = await Promise.allSettled([
    first.execute('CREATE TABLE users (id INT PRIMARY KEY, email TEXT)'),
    second.execute('CREATE TABLE users (id INT PRIMARY KEY, email TEXT)'),
  ]);
  assert.equal(created.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(created.filter((result) => result.status === 'rejected').length, 1);
  await first.createIndex('users', 'email', { unique: true });

  const primaryRace = await Promise.allSettled([
    first.execute("INSERT INTO users VALUES (1, 'first@example.test')"),
    second.execute("INSERT INTO users VALUES (1, 'second@example.test')"),
  ]);
  assert.equal(primaryRace.filter((result) => result.status === 'fulfilled').length, 1);
  assert.ok(primaryRace.some((result) => result.status === 'rejected'
    && result.reason instanceof QueryExecutionError && /Duplicate primary key/.test(result.reason.message)));
  assert.equal((await first.execute('SELECT * FROM users')).rowCount, 1);

  const uniqueRace = await Promise.allSettled([
    first.execute("INSERT INTO users VALUES (2, 'shared@example.test')"),
    second.execute("INSERT INTO users VALUES (3, 'shared@example.test')"),
  ]);
  assert.equal(uniqueRace.filter((result) => result.status === 'fulfilled').length, 1);
  assert.ok(uniqueRace.some((result) => result.status === 'rejected'
    && result.reason instanceof QueryExecutionError && /Unique index constraint/.test(result.reason.message)));
  assert.equal((await first.execute('SELECT * FROM users')).rowCount, 2);

  const afterFailure = await second.execute("INSERT INTO users VALUES (4, 'after@example.test')");
  assert.equal(afterFailure.affectedRows, 1);
  const ids = (await first.execute('SELECT id FROM users ORDER BY id')).values.flat();
  assert.equal(ids.length, 3);
  assert.ok(ids.includes(1) && ids.includes(4));
  assert.ok(ids.includes(2) || ids.includes(3));
});

test('optimizer comparisons and histograms preserve exact mixed numeric equality', () => {
  const equal = {
    type: 'BinaryExpression', operator: '=', left: numericLiteral(1n), right: numericLiteral(1),
  };
  assert.equal(foldExpression(equal).value, true);
  const unequal = {
    type: 'BinaryExpression', operator: '=', left: numericLiteral(9_007_199_254_740_993n), right: numericLiteral(9_007_199_254_740_992),
  };
  assert.equal(foldExpression(unequal).value, false);

  const histogram = new EquiDepthHistogram([1, 1n, 9_007_199_254_740_992, 9_007_199_254_740_993n]);
  assert.equal(histogram.equals(1), 0.5);
  assert.equal(histogram.equals(1n), 0.5);
  assert.equal(histogram.equals(9_007_199_254_740_993n), 0.25);
  assert.equal(histogram.estimateNDV(), 3);
});

test('SQL ROUND handles extreme decimal places and scaled values without NaN', async () => {
  assert.equal(await evaluateExpression(parseExpression('round(1, 400)')), 1);
  assert.equal(await evaluateExpression(parseExpression('round(1, -400)')), 0);
  assert.ok(Object.is(await evaluateExpression(parseExpression('round(-1, -400)')), -0));
  assert.equal(await evaluateExpression(parseExpression('round(1e308, 2)')), 1e308);
  assert.equal(await evaluateExpression(parseExpression('round(1.25, 1)')), 1.3);
  assert.equal(await evaluateExpression(parseExpression('round(125, -2)')), 100);
  await assert.rejects(evaluateExpression(parseExpression('round(1, 0.5)')), (error) => (
    error instanceof QueryExecutionError && /safe integer/.test(error.message)
  ));
});

test('vector collection handles batches larger than the argument-spreading limit', async () => {
  const size = 130_000;
  class LargeBatchOperator extends VectorOperator {
    async next() {
      if (this.done) return null;
      this.done = true;
      return new ColumnBatch({ value: new Array(size).fill(7) });
    }
  }
  const relation = await new LargeBatchOperator().collect();
  assert.equal(relation.rows.length, size);
  assert.equal(relation.rows[0].value, 7);
  assert.equal(relation.rows.at(-1).value, 7);
});

test('PromQL means and interpolated quantiles avoid opposite-extreme overflow', async () => {
  const values = [Number.MAX_VALUE, -Number.MAX_VALUE];
  const tsdb = {
    options: {},
    queryLatest: () => values.map((value) => ({
      labels: { __name__: 'metric' }, samples: [{ timestamp: 0, value }],
    })),
  };
  const executor = new PromQLExecutor(tsdb);
  assert.equal((await executor.executeInstant('avg(metric)', { time: 0 })).result[0].value[1], '0');
  assert.equal((await executor.executeInstant('quantile(0.5, metric)', { time: 0 })).result[0].value[1], '0');
  assert.equal((await executor.executeInstant('quantile(0, metric)', { time: 0 })).result[0].value[1], String(-Number.MAX_VALUE));
  assert.equal((await executor.executeInstant('quantile(1, metric)', { time: 0 })).result[0].value[1], String(Number.MAX_VALUE));
});

test('PromQL functions enforce arity with structured execution errors', async () => {
  const executor = new PromQLExecutor({ options: {}, queryLatest: () => [] });
  const invalid = [
    'time(1)',
    'sort()',
    'sort_desc(vector(1), 2)',
    'timestamp()',
    'abs(vector(1), 2)',
    'clamp(vector(1))',
    'clamp_min(vector(1))',
    'clamp_max(vector(1), 0, 1)',
  ];
  for (const query of invalid) {
    await assert.rejects(executor.executeInstant(query, { time: 0 }), (error) => (
      error instanceof PromQLExecutionError && /expects|argument count/.test(error.message)
    ), query);
  }
  assert.equal((await executor.executeInstant('time()', { time: 0 })).result[1], '0');
  assert.equal((await executor.executeInstant('abs(vector(-1))', { time: 0 })).result[0].value[1], '1');
  assert.equal((await executor.executeInstant('round(vector(1.25), 0.1)', { time: 0 })).result[0].value[1], '1.3');
  assert.equal((await executor.executeInstant('clamp(vector(5), 0, 1)', { time: 0 })).result[0].value[1], '1');
});

test('PromQL rejects overflowing numeric literals and stops subqueries at safe timestamps', async () => {
  assert.throws(() => parsePromQL('1e999'), (error) => (
    error instanceof PromQLSyntaxError && /finite range/.test(error.message)
  ));
  assert.throws(() => parsePromQL(`0x${'f'.repeat(400)}`), PromQLSyntaxError);
  assert.equal(parsePromQL('Inf').value, Number.POSITIVE_INFINITY);

  const executor = new PromQLExecutor({ options: {}, queryLatest: () => [] });
  const result = await executor.executeInstant('count_over_time(vector(1)[1ms:2ms])', {
    time: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(result.result[0].value[1], '1');
});

test('graph pattern keys are structural and delimiter-safe', () => {
  const graph = new GraphStore();
  graph.addVertex('a', 'item', { value: ['a,string:b'] });
  graph.addVertex('b', 'item', { value: ['a', 'b'] });
  const distinct = executePattern(graph, 'MATCH (n:item) RETURN DISTINCT n.value AS value');
  assert.deepEqual(distinct, [{ value: ['a,string:b'] }, { value: ['a', 'b'] }]);
  const counted = executePattern(graph, 'MATCH (n:item) RETURN count(DISTINCT n.value) AS count');
  assert.deepEqual(counted, [{ count: 2 }]);

  const grouped = executePattern(
    graph,
    'MATCH (n:item) RETURN n.value AS value, count(*) AS count ORDER BY value',
  );
  assert.equal(grouped.length, 2);
  assert.deepEqual(grouped.map((row) => row.count), [1, 1]);
});

test('graph automatic edge IDs fail cleanly at exhaustion without corrupting snapshots', () => {
  const graph = new GraphStore();
  graph.addVertex('a');
  graph.addVertex('b');
  graph._nextEdgeNumber = Number.MAX_SAFE_INTEGER - 1;
  const edge = graph.connect('a', 'b', 'next');
  assert.equal(edge.id, `e${Number.MAX_SAFE_INTEGER - 1}`);
  assert.throws(() => graph.connect('b', 'a', 'next'), /edge ID space is exhausted/);
  assert.equal(graph.edgeCount, 1);

  graph.addEdge(`e${Number.MAX_SAFE_INTEGER}`, 'b', 'a', 'next');
  const snapshot = graph.toJSON();
  snapshot.nextEdgeNumber = Number.MAX_SAFE_INTEGER;
  assert.throws(() => GraphStore.fromJSON(snapshot), (error) => (
    error instanceof GraphCorruptionError && /exhausted/.test(error.cause?.message ?? '')
  ));
});
