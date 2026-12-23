import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
  HashJoinOperator,
  ProjectOperator,
  TableScanOperator,
  VectorOperator,
} from '../src/query/executor.mjs';
import { canonicalSeriesKey } from '../src/tsdb/index.mjs';
import { HeadBlock, TSDB } from '../src/tsdb/tsdb.mjs';

/** @param {number} seed */
function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** @param {number} count @param {string} [name='metrics'] */
function table(count, name = 'metrics') {
  return {
    name,
    columns: Array.from({ length: count }, (_, index) => ({
      name: `field${index}`,
      dataType: { name: index % 2 === 0 ? 'INTEGER' : 'TEXT' },
    })),
  };
}

/** @param {any[][]} rows */
function rowStore(rows) {
  return {
    async *scan() {
      for (const values of rows) {
        yield [null, Buffer.from(JSON.stringify({ values }), 'utf8')];
      }
    },
  };
}

/** @param {any} left @param {any} right */
function sameJoinKey(left, right) {
  if (left === null || left === undefined) return right === null || right === undefined;
  if (typeof left === 'number' && typeof right === 'number'
    && Number.isNaN(left) && Number.isNaN(right)) return true;
  return left === right;
}

/**
 * @param {{ columns: object[], rows: object[] }} left
 * @param {{ columns: object[], rows: object[] }} right
 * @param {string} joinType
 */
function referenceJoin(left, right, joinType) {
  const columns = [
    { name: 'leftKey', key: 'c0' }, { name: 'leftValue', key: 'c1' },
    { name: 'rightKey', key: 'c2' }, { name: 'rightValue', key: 'c3' },
  ];
  const combine = (leftRow, rightRow) => ({
    c0: leftRow?.k ?? null,
    c1: leftRow?.l ?? null,
    c2: rightRow?.k ?? null,
    c3: rightRow?.r ?? null,
  });
  const matchedRight = new Set();
  const rows = [];
  for (const leftRow of left.rows) {
    let matched = false;
    for (let rightIndex = 0; rightIndex < right.rows.length; rightIndex += 1) {
      const rightRow = right.rows[rightIndex];
      const candidate = joinType === 'cross' || sameJoinKey(leftRow.k, rightRow.k);
      const accepted = joinType === 'cross'
        || ((leftRow.l + rightRow.r) % 4 !== 0);
      if (!candidate || !accepted) continue;
      matched = true;
      matchedRight.add(rightIndex);
      rows.push(combine(leftRow, rightRow));
    }
    if (!matched && (joinType === 'left' || joinType === 'full')) {
      rows.push(combine(leftRow, null));
    }
  }
  if (joinType === 'right' || joinType === 'full') {
    for (let index = 0; index < right.rows.length; index += 1) {
      if (!matchedRight.has(index)) rows.push(combine(null, right.rows[index]));
    }
  }
  return { columns, rows };
}

/** @param {Record<string, string>} labels */
function referenceLabels(labels) {
  const normalized = {};
  for (const name of Object.keys(labels).sort()) {
    Object.defineProperty(normalized, name, {
      value: labels[name], enumerable: true, configurable: true, writable: true,
    });
  }
  return normalized;
}

/** @param {Record<string, string>} labels */
function referenceSeriesKey(labels) {
  return Object.keys(labels).sort()
    .map((name) => `${name}=${JSON.stringify(labels[name])}`).join(',');
}

/** @param {Array<{ labels: Record<string, string>, timestamp: number, value: number }>} records */
function referenceSeriesData(records) {
  const merged = new Map();
  for (const record of records) {
    const labels = referenceLabels(record.labels);
    const key = referenceSeriesKey(labels);
    let target = merged.get(key);
    if (target === undefined) {
      target = { labels, samples: new Map() };
      merged.set(key, target);
    }
    target.samples.set(record.timestamp, { timestamp: record.timestamp, value: record.value });
  }
  return Array.from(merged.values(), (entry) => ({
    labels: entry.labels,
    samples: Array.from(entry.samples.values())
      .sort((left, right) => left.timestamp - right.timestamp),
  })).sort((left, right) => referenceSeriesKey(left.labels).localeCompare(referenceSeriesKey(right.labels)));
}

