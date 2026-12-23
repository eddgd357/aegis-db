import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
  SortOperator,
  TopNOperator,
} from '../src/query/executor.mjs';
import { EquiDepthHistogram } from '../src/query/optimizer.mjs';
import { crc32c } from '../src/storage/crc32.mjs';
import {
  GorillaChunkDecoder,
  GorillaChunkEncoder,
} from '../src/tsdb/compression.mjs';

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

test('TopN matches stable full sorting for boundaries, offsets, nulls, dates, and bigints', async () => {
  const numericRows = Array.from({ length: 600 }, (_, index) => ({
    c0: index % 17 === 0 ? null
      : index % 19 === 0 ? undefined
        : index % 23 === 0 ? Number.NaN
          : (index * 37) % 9 - 4,
    c1: `group:${index % 5}`,
  }));
  const dateRows = Array.from({ length: 80 }, (_, index) => ({
    c0: index % 13 === 0 ? null : new Date(1_700_000_000_000 + (index % 11) * 1000),
    c1: BigInt(index % 7),
  }));
  const bigintRows = Array.from({ length: 80 }, (_, index) => ({
    c0: index % 13 === 0 ? undefined : BigInt((index * 19) % 17 - 8),
    c1: BigInt(index % 7),
  }));
  const cases = [
    [numericRows, [{ direction: 'DESC', nulls: 'LAST' }, { direction: 'ASC', nulls: 'FIRST' }]],
    [dateRows, [{ direction: 'ASC', nulls: 'FIRST' }, { direction: 'DESC', nulls: 'LAST' }]],
    [bigintRows, [{ direction: 'DESC', nulls: 'FIRST' }, { direction: 'ASC', nulls: 'LAST' }]],
  ];
  const limits = [[1, 0], [7, 3], [32, 17], [1000, 0], [5, 10_000], [0, 0], [-1, 2], [Infinity, 2], [2, -1]];

  for (const [rows, directions] of cases) {
    const relation = {
      columns: [{ name: 'a', key: 'c0' }, { name: 'b', key: 'c1' }],
      rows,
    };
    let evaluations = 0;
    const orderBy = directions.map((direction, index) => ({
      ...direction,
      expression: (row) => {
        evaluations += 1;
        return row[`c${index}`];
      },
    }));
    const expected = await new SortOperator(relation, orderBy).collect();
    assert.equal(evaluations, rows.length * 2);
    for (const [limit, offset] of limits) {
      evaluations = 0;
      const actual = await new TopNOperator(relation, orderBy, limit, offset).collect();
      assert.deepEqual(actual.rows, expected.rows.slice(offset, offset + limit), `limit=${limit}, offset=${offset}`);
      assert.equal(actual.columns, relation.columns);
      assert.equal(evaluations, rows.length * 2, 'every sort key is evaluated exactly once');
    }
  }
});

test('histogram construction matches an independent bucket model without changing input', () => {
  const random = randomSource(0xc2a1157);
  const values = Array.from({ length: 5000 }, (_, index) => {
    if (index % 97 === 0) return null;
    if (index % 193 === 0) return undefined;
    return Math.floor(random() * 701) - 350;
  });
  const original = values.slice();

  for (const bucketCount of [1, 2, 7, 16, 128, 6000]) {
    const nonNull = values.filter((value) => value !== null && value !== undefined).sort((a, b) => a - b);
    const expected = [];
    let start = 0;
    while (start < nonNull.length) {
      const remainingBuckets = Math.max(1, bucketCount - expected.length);
      let end = Math.min(nonNull.length, start + Math.ceil((nonNull.length - start) / remainingBuckets));
      while (end < nonNull.length && nonNull[end - 1] === nonNull[end]) end += 1;
      expected.push({
        lower: nonNull[start],
        upper: nonNull[end - 1],
        frequency: end - start,
        distinctCount: new Set(nonNull.slice(start, end)).size,
      });
      start = end;
    }

    const histogram = new EquiDepthHistogram(values, bucketCount);
    assert.deepEqual(histogram.buckets, expected, `bucketCount=${bucketCount}`);
    assert.deepEqual(histogram.boundaries, expected.map((bucket) => bucket.upper));
    assert.deepEqual(histogram.frequencies, expected.map((bucket) => bucket.frequency));
    assert.equal(histogram.rowCount, values.length);
    assert.equal(histogram.totalCount, nonNull.length);
    assert.equal(histogram.nullCount, values.length - nonNull.length);
    assert.equal(histogram.distinctCount, new Set(nonNull).size);
    for (const value of [-351, -350, -1, 0, 1, 350, 351, null]) {
      const frequency = nonNull.filter((candidate) => candidate === value).length;
      assert.equal(histogram.equals(value), frequency === 0 ? 0 : frequency / nonNull.length);
    }
  }
  assert.deepEqual(values, original);
});

