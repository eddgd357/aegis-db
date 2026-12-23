import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphCycleError, stronglyConnectedComponents, topologicalSort } from '../src/graph/algorithms.mjs';
import { GraphStore, GraphStoreError } from '../src/graph/graph-store.mjs';
import { executePattern, parsePatternQuery } from '../src/graph/pattern-query.mjs';
import { BM25Index } from '../src/search/bm25-index.mjs';
import { evaluateExpression, QueryExecutionError, QueryExecutor } from '../src/query/executor.mjs';
import { HybridQuery } from '../src/query/hybrid-query.mjs';
import { CostBasedOptimizer, foldExpression, Scan } from '../src/query/optimizer.mjs';
import { PromQLExecutionError, PromQLExecutor } from '../src/query/promql-executor.mjs';
import { formatPromQL, parsePromQL, PromQLSyntaxError } from '../src/query/promql-parser.mjs';
import { astToSql, parse, parseExpression, SqlSyntaxError } from '../src/query/sql-parser.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';

async function temporaryDirectory(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function openExecutor(t) {
  const directory = await temporaryDirectory(t, 'aegis-audit-c7-');
  const store = await LSMStore.open(directory, { backgroundFlush: false, backgroundCompaction: false });
  t.after(() => store.close());
  return new QueryExecutor(store);
}

/** Builds a cyclic object distinct from any other cyclic object. */
function cyclicObject() {
  const value = { tag: 'cyclic' };
  value.self = value;
  return value;
}

/** Builds an acyclic but extremely deeply nested value. */
function deepValue(depth) {
  let value = 1;
  for (let index = 0; index < depth; index += 1) value = [value];
  return value;
}

test('bigint arithmetic evaluates with exact integer semantics', async () => {
  const cases = [
    ['9007199254740993 + 1', 9007199254740994n],
    ['9007199254740993 - 3', 9007199254740990n],
    ['9007199254740993 * 2', 18014398509481986n],
    ['9007199254740993 % 7', 9007199254740993n % 7n],
    ['9007199254740993 / 2', 4503599627370496n],
    ['1 + 2', 3],
    ['5 / 2', 2.5],
    ['9007199254740993 / 0', null],
    ['9007199254740993 % 0', null],
    ['9007199254740993 || \'x\'', '9007199254740993x'],
  ];
  for (const [source, expected] of cases) {
    const actual = await evaluateExpression(parseExpression(source));
    assert.ok(Object.is(actual, expected), `${source} => ${actual}, expected ${expected}`);
  }
  assert.ok(Object.is(
    await evaluateExpression(parseExpression('9007199254740993 + 1')),
    9007199254740994n,
  ), 'addition beyond 2^53 stays exact instead of rounding to a double');
});

test('bigint math functions reject mixed operands cleanly and stay exact', async () => {
  assert.ok(Object.is(await evaluateExpression(parseExpression('abs(-9007199254740993)')), 9007199254740993n));
  assert.ok(Object.is(await evaluateExpression(parseExpression('ceil(9007199254740993)')), 9007199254740993n));
  assert.ok(Object.is(await evaluateExpression(parseExpression('floor(9007199254740993)')), 9007199254740993n));
  assert.ok(Object.is(await evaluateExpression(parseExpression('round(9007199254740993)')), 9007199254740993n));
  assert.ok(Object.is(await evaluateExpression(parseExpression('power(9007199254740993, 2)')), 9007199254740993n ** 2n));
  assert.ok(Object.is(await evaluateExpression(parseExpression('power(2, 10)')), 1024n));
  assert.equal(await evaluateExpression(parseExpression('power(2, -2)')), 0.25);
  assert.equal(await evaluateExpression(parseExpression('power(4, 0.5)')), 2);
  assert.equal(await evaluateExpression(parseExpression('mod(7, 0)')), null);
  assert.ok(Object.is(await evaluateExpression(parseExpression('mod(9007199254740993, 7)')), 9007199254740993n % 7n));
  // A huge bigint exponent must not allocate an impossible BigInt.
  assert.equal(await evaluateExpression(parseExpression('power(2, 9007199254740993)')), Infinity);
  await assert.rejects(
    evaluateExpression(parseExpression('9007199254740993 + 1.5')),
    (error) => error instanceof QueryExecutionError && /bigint/.test(error.message),
  );
  await assert.rejects(
    evaluateExpression(parseExpression('power(9007199254740993, 0.5)')),
    (error) => error instanceof QueryExecutionError && /bigint/.test(error.message),
  );
});

test('bigint aggregates and casts through the executor stay exact or fail cleanly', async (t) => {
  const executor = await openExecutor(t);
  await executor.execute('CREATE TABLE amounts (id INT PRIMARY KEY, total BIGINT)');
  await executor.execute('INSERT INTO amounts VALUES (1, 9007199254740991), (2, 9007199254740991)');
  const summed = await executor.execute('SELECT SUM(total) AS s FROM amounts');
  assert.equal(summed.rows[0].s, 18014398509481982, 'SUM keeps exact integer results');
  const averaged = await executor.execute('SELECT AVG(total) AS a FROM amounts');
  assert.equal(averaged.rows[0].a, 9007199254740991);
  const literalSum = await executor.execute('SELECT SUM(9007199254740993) AS s');
  assert.ok(Object.is(literalSum.rows[0].s, 9007199254740993n), 'SUM over a bigint literal no longer throws a raw TypeError');
  const minMax = await executor.execute('SELECT MIN(total) AS lo, MAX(total) AS hi FROM amounts');
  assert.deepEqual(minMax.rows, [{ lo: 9007199254740991, hi: 9007199254740991 }]);
  await assert.rejects(
    executor.execute('INSERT INTO amounts VALUES (3, 9007199254740993)'),
    (error) => error instanceof QueryExecutionError
      && error.message.includes('Cannot cast 9007199254740993n to BIGINT'),
  );
  await assert.rejects(
    executor.execute('SELECT SUM(9007199254740993) + 0.5 AS s'),
    (error) => error instanceof QueryExecutionError && /bigint/.test(error.message),
  );
});

test('constant folding defers bigint arithmetic to the executor', () => {
  const folded = foldExpression(parseExpression('9007199254740993 + 1'));
  assert.equal(folded.type, 'BinaryExpression', 'bigint arithmetic is not folded into a rounded double');
  assert.equal(typeof folded.left.value, 'bigint');
  assert.equal(folded.right.value, 1);
  assert.equal(foldExpression(parseExpression('9007199254740993 = 9007199254740993')).value, true);
  assert.equal(foldExpression(parseExpression('1 + 2')).value, 3);
  const cast = foldExpression(parseExpression('CAST(9007199254740993 AS BIGINT)'));
  assert.equal(cast.type, 'CastExpression', 'lossy bigint casts are left for the executor to reject');
});

test('stored values are validated instead of crashing row serialization', async (t) => {
  const executor = await openExecutor(t);
  await executor.execute('CREATE TABLE docs (id INT PRIMARY KEY, body JSONB, note FOO)');
  await assert.rejects(
    executor.execute('INSERT INTO docs VALUES (1, $1, $2)', [cyclicObject(), 'ok']),
    (error) => error instanceof QueryExecutionError && /cycles?/.test(error.message),
  );
  await assert.rejects(
    executor.execute('INSERT INTO docs VALUES (2, $1, $2)', [deepValue(500_000), 'ok']),
    (error) => error instanceof QueryExecutionError && /nesting depth/.test(error.message),
  );
  await assert.rejects(
    executor.execute('INSERT INTO docs VALUES (3, $1, $2)', [{ big: 5n }, 'ok']),
    (error) => error instanceof QueryExecutionError && /bigint/.test(error.message),
  );
  await assert.rejects(
    executor.execute('INSERT INTO docs VALUES (4, $1, $2)', ['{not json', 'ok']),
    (error) => error instanceof QueryExecutionError && /Cannot cast/.test(error.message),
  );
  const written = await executor.execute('INSERT INTO docs VALUES (5, $1, $2)', [{ nested: [1, 2] }, 42]);
  assert.equal(written.affectedRows, 1);
  const read = await executor.execute('SELECT body, note FROM docs WHERE id = 5');
  assert.deepEqual(read.rows, [{ body: { nested: [1, 2] }, note: 42 }]);
});

test('result keys reject cyclic and excessively deep parameter values', async (t) => {
  const executor = await openExecutor(t);
  await assert.rejects(
    executor.execute('SELECT DISTINCT $1 AS v', [cyclicObject()]),
    (error) => error instanceof QueryExecutionError && /cyclic/.test(error.message),
  );
  await assert.rejects(
    executor.execute('SELECT DISTINCT $1 AS v', [deepValue(500_000)]),
    (error) => error instanceof QueryExecutionError && /nesting depth/.test(error.message),
  );
  const grouped = await executor.execute('SELECT $1 AS v, count(*) AS c', [{ nested: [1, 2] }]);
  assert.deepEqual(grouped.rows, [{ v: { nested: [1, 2] }, c: 1 }]);
  const union = await executor.execute('SELECT $1 AS v UNION SELECT $2', [{ a: 1 }, { a: 1 }]);
  assert.equal(union.rowCount, 1, 'UNION deduplicates structurally equal nested values');
});

test('pattern queries reject cyclic parameter values instead of overflowing the stack', () => {
  const graph = new GraphStore();
  graph.addVertex('a', 'person', { name: 'ann' });
  graph.addVertex('b', 'person', { name: 'bob' });

  assert.throws(
    () => executePattern(graph, 'MATCH (n:person) WHERE $a = $b RETURN n', { a: cyclicObject(), b: cyclicObject() }),
    (error) => error instanceof GraphStoreError && /cyclic/.test(error.message),
  );
  assert.throws(
    () => executePattern(graph, 'MATCH (n:person) RETURN DISTINCT $a AS v', { a: cyclicObject() }),
    (error) => error instanceof GraphStoreError && /cyclic/.test(error.message),
  );
  assert.throws(
    () => executePattern(graph, 'MATCH (n:person) RETURN count(DISTINCT $a) AS c', { a: cyclicObject() }),
    (error) => error instanceof GraphStoreError && /cyclic/.test(error.message),
  );
  assert.throws(
    () => executePattern(graph, 'MATCH (n:person) WHERE $a = $b RETURN n', { a: deepValue(500_000), b: deepValue(500_000) }),
    (error) => error instanceof GraphStoreError && /nesting depth/.test(error.message),
  );

  const rows = executePattern(graph, 'MATCH (n:person) WHERE n.name = $name RETURN n.name AS name', { name: 'ann' });
  assert.deepEqual(rows, [{ name: 'ann' }]);
  const counted = executePattern(graph, 'MATCH (n:person) RETURN count(DISTINCT n.name) AS c');
  assert.deepEqual(counted, [{ c: 2 }]);
});

test('focus-area parsers keep their depth guards and LIKE matching stays linear', async () => {
  assert.throws(() => parse(`SELECT ${'('.repeat(400)}1${')'.repeat(400)}`), SqlSyntaxError);
  assert.throws(() => parse(`${'SELECT 1 UNION '.repeat(300)}SELECT 1`), SqlSyntaxError);
  assert.throws(() => parsePromQL(`${'('.repeat(400)}1${')'.repeat(400)}`), PromQLSyntaxError);

  const graph = new GraphStore();
  graph.addVertex('a', 'person', { name: 'ann' });
  assert.throws(
    () => executePattern(graph, `MATCH (n:person) WHERE ${'('.repeat(400)}n.name = 'a'${')'.repeat(400)} RETURN n`),
    SyntaxError,
  );

  const index = new BM25Index();
  assert.throws(() => index.search(`${'('.repeat(400)}term${')'.repeat(400)}`), SyntaxError);

  const haystack = 'a'.repeat(20_000);
  const matching = await evaluateExpression(
    parseExpression('? LIKE ?'),
    {},
    [],
    [haystack, `%${'a'.repeat(10_000)}_${'a'.repeat(9999)}`],
  );
  assert.equal(matching, true);
  const started = Date.now();
  const rejecting = await evaluateExpression(
    parseExpression('? LIKE ?'),
    {},
    [],
    ['a'.repeat(6000), `%${'a'.repeat(2999)}b`],
  );
  assert.equal(rejecting, false);
  assert.ok(Date.now() - started < 1000, 'linear wildcard matcher rejects ReDoS-style patterns');
  assert.equal(await evaluateExpression(parseExpression("'axb' LIKE 'a_b'")), true);
  assert.equal(await evaluateExpression(parseExpression("'axb' LIKE 'a!_b' ESCAPE '!'")), false);
  assert.equal(await evaluateExpression(parseExpression("'a_b' LIKE 'a!_b' ESCAPE '!'")), true);
});


test('public AST entry points reject cycles without recursive stack overflows', async () => {
  const promql = parsePromQL('1');
  promql.type = 'ParenExpr';
  promql.expr = promql;
  assert.throws(() => formatPromQL(promql), (error) => error instanceof PromQLSyntaxError && /cycles/.test(error.message));

  const sql = parseExpression('1');
  sql.type = 'UnaryExpression';
  sql.operator = 'NOT';
  sql.expression = sql;
  assert.throws(() => astToSql(sql), (error) => error instanceof SqlSyntaxError && /cycles/.test(error.message));
  assert.throws(() => evaluateExpression(sql), (error) => error instanceof SqlSyntaxError && /cycles/.test(error.message));

  const graph = new GraphStore();
  graph.addVertex('a', 'person');
  const pattern = parsePatternQuery('MATCH (n:person) RETURN n');
  pattern.where = { type: 'unary', operator: 'NOT' };
  pattern.where.value = pattern.where;
  assert.throws(() => executePattern(graph, pattern), (error) => error instanceof SyntaxError && /cycles/.test(error.message));

  const executor = new PromQLExecutor({ queryLatest: () => [] });
  await assert.rejects(
    executor.executeInstant(promql, { time: 0 }),
    (error) => error instanceof PromQLExecutionError && /cycles/.test(error.message),
  );

  const shared = parseExpression('1');
  assert.equal(astToSql({ type: 'BinaryExpression', operator: '+', left: shared, right: shared }), '1 + 1');
});

test('concurrent executions isolate unnumbered parameters and preserve bigint defaults', async (t) => {
  const executor = await openExecutor(t);
  const requests = Array.from({ length: 40 }, (_unused, index) => (
    executor.execute('SELECT ? AS number, ? AS label', [index, `value-${index}`])
  ));
  const results = await Promise.all(requests);
  for (let index = 0; index < results.length; index += 1) {
    assert.deepEqual(results[index].rows, [{ number: index, label: `value-${index}` }]);
  }
  const explained = await executor.execute('EXPLAIN ANALYZE SELECT ? AS value', [42]);
  assert.deepEqual(explained.analyzed.rows, [{ value: 42 }]);
  await assert.rejects(executor.execute('SELECT ?', []), /Missing query parameter 1/);
  assert.deepEqual((await executor.execute('SELECT ? AS value', ['after-error'])).rows, [{ value: 'after-error' }]);
  assert.throws(() => new QueryExecutor(executor.store, { batchSize: Number.POSITIVE_INFINITY }), /positive safe integer/);
  assert.throws(() => new QueryExecutor(executor.store, { batchSize: 0 }), /positive safe integer/);

  const directory = await temporaryDirectory(t, 'aegis-audit-c7-schema-');
  let store = await LSMStore.open(directory, { backgroundFlush: false, backgroundCompaction: false });
  t.after(() => store.close());
  let sqlExecutor = new QueryExecutor(store);
  await sqlExecutor.execute('CREATE TABLE defaults (id INT PRIMARY KEY, value TEXT DEFAULT 9007199254740993)');
  await store.close();
  store = await LSMStore.open(directory, { backgroundFlush: false, backgroundCompaction: false });
  sqlExecutor = new QueryExecutor(store);
  await sqlExecutor.execute('INSERT INTO defaults (id) VALUES (1)');
  assert.deepEqual((await sqlExecutor.execute('SELECT value FROM defaults')).rows, [{ value: '9007199254740993' }]);
});

test('bigint rounding preserves integer precision at positive and negative decimal places', async () => {
  assert.ok(Object.is(await evaluateExpression(parseExpression('round(9007199254740993, 2)')), 9007199254740993n));
  assert.ok(Object.is(await evaluateExpression(parseExpression('round(9007199254740993, -3)')), 9007199254741000n));
  assert.ok(Object.is(await evaluateExpression(parseExpression('round(-9007199254740993, -3)')), -9007199254741000n));
  assert.ok(Object.is(await evaluateExpression(parseExpression('round(9007199254741500, -3)')), 9007199254742000n));
  assert.ok(Object.is(await evaluateExpression(parseExpression('round(-9007199254741500, -3)')), -9007199254741000n));
  assert.ok(Object.is(await evaluateExpression(parseExpression('round(9007199254740993, -1000)')), 0n));
  await assert.rejects(evaluateExpression(parseExpression('round(9007199254740993, 0.5)')), /digits must be a safe integer/);
});

test('stored row errors remain structured for cyclic, non-plain, and invalid-date values', async (t) => {
  const executor = await openExecutor(t);
  await executor.execute('CREATE TABLE values_json (id INT PRIMARY KEY, body JSONB, number INT)');
  await assert.rejects(
    executor.execute('INSERT INTO values_json VALUES (1, $1, $2)', [new Map([['a', 1]]), 1]),
    (error) => error instanceof QueryExecutionError && /plain objects/.test(error.message),
  );
  await assert.rejects(
    executor.execute('INSERT INTO values_json VALUES (2, $1, $2)', [new Date(Number.NaN), 1]),
    (error) => error instanceof QueryExecutionError && /valid dates/.test(error.message),
  );
  await assert.rejects(
    executor.execute('INSERT INTO values_json VALUES (3, $1, $2)', [null, cyclicObject()]),
    (error) => error instanceof QueryExecutionError && /unserializable value/.test(error.message),
  );
  await assert.rejects(
    executor.execute('INSERT INTO values_json VALUES (4, $1, $2)', [null, { nested: 5n }]),
    (error) => error instanceof QueryExecutionError && /5n/.test(error.message),
  );
  assert.equal((await executor.execute('SELECT id FROM values_json')).rowCount, 0);
});

test('iterative Tarjan and topological sorting handle deep chains and cycles', () => {
  const graph = new GraphStore();
  const count = 20_000;
  for (let id = 0; id < count; id += 1) graph.addVertex(id);
  for (let id = 1; id < count; id += 1) graph.addEdge(id, id - 1, id, 'next');

  const order = topologicalSort(graph);
  assert.equal(order.length, count);
  assert.equal(order[0], 0);
  assert.equal(order.at(-1), count - 1);
  const components = stronglyConnectedComponents(graph);
  assert.equal(components.length, count);

  graph.addEdge('cycle', count - 1, 0, 'next');
  const cyclic = stronglyConnectedComponents(graph);
  assert.equal(cyclic.length, 1);
  assert.equal(cyclic[0].length, count);
  assert.throws(() => topologicalSort(graph), (error) => (
    error instanceof GraphCycleError && error.cycle.length === count + 1
  ));
});

test('graph properties enforce nesting and cycle limits and preserve prototype names', () => {
  const graph = new GraphStore();
  assert.throws(() => graph.addVertex('cyclic', { nested: cyclicObject() }), /cycles/);
  assert.throws(() => graph.addVertex('deep', { nested: deepValue(500_000) }), /nesting depth/);

  const properties = JSON.parse('{"__proto__":{"safe":true},"constructor":7}');
  graph.addVertex('safe', 'person', properties);
  const stored = graph.getVertex('safe').properties;
  assert.equal(Object.hasOwn(stored, '__proto__'), true);
  assert.deepEqual(stored.__proto__, { safe: true });
  assert.equal(stored.constructor, 7);
  assert.equal({}.polluted, undefined);
  assert.deepEqual(GraphStore.fromJSON(graph.toJSON()).getVertex('safe').properties, properties);
});

test('graph save fsyncs file contents and the destination directory', async (t) => {
  const directory = await temporaryDirectory(t, 'aegis-audit-c7-save-');
  const destination = join(directory, 'graph.agpg');
  const graph = new GraphStore();
  graph.addVertex('a');
  const originalOpen = fs.open;
  const synced = [];
  let directoryClosed = false;
  t.mock.method(fs, 'open', async (path, ...args) => {
    if (path === dirname(destination)) {
      return {
        sync: async () => { synced.push(path); },
        close: async () => { directoryClosed = true; },
      };
    }
    const handle = await originalOpen(path, ...args);
    const sync = handle.sync.bind(handle);
    handle.sync = async () => {
      synced.push(String(path));
      await sync();
    };
    return handle;
  });

  await graph.save(destination);
  assert.equal(synced.length, 2);
  assert.ok(synced[0].endsWith('.tmp'));
  assert.equal(synced[1], dirname(destination));
  assert.equal(directoryClosed, true);
  assert.deepEqual((await GraphStore.load(destination)).toJSON(), graph.toJSON());
});

test('hybrid geo wrappers are iterative, cycle-safe, and preserve outer distances', () => {
  let wrapped = { id: 'doc' };
  for (let index = 0; index < 5000; index += 1) wrapped = { value: wrapped, distance: 5 };
  wrapped.distance = 10;
  const geo = { size: 1, search: () => [wrapped] };
  const bm25 = { size: 1, search: () => [{ id: 'doc', score: 1 }] };
  const hybrid = new HybridQuery({ bm25, geo });
  const result = hybrid.query({ text: 'term', geo: { type: 'bbox', bbox: {} } });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].geoDistance, 10);

  const cyclic = { distance: 1 };
  cyclic.value = cyclic;
  const invalid = new HybridQuery({ geo: { size: 1, search: () => [cyclic] } });
  assert.throws(() => invalid.query({ geo: { type: 'bbox', bbox: {} } }), /must not contain cycles/);
});

