import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { ColumnFileReader, ColumnFileWriter } from '../src/columnar/column-file.mjs';
import { encodeColumn } from '../src/columnar/encodings.mjs';
import { SetOpOperator } from '../src/query/executor.mjs';
import { BloomFilter } from '../src/storage/bloom.mjs';
import { Simple8b, Varint } from '../src/tsdb/compression.mjs';

const SIMPLE8B_MODES = [
  undefined,
  undefined,
  { count: 60, width: 1 },
  { count: 30, width: 2 },
  { count: 20, width: 3 },
  { count: 15, width: 4 },
  { count: 12, width: 5 },
  { count: 10, width: 6 },
  { count: 8, width: 7 },
  { count: 7, width: 8 },
  { count: 6, width: 10 },
  { count: 5, width: 12 },
  { count: 4, width: 15 },
  { count: 3, width: 20 },
  { count: 2, width: 30 },
  { count: 1, width: 60 },
];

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

/** @param {Uint8Array[]} chunks */
function concatenate(chunks) {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

/** @param {Array<number|bigint>} values */
function referenceSimple8b(values) {
  const normalized = [];
  let useBigInt = false;
  for (const value of values) {
    if (typeof value === 'number') {
      assert.ok(Number.isSafeInteger(value) && value >= 0);
      normalized.push(BigInt(value));
    } else {
      assert.equal(typeof value, 'bigint');
      assert.ok(value >= 0n && value <= (1n << 60n) - 1n);
      normalized.push(value);
      useBigInt = true;
    }
  }
  const chunks = [Uint8Array.of(useBigInt ? 1 : 0), Varint.encode(values.length)];
  let offset = 0;
  while (offset < normalized.length) {
    if (offset + 240 <= normalized.length
      && normalized.slice(offset, offset + 240).every((value) => value === 0n)) {
      chunks.push(new Uint8Array(8));
      offset += 240;
      continue;
    }
    if (offset + 120 <= normalized.length
      && normalized.slice(offset, offset + 120).every((value) => value === 1n)) {
      const bytes = new Uint8Array(8);
      new DataView(bytes.buffer).setBigUint64(0, 1n << 60n, false);
      chunks.push(bytes);
      offset += 120;
      continue;
    }
    let selected;
    for (let selector = 2; selector < SIMPLE8B_MODES.length; selector += 1) {
      const mode = SIMPLE8B_MODES[selector];
      if (offset + mode.count > normalized.length) continue;
      const limit = 1n << BigInt(mode.width);
      let fits = true;
      for (let index = 0; index < mode.count; index += 1) {
        if (normalized[offset + index] >= limit) {
          fits = false;
          break;
        }
      }
      if (fits) {
        selected = { selector, mode };
        break;
      }
    }
    assert.notEqual(selected, undefined);
    let word = BigInt(selected.selector) << 60n;
    for (let index = 0; index < selected.mode.count; index += 1) {
      word |= normalized[offset + index] << BigInt(60 - selected.mode.width * (index + 1));
    }
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, word, false);
    chunks.push(bytes);
    offset += selected.mode.count;
  }
  return concatenate(chunks);
}

/** @param {any} value @param {Set<object>} [seen] @param {number} [depth] */
function referenceCanonical(value, seen = new Set(), depth = 0) {
  assert.ok(depth <= 128);
  if (value === null || value === undefined) return ['null'];
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return ['number', 'NaN'];
    if (Object.is(value, -0)) return ['number', 0];
  }
  if (value instanceof Date) return ['date', value.getTime()];
  if (Array.isArray(value)) {
    assert.equal(seen.has(value), false);
    seen.add(value);
    const result = ['array', value.map((item) => referenceCanonical(item, seen, depth + 1))];
    seen.delete(value);
    return result;
  }
  if (typeof value === 'object') {
    assert.equal(seen.has(value), false);
    seen.add(value);
    const result = ['object', Object.fromEntries(Object.keys(value).sort()
      .map((key) => [key, referenceCanonical(value[key], seen, depth + 1)]))];
    seen.delete(value);
    return result;
  }
  return [typeof value, String(value)];
}