test('Gorilla ranges allocate only selected samples and preserve numeric and bigint boundaries', () => {
  const samples = Array.from({ length: 160 }, (_, index) => ({
    timestamp: (index - 80) * 7 + index % 3,
    value: index % 17 === 0 ? Number.NaN : Math.sin(index),
  }));
  const encoded = GorillaChunkEncoder.encode(samples);
  const decoded = new GorillaChunkDecoder(encoded).decode();
  const ranges = [
    [undefined, undefined],
    [-100, 100],
    [samples[20].timestamp, samples[120].timestamp],
    [samples[40].timestamp, samples[40].timestamp],
    [1000, 2000],
    [20, 10],
  ];

  for (const [minimum, maximum] of ranges) {
    for (const inclusiveStart of [true, false]) {
      for (const inclusiveEnd of [true, false]) {
        const expected = decoded.filter(({ timestamp }) => (
          (minimum === undefined || (inclusiveStart ? timestamp >= minimum : timestamp > minimum))
          && (maximum === undefined || (inclusiveEnd ? timestamp <= maximum : timestamp < maximum))
        ));
        const decoder = new GorillaChunkDecoder(encoded);
        const actual = decoder.decodeRange(minimum, maximum, { inclusiveStart, inclusiveEnd });
        assert.deepEqual(actual, expected);
        assert.equal(decoder._samples, undefined);
        if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
          assert.equal(decoder._decodedColumns, undefined);
          continue;
        }
        const columns = decoder._decodedColumns;
        assert.equal(columns.timestamps.length, samples.length);
        assert.equal(columns.values.length, samples.length);
        assert.deepEqual(decoder.range(minimum, maximum, { inclusiveStart, inclusiveEnd }), expected);
        assert.equal(decoder._decodedColumns, columns, 'subsequent ranges reuse decoded columns');
      }
    }
  }

  const decoder = new GorillaChunkDecoder(encoded);
  const selected = decoder.decodeRange(-100, 100);
  selected[0].value = 12345;
  assert.notEqual(decoder.decodeRange(-100, 100)[0].value, 12345);
  assert.deepEqual(decoder.decode(), decoded);
  assert.equal(decoder._samples.length, samples.length);

  const bigintSamples = [
    { timestamp: -(2n ** 63n), value: 1 },
    { timestamp: -1n, value: 2 },
    { timestamp: 0n, value: 3 },
    { timestamp: 1n, value: 4 },
    { timestamp: 2n ** 63n - 1n, value: 5 },
  ];
  const bigintDecoder = new GorillaChunkDecoder(GorillaChunkEncoder.encode(bigintSamples));
  assert.deepEqual(bigintDecoder.decodeRange(-1n, 2n ** 63n - 1n, { inclusiveEnd: false }), bigintSamples.slice(1, 4));
  assert.deepEqual(new GorillaChunkDecoder(GorillaChunkEncoder.encode([])).decodeRange(), []);
});

test('Gorilla range decoding validates timestamp metadata even when all samples are excluded', () => {
  const bytes = GorillaChunkEncoder.encode([[10, 1], [20, 2], [30, 3]]).slice();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setBigInt64(16, 11n, false);
  view.setUint32(bytes.length - 4, crc32c(bytes.subarray(0, -4)), false);
  const decoder = new GorillaChunkDecoder(bytes);
  assert.throws(() => decoder.decodeRange(20, 20), /timestamp bounds do not match/);
  assert.throws(() => decoder.decodeRange(1000, 2000), /timestamp bounds do not match/);
});

test('Cycle 2 microbenchmark reports TopN, histogram, and ranged decode timings', async (t) => {
  const rows = Array.from({ length: 12_000 }, (_, index) => ({
    c0: (index * 7919) % 12_007,
    c1: index % 13,
  }));
  const relation = { columns: [{ name: 'a', key: 'c0' }, { name: 'b', key: 'c1' }], rows };
  const orderBy = [
    { expression: (row) => row.c0, direction: 'DESC', nulls: 'LAST' },
    { expression: (row) => row.c1, direction: 'ASC', nulls: 'LAST' },
  ];
  const values = Array.from({ length: 50_000 }, (_, index) => (index * 7919) % 25_000);
  const encoder = new GorillaChunkEncoder();
  for (let index = 0; index < 25_000; index += 1) encoder.append(index * 10, Math.sin(index));
  const encoded = encoder.snapshot();

  const topStarted = performance.now();
  for (let round = 0; round < 12; round += 1) {
    const result = await new TopNOperator(relation, orderBy, 24, 8).collect();
    assert.equal(result.rows.length, 24);
  }
  const topMilliseconds = performance.now() - topStarted;

  const histogramStarted = performance.now();
  for (let round = 0; round < 10; round += 1) {
    assert.equal(new EquiDepthHistogram(values, 16).totalCount, values.length);
  }
  const histogramMilliseconds = performance.now() - histogramStarted;

  const rangeStarted = performance.now();
  for (let round = 0; round < 12; round += 1) {
    const result = new GorillaChunkDecoder(encoded).decodeRange(50_000, 150_000);
    assert.equal(result.length, 10_001);
    assert.equal(result[0].timestamp, 50_000);
  }
  const rangeMilliseconds = performance.now() - rangeStarted;

  t.diagnostic(`TopN: ${(topMilliseconds / 12).toFixed(3)} ms/query; histogram: ${(histogramMilliseconds / 10).toFixed(3)} ms/build; Gorilla range: ${(rangeMilliseconds / 12).toFixed(3)} ms/decode`);
});
