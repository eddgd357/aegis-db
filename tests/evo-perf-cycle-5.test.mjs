import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  openColumnFile,
  writeColumnFile,
} from '../src/columnar/column-file.mjs';
import {
  WindowOperator,
  evaluateExpression,
} from '../src/query/executor.mjs';

/** @param {string} name */
function column(name) {
  return { type: 'ColumnRef', name: { parts: [{ name }] } };
}

/**
 * @param {string} name
 * @param {object} [over={}]
 * @param {{ argument?: object, star?: boolean, distinct?: boolean }} [options={}]
 */
function windowCall(name, over = {}, options = {}) {
  const star = options.star ?? false;
  return {
    type: 'FunctionCall',
    name: { parts: [{ name }] },
    args: star ? [] : [options.argument ?? column('value')],
    star,
    distinct: options.distinct ?? false,
    over: {
      type: 'WindowSpec',
      partitionBy: [],
      orderBy: [],
      ...over,
    },
  };
}

/** @param {string} kind @param {number|null} [value=null] */
function bound(kind, value = null) {
  return { kind, value };
}

/**
 * @param {{ columns: object[], rows: Array<Record<string, any>> }} relation
 * @param {Array<{ start: object, end: object, exclusion: string|null }>} frames
 */
function referenceGroupFrames(relation, frames) {
  const partitions = new Map();
  for (let index = 0; index < relation.rows.length; index += 1) {
    const group = relation.rows[index].c1;
    const indexes = partitions.get(group) ?? [];
    indexes.push(index);
    partitions.set(group, indexes);
  }
  const expected = relation.rows.map(() => frames.map(() => null));
  for (const partition of partitions.values()) {
    const ordered = [...partition].sort((left, right) => (
      relation.rows[left].c2 - relation.rows[right].c2 || left - right
    ));
    const peers = [];
    let peer = -1;
    for (let position = 0; position < ordered.length; position += 1) {
      if (position === 0
        || relation.rows[ordered[position - 1]].c2 !== relation.rows[ordered[position]].c2) peer += 1;
      peers.push(peer);
    }
    const resolve = (boundary, position) => {
      switch (boundary.kind) {
        case 'UNBOUNDED PRECEDING': return 0;
        case 'UNBOUNDED FOLLOWING': return peers.at(-1);
        case 'CURRENT ROW': return peers[position];
        case 'PRECEDING': return peers[position] - boundary.value;
        case 'FOLLOWING': return peers[position] + boundary.value;
        default: throw new RangeError(`Unknown frame bound: ${boundary.kind}`);
      }
    };
    for (let position = 0; position < ordered.length; position += 1) {
      const rowIndex = ordered[position];
      for (let frameIndex = 0; frameIndex < frames.length; frameIndex += 1) {
        const frame = frames[frameIndex];
        const first = Math.max(0, Math.ceil(resolve(frame.start, position)));
        const last = Math.min(peers.at(-1), Math.floor(resolve(frame.end, position)));
        const selected = [];
        for (let candidate = 0; candidate < ordered.length; candidate += 1) {
          if (peers[candidate] < first || peers[candidate] > last) continue;
          if (frame.exclusion === 'CURRENT ROW' && candidate === position) continue;
          if (frame.exclusion === 'GROUP' && peers[candidate] === peers[position]) continue;
          if (frame.exclusion === 'TIES' && candidate !== position && peers[candidate] === peers[position]) continue;
          const value = relation.rows[ordered[candidate]].c2;
          if (value !== null && value !== undefined) selected.push(value);
        }
        expected[rowIndex][frameIndex] = selected.length === 0
          ? null
          : selected.reduce((sum, value) => sum + value, 0);
      }
    }
  }
  return expected;
}