/** @param {any} value */
function referenceStableKey(value) {
  return JSON.stringify(referenceCanonical(value));
}

const REFERENCE_NULL = Symbol('null');
const REFERENCE_EMPTY = Symbol('empty');

/** @param {any} value */
function referenceSingleKey(value) {
  if (value === null || value === undefined) return REFERENCE_NULL;
  if (['string', 'number', 'bigint', 'boolean'].includes(typeof value)) return value;
  return referenceStableKey(value);
}

/** @param {object} row @param {object[]} columns */
function referenceRowKey(row, columns) {
  return referenceStableKey(columns.map((column) => row[column.key]));
}

/** @param {object[]} rows @param {object[]} columns */
function referenceDistinct(rows, columns) {
  const seen = new Set();
  const output = [];
  for (const row of rows) {
    const key = columns.length === 1 ? referenceSingleKey(row[columns[0].key]) : referenceRowKey(row, columns);
    if (!seen.has(key)) {
      seen.add(key);
      output.push(row);
    }
  }
  return output;
}

/** @param {object} left @param {object} right @param {string} operator @param {boolean} [all] */
function referenceSetOperation(left, right, operator, all = false) {
  const columns = left.columns.map((column, index) => ({ ...column, key: `c${index}` }));
  const convert = (relation) => relation.rows.map((source) => Object.fromEntries(
    columns.map((column, index) => [column.key, source[relation.columns[index].key] ?? null]),
  ));
  const leftRows = convert(left);
  const rightRows = convert(right);
  let rows;
  if (operator === 'UNION') rows = all ? [...leftRows, ...rightRows] : referenceDistinct([...leftRows, ...rightRows], columns);
  else {
    const rightKeys = new Set(rightRows.map((row) => referenceRowKey(row, columns)));
    if (operator === 'INTERSECT') {
      rows = referenceDistinct(leftRows.filter((row) => rightKeys.has(referenceRowKey(row, columns))), columns);
    } else if (operator === 'EXCEPT') {
      rows = referenceDistinct(leftRows.filter((row) => !rightKeys.has(referenceRowKey(row, columns))), columns);
    } else throw new RangeError(`unsupported operator ${operator}`);
  }
  return { columns, rows };
}

/** @param {any} value @param {string} type */
function referenceBloomKey(value, type) {
  return encodeColumn([type === 'float64' && Object.is(value, -0) ? 0 : value], type, { encoding: 'plain' });
}

/** @param {any[]} values @param {string} type @param {number} rate */
function referenceLegacyBloom(values, type, rate = 0.01) {
  const distinctValues = values.filter((value) => value !== null)
    .filter((value) => !(typeof value === 'number' && Number.isNaN(value)));
  return BloomFilter.build(distinctValues.map((value) => referenceBloomKey(value, type)), rate).serialize();
}

/** @param {any[]} values @param {string} type @param {number} rate */
function referenceDirectBloom(values, type, rate = 0.01) {
  let count = 0;
  for (const value of values) {
    if (value !== null && !(typeof value === 'number' && Number.isNaN(value))) count += 1;
  }
  const bloom = new BloomFilter(Math.max(1, count), rate);
  for (const value of values) {
    if (value !== null && !(typeof value === 'number' && Number.isNaN(value))) {
      bloom.add(referenceBloomKey(value, type));
    }
  }
  return bloom.serialize();
}