test('PromQL extrema and quantiles handle large vectors without argument spreading', async () => {
  const count = 130_000;
  const samples = Array.from({ length: count }, (_unused, index) => ({ timestamp: index, value: index }));
  const tsdb = {
    options: {},
    queryLatest: () => samples.map((sample) => ({ labels: { __name__: 'metric' }, samples: [sample] })), 
    query: () => [{ labels: { __name__: 'metric' }, samples }],
  };
  const executor = new PromQLExecutor(tsdb);
  assert.equal((await executor.executeInstant('min(metric)', { time: count - 1 })).result[0].value[1], '0');
  assert.equal((await executor.executeInstant('max_over_time(metric[200s])', { time: count - 1 })).result[0].value[1], String(count - 1));
  assert.equal((await executor.executeInstant('quantile(1, metric)', { time: count - 1 })).result[0].value[1], String(count - 1));
});

test('PromQL range and subquery steps reject non-advancing and unsafe timestamps', async () => {
  const executor = new PromQLExecutor({ queryLatest: () => [], query: () => [] });
  await assert.rejects(
    executor.executeRange('1', { start: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER, step: Number.MIN_VALUE }),
    (error) => error instanceof PromQLExecutionError && /too small to advance/.test(error.message),
  );
  const tinyStep = new PromQLExecutor({ queryLatest: () => [], query: () => [] }, { defaultStepMs: Number.MIN_VALUE });
  await assert.rejects(
    tinyStep.executeInstant('vector(1)[1s:]', { time: Number.MAX_SAFE_INTEGER }),
    (error) => error instanceof PromQLExecutionError && /too small to advance/.test(error.message),
  );
  await assert.rejects(
    executor.executeInstant('vector(1)[1s:1ms]', { time: Number.MIN_SAFE_INTEGER }),
    (error) => error instanceof PromQLExecutionError && /subquery start/.test(error.message),
  );
});