/** @param {HeadBlock} head */
function legacySeriesData(head) {
  return Array.from(head._series.values(), (entry) => ({
    labels: { ...entry.labels },
    samples: entry.orderedSamples.map((sample) => ({ ...sample })),
  })).sort((left, right) => canonicalSeriesKey(left.labels).localeCompare(canonicalSeriesKey(right.labels)));
}

/** @param {TableScanOperator} scan */
async function legacyTableScanCollect(scan) {
  const schema = await scan._metadata();
  const rows = [];
  for await (const [, value] of scan.store.scan()) {
    const stored = JSON.parse(value.toString('utf8'));
    const row = Object.fromEntries(schema.columns.map((column, index) => [
      `c${index}`, stored.values[index],
    ]));
    if (scan.predicate === null || await scan.predicate(row, scan.schema)) rows.push(row);
  }
  return { columns: scan.schema, rows };
}

const NULL_JOIN_KEY = Symbol('null join key');

/** @param {any} value */
function benchmarkJoinKey(value) {
  if (value === null || value === undefined) return NULL_JOIN_KEY;
  return value;
}

/** @param {any} left @param {any} right @param {string} [joinType='inner'] */
async function legacyInnerJoin(left, right, joinType = 'inner') {
  const combine = (leftRow, rightRow) => {
    const row = {};
    let index = 0;
    for (const column of left.columns) row[`c${index++}`] = leftRow?.[column.key] ?? null;
    for (const column of right.columns) row[`c${index++}`] = rightRow?.[column.key] ?? null;
    return row;
  };
  const hash = new Map();
  for (let index = 0; index < right.rows.length; index += 1) {
    const key = benchmarkJoinKey(((row) => row.k)(right.rows[index]));
    const bucket = hash.get(key) ?? [];
    bucket.push(index);
    hash.set(key, bucket);
  }
  const matchedRight = new Set();
  const rows = [];
  for (const leftRow of left.rows) {
    let matched = false;
    const candidates = hash.get(benchmarkJoinKey(((row) => row.k)(leftRow))) ?? [];
    for (const rightIndex of candidates) {
      const rightRow = right.rows[rightIndex];
      const row = combine(leftRow, rightRow);
      if (await (() => true)() === true) {
        matched = true;
        matchedRight.add(rightIndex);
        rows.push(row);
      }
    }
    if (!matched && ['left', 'full'].includes(joinType)) rows.push(combine(leftRow, null));
  }
  if (['right', 'full'].includes(joinType)) {
    for (let index = 0; index < right.rows.length; index += 1) {
      if (!matchedRight.has(index)) rows.push(combine(null, right.rows[index]));
    }
  }
  return rows;
}

class CollectedOperator extends VectorOperator {
  /** @param {any} relation */
  constructor(relation) {
    super();
    this.relation = relation;
    this.schema = relation.columns;
  }

  async collect() { return this.relation; }
}