/** @param {number[]} values */
function median(values) {
  return values.sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

test('Simple8b preserves independent selector bytes and decoded types across runs and mode boundaries', () => {
  const cases = [
    [],
    [0],
    [1],
    Array(239).fill(0),
    Array(240).fill(0),
    [...Array(240).fill(0), 2],
    Array(119).fill(1),
    Array(120).fill(1),
    [...Array(120).fill(1), 2],
    [...Array(240).fill(0), ...Array(120).fill(1), 7],
    [0, 1, 2, 3, 7, 15, 31, 63, 127, 255, 1023, 4095, 32767, 1048575, 1073741823, (1n << 60n) - 1n],
  ];
  const random = randomSource(0xc9a11);
  for (let round = 0; round < 100; round += 1) {
    const values = [];
    const size = Math.floor(random() * 900);
    for (let index = 0; index < size; index += 1) {
      const width = 1 + Math.floor(random() * 60);
      const maximum = 1n << BigInt(width);
      values.push(BigInt(Math.floor(random() * Number(maximum > 0x100000000n ? 0x100000000n : maximum))));
    }
    cases.push(values);
  }
  for (const values of cases) {
    for (const input of [values, values.map((value) => BigInt(value))]) {
      const actual = Simple8b.encode(input);
      assert.deepEqual(actual, referenceSimple8b(input));
      const expected = input.some((value) => typeof value === 'bigint') ? input.map(BigInt) : input;
      assert.deepEqual(Simple8b.decode(actual), expected);
    }
  }
});

test('SQL set operations match the full-sort canonical-row model for every operator and value shape', async () => {
  const scalarValues = [
    null, undefined, '', 'alpha', '🚀', true, false, 0, -0, 1, 1n, NaN, Infinity, -Infinity,
    new Date(0), new Date(1735689600000), [], [1, null, '1'], [1n, { b: 2, a: 1 }],
    {}, { a: 1, b: 2 }, { b: 2, a: 1 }, { nested: [NaN, -0, undefined] },
  ];
  const random = randomSource(0xc9b22);
  for (let round = 0; round < 100; round += 1) {
    const columnCount = round % 4;
    const makeRelation = (prefix) => ({
      columns: Array.from({ length: columnCount }, (_, index) => ({ name: `${prefix}${index}`, key: `${prefix}${index}` })),
      rows: Array.from({ length: Math.floor(random() * 30) }, () => Object.fromEntries(
        Array.from({ length: columnCount }, (_, index) => [`${prefix}${index}`, scalarValues[Math.floor(random() * scalarValues.length)]]),
      )),
    });
    const left = makeRelation('l');
    const right = makeRelation('r');
    const before = structuredClone([left, right]);
    for (const operator of ['UNION', 'INTERSECT', 'EXCEPT']) {
      for (const all of operator === 'UNION' ? [false, true] : [false]) {
        const actual = await new SetOpOperator(left, right, { operator, all }).collect();
        assert.deepEqual(actual, referenceSetOperation(left, right, operator, all), `${operator}/${all}/round ${round}`);
      }
    }
    assert.deepEqual([left, right], before);
  }
  const empty = { columns: [], rows: [{}, {}, {}] };
  assert.equal((await new SetOpOperator(empty, empty, { operator: 'INTERSECT' }).collect()).rows.length, 1);
  await assert.rejects(new SetOpOperator(empty, empty, { operator: 'MERGE' }).collect(), /Unsupported set operator/);
  const cyclic = { columns: [{ name: 'x', key: 'x' }], rows: [{ x: null }] };
  cyclic.rows[0].x = cyclic.rows[0];
  const emptySingle = { columns: [{ name: 'x', key: 'x' }], rows: [] };
  await assert.rejects(new SetOpOperator(cyclic, emptySingle, { operator: 'EXCEPT' }).collect(), /cyclic/);
});

test('columnar Bloom construction preserves exact serialized filters and query behavior', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'aegis-perf-c9-bloom-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const path = join(root, 'blooms.acf');
  const schema = [
    { name: 'i', type: 'int32' },
    { name: 'f', type: 'float64' },
    { name: 's', type: 'string' },
    { name: 'b', type: 'bool' },
    { name: 'empty', type: 'string' },
  ];
  const columns = {
    i: [null, -2147483648, -1, 0, 1, 2147483647, 1, null],
    f: [null, NaN, -0, 0, Infinity, -Infinity, 1.5, NaN],
    s: [null, '', 'alpha', 'héllo 世界', '🚀', 'alpha', '', null],
    b: [null, true, false, true, false, null, true, false],
    empty: Array(8).fill(null),
  };
  const writer = new ColumnFileWriter(path, schema, {
    rowGroupSize: 8,
    pageSize: 3,
    bloomFilters: true,
    bloomFalsePositiveRate: 0.02,
  });
  writer.addRows(Array.from({ length: 8 }, (_, index) => Object.fromEntries(
    schema.map(({ name }) => [name, columns[name][index]]),
  )));
  await writer.finish();
  const reader = await ColumnFileReader.open(path);
  t.after(() => reader.close());
  for (const { name, type } of schema) {
    const actual = Buffer.from(reader.rowGroups[0].columns[name].bloomFilter, 'base64');
    assert.deepEqual(actual, Buffer.from(referenceLegacyBloom(columns[name], type, 0.02)), name);
    assert.deepEqual(actual, Buffer.from(referenceDirectBloom(columns[name], type, 0.02)), name);
  }
  assert.deepEqual(await reader.scan({ predicate: { column: 'f', op: '=', value: -0 } }), [
    { i: -1, f: -0, s: 'alpha', b: false, empty: null },
    { i: 0, f: 0, s: 'héllo 世界', b: true, empty: null },
  ]);
  assert.deepEqual(await reader.scan({ predicate: { column: 'f', op: '=', value: NaN } }), []);
  assert.deepEqual(await reader.scan({ predicate: { column: 's', op: '=', value: 'absent' } }), []);
  assert.equal(await reader.verifyChecksum(), true);
});