test('GROUPS window frames match an independent peer model for interleaved partitions', async () => {
  const relation = {
    columns: [
      { name: 'id', key: 'c0' },
      { name: 'grp', key: 'c1' },
      { name: 'value', key: 'c2' },
    ],
    rows: [
      { c0: 1, c1: 'a', c2: 10 },
      { c0: 2, c1: 'b', c2: 5 },
      { c0: 3, c1: 'a', c2: 10 },
      { c0: 4, c1: 'b', c2: 5 },
      { c0: 5, c1: 'a', c2: 30 },
      { c0: 6, c1: 'b', c2: 20 },
      { c0: 7, c1: 'a', c2: 20 },
      { c0: 8, c1: 'b', c2: 20 },
    ],
  };
  const frames = [
    { start: bound('UNBOUNDED PRECEDING'), end: bound('CURRENT ROW'), exclusion: null },
    { start: bound('CURRENT ROW'), end: bound('FOLLOWING', 1), exclusion: 'NO OTHERS' },
    { start: bound('PRECEDING', 1), end: bound('CURRENT ROW'), exclusion: 'CURRENT ROW' },
    { start: bound('UNBOUNDED PRECEDING'), end: bound('UNBOUNDED FOLLOWING'), exclusion: 'GROUP' },
    { start: bound('UNBOUNDED PRECEDING'), end: bound('UNBOUNDED FOLLOWING'), exclusion: 'TIES' },
    { start: bound('UNBOUNDED PRECEDING'), end: bound('UNBOUNDED FOLLOWING'), exclusion: 'NO OTHERS' },
  ];
  const functions = frames.map((frame) => windowCall('sum', {
    partitionBy: [column('grp')],
    orderBy: [{ expression: column('value'), direction: 'ASC' }],
    frame: { type: 'WindowFrame', unit: 'GROUPS', ...frame },
  }));
  const result = await new WindowOperator(relation, functions, evaluateExpression).collect();
  const expected = referenceGroupFrames(relation, frames);
  assert.deepEqual(
    result.rows.map((row) => functions.map((_fn, index) => row[`w${index}`])),
    expected,
  );
  assert.deepEqual(result.rows.map((row) => row.w0), [20, 10, 20, 10, 70, 50, 40, 50]);
});

test('whole-partition aggregates preserve results and evaluate each argument once per input row', async () => {
  const values = [1, null, 3, 1, -2, 5, null, 3];
  const relation = {
    columns: [
      { name: 'grp', key: 'c0' },
      { name: 'value', key: 'c1' },
    ],
    rows: values.map((value, index) => ({ c0: index % 2 === 0 ? 'a' : 'b', c1: value })),
  };
  const definitions = [
    ['sum', {}],
    ['avg', {}],
    ['count', { star: true }],
    ['count', {}],
    ['count', { distinct: true }],
    ['sum', { distinct: true }],
  ];
  const functions = definitions.map(([name, options]) => windowCall(name, {
    partitionBy: [column('grp')],
  }, options));
  const result = await new WindowOperator(relation, functions, evaluateExpression).collect();
  for (const group of ['a', 'b']) {
    const groupValues = relation.rows.filter((row) => row.c0 === group).map((row) => row.c1);
    const present = groupValues.filter((value) => value !== null && value !== undefined);
    const distinct = [...new Set(present)];
    const sum = present.reduce((total, value) => total + value, 0);
    const expected = [
      sum,
      sum / present.length,
      groupValues.length,
      present.length,
      distinct.length,
      distinct.reduce((total, value) => total + value, 0),
    ];
    for (let index = 0; index < relation.rows.length; index += 1) {
      if (relation.rows[index].c0 !== group) continue;
      assert.deepEqual(functions.map((_fn, functionIndex) => result.rows[index][`w${functionIndex}`]), expected);
    }
  }

  const argument = column('value');
  let evaluations = 0;
  const countingEvaluate = (expression, row, columns) => {
    if (expression === argument) evaluations += 1;
    return evaluateExpression(expression, row, columns);
  };
  const counted = await new WindowOperator(relation, [windowCall('sum', {}, { argument })], countingEvaluate).collect();
  assert.equal(evaluations, relation.rows.length);
  assert.ok(counted.rows.every((row) => row.w0 === 11));

  for (const unit of ['ROWS', 'GROUPS', 'RANGE']) {
    evaluations = 0;
    const ordered = await new WindowOperator(relation, [windowCall('sum', {
      orderBy: [{ expression: column('grp'), direction: 'ASC' }],
      frame: {
        type: 'WindowFrame',
        unit,
        start: bound('UNBOUNDED PRECEDING'),
        end: bound('UNBOUNDED FOLLOWING'),
        exclusion: 'NO OTHERS',
      },
    }, { argument })], countingEvaluate).collect();
    assert.equal(evaluations, relation.rows.length, unit);
    assert.ok(ordered.rows.every((row) => row.w0 === 11), unit);
  }

  evaluations = 0;
  const excluded = await new WindowOperator(relation, [windowCall('sum', {
    frame: {
      type: 'WindowFrame',
      unit: 'ROWS',
      start: bound('UNBOUNDED PRECEDING'),
      end: bound('UNBOUNDED FOLLOWING'),
      exclusion: 'CURRENT ROW',
    },
  }, { argument })], countingEvaluate).collect();
  assert.equal(evaluations, 56);
  assert.deepEqual(excluded.rows.map((row) => row.w0), [10, 11, 8, 10, 13, 6, 11, 8]);
});