/** @param {number[]} values */
function median(values) {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

test('table scans preserve values and batches while projections support 140,000-row fan-out', async () => {
  const storedRows = Array.from({ length: 11 }, (_, index) => [
    index,
    index % 2 === 0 ? `even-${index}` : `odd-${index}`,
    index % 3 === 0 ? null : { nested: [index, '🚀'] },
    index === 10,
  ]);
  const predicateCalls = [];
  const scan = new TableScanOperator(rowStore(storedRows), table(4), {
    batchSize: 3,
    predicate: async (row, columns) => {
      predicateCalls.push(row.c0);
      assert.equal(columns.length, 4);
      return row.c0 % 2 === 0;
    },
  });
  const expectedRows = storedRows.filter((row) => row[0] % 2 === 0)
    .map((values) => Object.fromEntries(values.map((value, index) => [`c${index}`, value])));
  assert.deepEqual((await scan.collect()).rows, expectedRows);
  assert.deepEqual(predicateCalls, storedRows.map((row) => row[0]));

  await scan.open();
  const batches = [];
  while (true) {
    const batch = await scan.next();
    if (batch === null) break;
    batches.push(batch.toRows());
  }
  await scan.close();
  assert.deepEqual(batches.map((batch) => batch.length), [3, 3]);
  assert.deepEqual(batches.flat(), expectedRows);

  const fanout = Array.from({ length: 140_000 }, (_, index) => ({ c0: index }));
  const projected = await new ProjectOperator({
    columns: [{ name: 'source', key: 'c0' }],
    rows: [{ c0: 1 }],
  }, async () => ({ columns: [{ name: 'id', key: 'c0' }], rows: fanout })).collect();
  assert.equal(projected.rows.length, 140_000);
  assert.equal(projected.rows[0].c0, 0);
  assert.equal(projected.rows.at(-1).c0, 139_999);
  assert.deepEqual(projected.columns, [{ name: 'id', key: 'c0' }]);
});

test('hash joins match an independent nested-loop model across randomized outer joins', async () => {
  const random = randomSource(0xc12);
  const keyValues = [null, undefined, -0, 0, 1, 2, 3, Number.NaN, '1', 'two', true, false, 1n];
  for (let round = 0; round < 32; round += 1) {
    const makeRows = (valueName) => Array.from(
      { length: Math.floor(random() * 15) },
      () => ({ k: keyValues[Math.floor(random() * keyValues.length)], [valueName]: Math.floor(random() * 12) }),
    );
    const left = {
      columns: [{ name: 'leftKey', key: 'k' }, { name: 'leftValue', key: 'l' }],
      rows: makeRows('l'),
    };
    const right = {
      columns: [{ name: 'rightKey', key: 'k' }, { name: 'rightValue', key: 'r' }],
      rows: makeRows('r'),
    };
    const leftBefore = structuredClone(left.rows);
    const rightBefore = structuredClone(right.rows);
    for (const joinType of ['inner', 'left', 'right', 'full', 'cross']) {
      const options = {
        joinType,
        condition: (_row, _columns, leftRow, rightRow) => (leftRow.l + rightRow.r) % 4 !== 0,
      };
      if (joinType !== 'cross') {
        options.leftKey = (row) => row.k;
        options.rightKey = (row) => row.k;
      }
      const actual = await new HashJoinOperator(left, right, options).collect();
      assert.deepEqual(actual, referenceJoin(left, right, joinType), `${joinType}, round ${round}`);
    }
    assert.deepEqual(left.rows, leftBefore);
    assert.deepEqual(right.rows, rightBefore);
  }
});

test('head snapshots reuse canonical order without sharing state and block tracking matches stable sorting', async () => {
  const records = [];
  for (let index = 0; index < 72; index += 1) {
    const labels = index === 0
      ? Object.fromEntries([['zone', 'z'], ['__proto__', 'safe'], ['id', 'first']])
      : Object.fromEntries([['zone', `z${index % 5}`], ['id', `series-${index}`], ['app', 'aegis']]);
    records.push({ labels, timestamp: 20, value: index + 0.5 });
    records.push({ labels, timestamp: 10, value: index - 0.5 });
    if (index % 9 === 0) records.push({ labels, timestamp: 20, value: index + 1000 });
  }
  const head = new HeadBlock({ outOfOrderWindowMs: 100, maxSamples: 1000 });
  await head.appendBatch(records);
  const expected = referenceSeriesData(records);
  const actual = head.seriesData();
  assert.deepEqual(actual, expected);

  const firstLabel = Object.keys(actual[0].labels)[0];
  actual[0].labels[firstLabel] = 'mutated';
  actual[0].samples[0].value = Number.NaN;
  actual[0].samples.push({ timestamp: 999, value: 999 });
  assert.deepEqual(head.seriesData(), expected);

  const random = randomSource(0xb10c);
  const state = { blocks: [] };
  const expectedBlocks = [];
  for (let index = 0; index < 500; index += 1) {
    const block = {
      id: index === 499 ? expectedBlocks.at(-1).id : `block-${Math.floor(random() * 80)}-${index}`,
      createdAt: index === 499 ? expectedBlocks.at(-1).createdAt : Math.floor(random() * 40) - 20,
    };
    TSDB.prototype._trackBlock.call(state, block);
    expectedBlocks.push(block);
    expectedBlocks.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
    assert.deepEqual(state.blocks, expectedBlocks, `insertion ${index}`);
  }
});

test('Cycle 12 microbenchmarks compare legacy and streamlined scan, join, and TSDB paths', async (t) => {
  const scanRows = Array.from({ length: 3000 }, (_, row) => (
    Array.from({ length: 8 }, (_, column) => column % 2 === 0 ? row * column : `v-${row}-${column}`)
  ));
  const scan = new TableScanOperator(rowStore(scanRows), table(8));
  const legacyScanTimes = [];
  const directScanTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    await legacyTableScanCollect(scan);
    legacyScanTimes.push(performance.now() - started);
    started = performance.now();
    await scan.collect();
    directScanTimes.push(performance.now() - started);
  }

  const left = {
    columns: [{ name: 'leftKey', key: 'k' }, { name: 'leftValue', key: 'l' }],
    rows: Array.from({ length: 4000 }, (_, index) => ({ k: index % 2500, l: index })),
  };
  const right = {
    columns: [{ name: 'rightKey', key: 'k' }, { name: 'rightValue', key: 'r' }],
    rows: Array.from({ length: 3000 }, (_, index) => ({ k: index % 2500, r: index })),
  };
  const legacyJoinTimes = [];
  const directJoinTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    await legacyInnerJoin(left, right);
    legacyJoinTimes.push(performance.now() - started);
    started = performance.now();
    await new HashJoinOperator(new CollectedOperator(left), new CollectedOperator(right), {
      joinType: 'inner', leftKey: (row) => row.k, rightKey: (row) => row.k,
    }).collect();
    directJoinTimes.push(performance.now() - started);
  }

  const head = new HeadBlock({ maxSamples: 10_000 });
  await head.appendBatch(Array.from({ length: 1500 }, (_, index) => ({
    labels: { zone: `z${index % 20}`, id: `series-${index}`, app: 'benchmark' },
    timestamp: index,
    value: index,
  })));
  const legacySeriesTimes = [];
  const keyedSeriesTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    legacySeriesData(head);
    legacySeriesTimes.push(performance.now() - started);
    started = performance.now();
    head.seriesData();
    keyedSeriesTimes.push(performance.now() - started);
  }

  const existing = Array.from({ length: 4000 }, (_, index) => ({ id: `block-${index}`, createdAt: index * 2 }));
  const inserted = { id: 'block-middle', createdAt: 4000 };
  const legacyTrackTimes = [];
  const binaryTrackTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let blocks = [...existing];
    let started = performance.now();
    blocks.push(inserted);
    blocks.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    legacyTrackTimes.push(performance.now() - started);
    const state = { blocks: [...existing] };
    started = performance.now();
    TSDB.prototype._trackBlock.call(state, inserted);
    binaryTrackTimes.push(performance.now() - started);
  }

  t.diagnostic(`3,000-row, eight-column table scan, entry-array / direct rows: ${median(legacyScanTimes).toFixed(3)} / ${median(directScanTimes).toFixed(3)} ms`);
  t.diagnostic(`4,000 x 3,000 inner hash join, unconditional / conditional bookkeeping: ${median(legacyJoinTimes).toFixed(3)} / ${median(directJoinTimes).toFixed(3)} ms`);
  t.diagnostic(`1,500-series head snapshot, repeated / cached canonical keys: ${median(legacySeriesTimes).toFixed(3)} / ${median(keyedSeriesTimes).toFixed(3)} ms`);
  t.diagnostic(`One block insertion into 4,000 sorted blocks, full sort / binary insertion: ${median(legacyTrackTimes).toFixed(3)} / ${median(binaryTrackTimes).toFixed(3)} ms`);
});