test('greedy join planning retains all relations and predicates beyond 32 inputs', () => {
  const count = 33;
  const leaves = Array.from({ length: count }, (_unused, index) => new Scan(`table${index}`, {
    alias: `table${index}`,
    columns: [{ name: 'id' }],
  }));
  const condition = parseExpression(`table0.id = table${count - 1}.id`);
  const optimizer = new CostBasedOptimizer();
  const plan = optimizer.greedyJoinOrder(leaves, [condition]);
  const pending = [plan];
  const tables = new Set();
  let predicateFound = false;
  while (pending.length > 0) {
    const node = pending.pop();
    if (node.type === 'Scan') tables.add(node.table);
    if (node.condition === condition) predicateFound = true;
    if (node.left) pending.push(node.left);
    if (node.right) pending.push(node.right);
  }
  assert.equal(tables.size, count);
  assert.equal(predicateFound, true);
});

test('flat parser chains, pattern paths, and prototype aliases fail safely or round trip', () => {
  assert.throws(() => parseExpression(`${'NOT '.repeat(1000)}1`), SqlSyntaxError);
  assert.throws(() => parsePromQL(`${'-'.repeat(1000)}1`), PromQLSyntaxError);
  const index = new BM25Index();
  assert.throws(() => index.search(`${'NOT '.repeat(1000)}term`), SyntaxError);
  assert.throws(() => index.highlight('term', 'term', { defaultOperator: 'invalid' }), /defaultOperator/);

  let path = '(a0)';
  for (let index = 1; index <= 201; index += 1) path += `-[]->(a${index})`;
  assert.throws(() => parsePatternQuery(`MATCH ${path} RETURN *`), /path length/);

  const graph = new GraphStore();
  graph.addVertex('a', 'person', JSON.parse('{"name":"ann","__proto__":{"safe":true}}'));
  const rows = executePattern(graph, 'MATCH (n:person {__proto__: {safe: true}}) RETURN n.name AS __proto__');
  assert.equal(rows.length, 1);
  assert.equal(Object.hasOwn(rows[0], '__proto__'), true);
  assert.equal(rows[0].__proto__, 'ann');
  assert.equal({}.polluted, undefined);
});