/** @param {import('node:test').TestContext} t */
async function columnFixture(t, rowCount = 401, pageSize = 40) {
  const directory = await mkdtemp(join(tmpdir(), 'aegis-perf-c5-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'selection.acf');
  const rows = Array.from({ length: rowCount }, (_, id) => ({ id, payload: `value-${id}` }));
  await writeColumnFile(path, [
    { name: 'id', type: 'int32' },
    { name: 'payload', type: 'string' },
  ], rows, { rowGroupSize: rowCount, pageSize });
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  return { reader, rows };
}

test('column page selections preserve sparse values and read only intersecting pages', async (t) => {
  const { reader, rows } = await columnFixture(t);
  const group = reader.rowGroups[0];
  for (const selection of [
    [],
    [0],
    [400],
    [0, 39, 40, 80, 120, 399, 400],
    Array.from({ length: 134 }, (_, index) => index * 3),
    Array.from({ length: rows.length }, (_, index) => rows.length - index - 1).reverse(),
  ]) {
    const before = reader.stats.pagesRead;
    const actual = await reader._readColumn(group, 'payload', selection);
    const expected = new Array(rows.length).fill(null);
    for (const index of selection) expected[index] = rows[index].payload;
    assert.deepEqual(actual, expected);
    const touchedPages = new Set(selection.map((index) => Math.floor(index / 40)));
    assert.equal(reader.stats.pagesRead - before, touchedPages.size);
  }

  const matching = rows.filter((row) => row.id % 3 !== 1);
  for (const offset of [0, 1, 31, matching.length - 2, matching.length, matching.length + 1]) {
    for (const limit of [0, 1, 7, 1000]) {
      const actual = await reader.scan({
        predicate: (row) => row.id % 3 !== 1,
        columns: ['payload'],
        offset,
        limit,
      });
      assert.deepEqual(actual, matching.slice(offset, offset + limit).map(({ payload }) => ({ payload })));
    }
  }
});

test('Cycle 5 microbenchmark reports whole-partition aggregation and sparse page selection', async (t) => {
  const rows = Array.from({ length: 1200 }, (_, index) => ({ c0: index, c1: index % 3 }));
  const relation = {
    columns: [{ name: 'id', key: 'c0' }, { name: 'value', key: 'c1' }],
    rows,
  };
  const call = windowCall('sum');
  const windowStarted = performance.now();
  for (let round = 0; round < 5; round += 1) {
    const result = await new WindowOperator(relation, [call], evaluateExpression).collect();
    assert.ok(result.rows.every((row) => row.w0 === 1200));
  }
  const windowMilliseconds = (performance.now() - windowStarted) / 5;

  const { reader } = await columnFixture(t, 16_000, 200);
  const group = reader.rowGroups[0];
  const selection = Array.from({ length: 8000 }, (_, index) => index * 2);
  const columnStarted = performance.now();
  for (let round = 0; round < 5; round += 1) {
    const decoded = await reader._readColumn(group, 'id', selection);
    assert.equal(decoded[15_998], 15_998);
  }
  const columnMilliseconds = (performance.now() - columnStarted) / 5;
  t.diagnostic(`whole-partition sum, 1200 rows: ${windowMilliseconds.toFixed(3)} ms; 80-page/8000-row selection: ${columnMilliseconds.toFixed(3)} ms`);
});