test('Cycle 9 microbenchmark reports Simple8b, set-operation, and Bloom timings', async (t) => {
  const simpleValues = [
    ...Array(24_000).fill(0),
    ...Array(12_000).fill(1),
    ...Array.from({ length: 6000 }, (_, index) => index % 1024),
  ];
  const slicedTimings = [];
  const directTimings = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let iteration = 0; iteration < 10; iteration += 1) referenceSimple8b(simpleValues);
    slicedTimings.push(performance.now() - started);
    started = performance.now();
    for (let iteration = 0; iteration < 10; iteration += 1) Simple8b.encode(simpleValues);
    directTimings.push(performance.now() - started);
  }

  const left = {
    columns: [{ name: 'a', key: 'a' }, { name: 'b', key: 'b' }],
    rows: Array.from({ length: 4000 }, (_, index) => ({ a: index % 1700, b: { group: index % 11, parity: index % 2 } })),
  };
  const right = {
    columns: [{ name: 'x', key: 'x' }, { name: 'y', key: 'y' }],
    rows: Array.from({ length: 3000 }, (_, index) => ({ x: (index * 3) % 1700, y: { group: (index * 3) % 11, parity: (index * 3) % 2 } })),
  };
  const legacySetTimings = [];
  const fusedSetTimings = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let iteration = 0; iteration < 10; iteration += 1) referenceSetOperation(left, right, 'INTERSECT');
    legacySetTimings.push(performance.now() - started);
    started = performance.now();
    for (let iteration = 0; iteration < 10; iteration += 1) {
      await new SetOpOperator(left, right, { operator: 'INTERSECT' }).collect();
    }
    fusedSetTimings.push(performance.now() - started);
  }

  const bloomValues = Array.from({ length: 20_000 }, (_, index) => (
    index % 17 === 0 ? null : index % 19 === 0 ? NaN : index % 23 === 0 ? -0 : index * 0.25
  ));
  const legacyBloomTimings = [];
  const directBloomTimings = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let iteration = 0; iteration < 5; iteration += 1) referenceLegacyBloom(bloomValues, 'float64');
    legacyBloomTimings.push(performance.now() - started);
    started = performance.now();
    for (let iteration = 0; iteration < 5; iteration += 1) referenceDirectBloom(bloomValues, 'float64');
    directBloomTimings.push(performance.now() - started);
  }

  t.diagnostic(`10 Simple8b encodes of 42,000 values, sliced runs / direct runs: ${median(slicedTimings).toFixed(3)} / ${median(directTimings).toFixed(3)} ms`);
  t.diagnostic(`10 two-column INTERSECT operations, filter+distinct / fused: ${median(legacySetTimings).toFixed(3)} / ${median(fusedSetTimings).toFixed(3)} ms`);
  t.diagnostic(`5 Bloom builds over 20,000 values, filtered key arrays / two-pass direct: ${median(legacyBloomTimings).toFixed(3)} / ${median(directBloomTimings).toFixed(3)} ms`);
});
