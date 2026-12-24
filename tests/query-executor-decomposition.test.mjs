import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import DefaultExecutor, * as facade from '../src/query/executor.mjs';
import { ColumnBatch as DirectColumnBatch } from '../src/query/executor/column-batch.mjs';
import { HashAggregateOperator as DirectHashAggregateOperator } from '../src/query/executor/operators/aggregate.mjs';
import { RelationOperator as DirectRelationOperator, VectorOperator as DirectVectorOperator } from '../src/query/executor/operators/base.mjs';
import { HashJoinOperator as DirectHashJoinOperator } from '../src/query/executor/operators/join.mjs';
import { SetOpOperator as DirectSetOpOperator } from '../src/query/executor/operators/set.mjs';
import { SortOperator as DirectSortOperator, TopNOperator as DirectTopNOperator } from '../src/query/executor/operators/sort.mjs';
import { TableScanOperator as DirectTableScanOperator } from '../src/query/executor/operators/table-scan.mjs';
import { FilterOperator as DirectFilterOperator, LimitOperator as DirectLimitOperator, ProjectOperator as DirectProjectOperator } from '../src/query/executor/operators/transform.mjs';
import { WindowOperator as DirectWindowOperator } from '../src/query/executor/operators/window.mjs';
import { evaluateExpression as directEvaluateExpression, QueryExecutor as DirectQueryExecutor } from '../src/query/executor/query-executor.mjs';
import { BATCH_SIZE as DIRECT_BATCH_SIZE, QueryExecutionError as DirectQueryExecutionError } from '../src/query/executor/shared.mjs';
import { parseExpression } from '../src/query/sql-parser.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const executorRoot = fileURLToPath(new URL('../src/query/executor/', import.meta.url));
const expectedExports = [
  'BATCH_SIZE',
  'ColumnBatch',
  'Executor',
  'FilterOperator',
  'HashAggregateOperator',
  'HashJoinOperator',
  'LimitOperator',
  'ProjectOperator',
  'QueryExecutionError',
  'QueryExecutor',
  'RelationOperator',
  'SetOpOperator',
  'SortOperator',
  'SqlExecutor',
  'TableScanOperator',
  'TopNOperator',
  'VectorOperator',
  'WindowOperator',
  'default',
  'evaluateExpression',
].sort();

test('facade preserves the exact public exports and submodule identities', () => {
  assert.deepEqual(Object.keys(facade).sort(), expectedExports);
  assert.equal(facade.default, DefaultExecutor);
  assert.equal(facade.default, facade.QueryExecutor);
  assert.equal(facade.SqlExecutor, facade.QueryExecutor);
  assert.equal(facade.Executor, facade.QueryExecutor);
  assert.equal(facade.BATCH_SIZE, DIRECT_BATCH_SIZE);
  assert.equal(facade.ColumnBatch, DirectColumnBatch);
  assert.equal(facade.QueryExecutionError, DirectQueryExecutionError);
  assert.equal(facade.QueryExecutor, DirectQueryExecutor);
  assert.equal(facade.evaluateExpression, directEvaluateExpression);
  assert.equal(facade.VectorOperator, DirectVectorOperator);
  assert.equal(facade.RelationOperator, DirectRelationOperator);
  assert.equal(facade.TableScanOperator, DirectTableScanOperator);
  assert.equal(facade.FilterOperator, DirectFilterOperator);
  assert.equal(facade.ProjectOperator, DirectProjectOperator);
  assert.equal(facade.HashJoinOperator, DirectHashJoinOperator);
  assert.equal(facade.SortOperator, DirectSortOperator);
  assert.equal(facade.TopNOperator, DirectTopNOperator);
  assert.equal(facade.LimitOperator, DirectLimitOperator);
  assert.equal(facade.SetOpOperator, DirectSetOpOperator);
  assert.equal(facade.HashAggregateOperator, DirectHashAggregateOperator);
  assert.equal(facade.WindowOperator, DirectWindowOperator);
});

test('facade contains only re-exports and every internal module uses local or built-in ESM imports', async () => {
  const facadeSource = await readFile(new URL('../src/query/executor.mjs', import.meta.url), 'utf8');
  const statements = facadeSource.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('//'));
  assert.ok(statements.length <= 20);
  for (const statement of statements) assert.match(statement, /^export\s/u);

  const pending = [executorRoot];
  const modules = [];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.name.endsWith('.mjs')) modules.push(path);
    }
  }
  assert.ok(modules.length >= 15);
  for (const path of modules) {
    const source = await readFile(path, 'utf8');
    for (const match of source.matchAll(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      assert.ok(specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'), `${path}: ${specifier}`);
      if (specifier.startsWith('.')) {
        const imported = resolve(dirname(path), specifier);
        assert.ok(imported.startsWith(projectRoot), `${path}: import escapes the project`);
      }
    }
  }
});

