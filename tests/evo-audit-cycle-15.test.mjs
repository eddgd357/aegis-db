import test from 'node:test';
import assert from 'node:assert/strict';

import { executePattern } from '../src/graph/pattern-query.mjs';
import { ColumnBatch } from '../src/query/executor.mjs';
import { PromQLExecutionError, PromQLExecutor } from '../src/query/promql-executor.mjs';
import { parse } from '../src/query/sql-parser.mjs';
import { BM25Index } from '../src/search/bm25-index.mjs';

const FAN_OUT = 130_000;

test('BM25 direct AST execution rejects cycles and excessive depth but permits shared nodes', () => {
  const index = new BM25Index();
  index.addDocument('document', 'cat', null);

  const cyclic = { type: 'not', child: null };
  cyclic.child = cyclic;
  assert.throws(() => index._searchAst(cyclic), /must not contain cycles/u);

  let deep = { type: 'term', term: 'cat' };
  for (let depth = 0; depth <= 200; depth += 1) deep = { type: 'not', child: deep };
  assert.throws(() => index._searchAst(deep), /maximum nesting depth of 200/u);

  const shared = { type: 'term', term: 'cat' };
  const results = index._searchAst({ type: 'or', left: shared, right: shared });
  assert.deepEqual(results.map((result) => result.id), ['document']);
});

test('graph pattern materialization handles more matches than the argument-list limit', () => {
  const vertex = { id: 'vertex', labels: [], properties: {} };
  const edges = Array.from({ length: FAN_OUT }, (_, index) => ({
    id: `edge-${index}`,
    source: vertex.id,
    target: vertex.id,
    label: 'loop',
    properties: {},
    directed: true,
  }));
  const graph = {
    getVertices: () => [vertex],
    getVertex: (id) => id === vertex.id ? vertex : null,
    outEdges: (id) => id === vertex.id ? edges : [],
  };

  const rows = executePattern(graph, 'MATCH (n)-[r:loop]->(m) RETURN id(r) AS id');
  assert.equal(rows.length, FAN_OUT);
  assert.equal(rows[0].id, 'edge-0');
  assert.equal(rows.at(-1).id, `edge-${FAN_OUT - 1}`);
});

test('PromQL topk and bottomk materialize large groups without argument spreading', async () => {
  const series = Array.from({ length: FAN_OUT }, (_, index) => ({
    labels: { __name__: 'metric', id: String(index) },
    samples: [{ timestamp: 0, value: index }],
  }));
  const executor = new PromQLExecutor({ options: {}, queryLatest: () => series });

  const top = await executor.executeInstant(`topk(${FAN_OUT}, metric)`, { time: 0 });
  assert.equal(top.result.length, FAN_OUT);
  assert.equal(top.result[0].value[1], String(FAN_OUT - 1));
  assert.equal(top.result.at(-1).value[1], '0');

  const bottom = await executor.executeInstant('bottomk(2, metric)', { time: 0 });
  assert.deepEqual(bottom.result.map((sample) => sample.value[1]), ['0', '1']);
});

test('PromQL range and nested subquery evaluation share a configurable point budget', async () => {
  let reads = 0;
  const tsdb = {
    options: {},
    queryLatest: () => {
      reads += 1;
      return [{ labels: { __name__: 'metric' }, samples: [{ timestamp: 0, value: 1 }] }];
    },
  };
  const executor = new PromQLExecutor(tsdb, { maxEvaluationPoints: 5 });

  await assert.rejects(
    executor.executeRange('count_over_time(metric[1ms:1ms])', { start: 0, end: 2, step: 1 }),
    (error) => error instanceof PromQLExecutionError && /maximum of 5 points/u.test(error.message),
  );
  assert.equal(reads, 3);

  reads = 0;
  const result = await executor.executeRange('count_over_time(metric[1ms:1ms])', {
    start: 0, end: 2, step: 1, maxEvaluationPoints: 9,
  });
  assert.equal(reads, 6);
  assert.deepEqual(result.result[0].values, [[0, '2'], [0.001, '2'], [0.002, '2']]);

  await assert.rejects(
    executor.executeInstant('count_over_time(metric[6ms:1ms])', { time: 6 }),
    PromQLExecutionError,
  );
  assert.throws(() => new PromQLExecutor(tsdb, { maxEvaluationPoints: 0 }), PromQLExecutionError);
  await assert.rejects(executor.executeInstant('1', { time: 0, maxEvaluationPoints: Infinity }), PromQLExecutionError);
});

test('column batches preserve arbitrary bigint values and validate selection indices', () => {
  const values = [
    0n,
    -(1n << 63n),
    (1n << 63n) - 1n,
    -(1n << 63n) - 1n,
    1n << 63n,
    1n << 64n,
    null,
  ];
  const batch = new ColumnBatch({ value: values });
  assert.ok(Array.isArray(batch.getColumn('value')));
  assert.deepEqual(batch.toRows().map((row) => row.value), values);
  for (let row = 0; row < values.length; row += 1) assert.equal(batch.getValue(row, 'value'), values[row]);

  const selected = new ColumnBatch({ value: [10n, 20n, 30n] }, { selection: [2, 0] });
  assert.ok(selected.getColumn('value') instanceof BigInt64Array);
  assert.deepEqual(selected.toRows(), [{ value: 30n }, { value: 10n }]);

  for (const selection of [[0.5], [-1], [3], [2 ** 32], [Number.NaN]]) {
    assert.throws(() => new ColumnBatch({ value: [1, 2, 3] }, { selection }), RangeError);
  }
  for (const length of [-1, 1.5, 2 ** 32]) {
    assert.throws(() => new ColumnBatch({}, { length }), RangeError);
  }
});

test('SQL ORDER BY lists do not depend on function argument limits', () => {
  const terms = new Array(FAN_OUT).fill('1').join(', ');
  const statement = parse(`SELECT 1 ORDER BY ${terms}`);
  assert.equal(statement.orderBy.length, FAN_OUT);
  assert.equal(statement.orderBy[0].expression.value, 1);
  assert.equal(statement.orderBy.at(-1).expression.value, 1);
});