test('shared errors remain consistent across facade and direct operator imports', async () => {
  const batch = new facade.ColumnBatch({ value: [1] });
  assert.throws(() => batch.getColumn('missing'), (error) => {
    assert.ok(error instanceof facade.QueryExecutionError);
    assert.ok(error instanceof DirectQueryExecutionError);
    assert.equal(error.name, 'QueryExecutionError');
    assert.equal(error.message, 'Unknown batch column: missing');
    return true;
  });
  const relation = { columns: [{ name: 'value', key: 'c0' }], rows: [{ c0: 1 }] };
  await assert.rejects(new facade.SetOpOperator(relation, relation, { operator: 'INVALID' }).collect(), (error) => {
    assert.ok(error instanceof DirectQueryExecutionError);
    return true;
  });
});

test('standalone evaluation and direct vector modules retain their behavior', async () => {
  const expression = parseExpression('coalesce(?, 0) + 2');
  assert.equal(await facade.evaluateExpression(expression, {}, [], [5]), 7);
  assert.equal(await directEvaluateExpression(expression, {}, [], [8]), 10);

  const relation = {
    columns: [{ name: 'id', key: 'c0' }, { name: 'grp', key: 'c1' }],
    rows: [{ c0: 3, c1: 'a' }, { c0: 1, c1: 'a' }, { c0: 2, c1: 'b' }],
  };
  const filtered = await new DirectFilterOperator(relation, (row) => row.c0 > 1).collect();
  const projected = await new DirectProjectOperator(filtered, [
    { expression: (row) => row.c0 * 2, alias: 'double' },
  ]).collect();
  assert.deepEqual(projected.rows, [{ c0: 6 }, { c0: 4 }]);
  const aggregated = await new DirectHashAggregateOperator(relation, {
    groupBy: [(row) => row.c1],
    aggregates: [{ name: 'sum', args: [(row) => row.c0], alias: 'total' }],
  }).collect();
  assert.deepEqual(aggregated.rows, [{ c0: 'a', c1: 4 }, { c0: 'b', c1: 2 }]);
  const sorted = await new DirectTopNOperator(relation, [
    { expression: (row) => row.c0, direction: 'DESC' },
  ], 2).collect();
  assert.deepEqual(sorted.rows.map((row) => row.c0), [3, 2]);
});

test('decomposed executor runs DDL, mutations, indexes, parameters, windows, and EXPLAIN end to end', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'aegis-decomposed-query-'));
  const store = await LSMStore.open(directory, { backgroundFlush: false, backgroundCompaction: false });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const executor = new DirectQueryExecutor(store, { batchSize: 2 });
  assert.ok(executor instanceof facade.QueryExecutor);
  await executor.execute('CREATE TABLE metrics (id INT PRIMARY KEY, grp TEXT, value DOUBLE)');
  await executor.execute("INSERT INTO metrics VALUES (1,'a',10),(2,'a',20),(3,'b',30),(4,'b',40)");
  await executor.createIndex('metrics', 'grp');
  const selected = await facade.SqlExecutor.prototype.query.call(executor,
    'SELECT id, sum(value) OVER (PARTITION BY grp ORDER BY id) running FROM metrics WHERE id >= $1 ORDER BY id', [2]);
  assert.deepEqual(selected.values, [[2, 20], [3, 30], [4, 70]]);
  const concurrent = await Promise.all([
    executor.execute('SELECT ? AS number, ? AS label', [1, 'one']),
    facade.Executor.prototype.executeSql.call(executor, 'SELECT ? AS number, ? AS label', [2, 'two']),
  ]);
  assert.deepEqual(concurrent.map((result) => result.rows), [
    [{ number: 1, label: 'one' }],
    [{ number: 2, label: 'two' }],
  ]);
  assert.equal((await executor.execute('UPDATE metrics SET value = value + 1 WHERE id = 1')).affectedRows, 1);
  assert.equal((await executor.execute("DELETE FROM metrics WHERE grp = 'b'")).affectedRows, 2);
  assert.equal(await executor.dropIndex('metrics', 'metrics_grp_idx'), true);
  const explained = await executor.execute('EXPLAIN ANALYZE SELECT id FROM metrics ORDER BY id');
  assert.equal(explained.analyzed.rowCount, 2);
  assert.match(explained.plan, /Actual rows: 2/u);
  assert.deepEqual((await executor.listTables()).map((table) => table.name), ['metrics']);
  await assert.rejects(executor.execute('SELECT * FROM missing'), DirectQueryExecutionError);
});
