import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { bitPack, bitUnpack } from '../src/columnar/encodings.mjs';
import { BM25Index } from '../src/search/bm25-index.mjs';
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

/** @param {Iterable<number>} values @param {number} width */
function referenceBitPack(values, width) {
  const input = Array.from(values);
  const output = new Uint8Array(Math.ceil(input.length * width / 8));
  let position = 0;
  for (const value of input) {
    for (let bit = 0; bit < width; bit += 1) {
      if (Math.floor(value / 2 ** bit) % 2 === 1) output[position >>> 3] |= 1 << (position & 7);
      position += 1;
    }
  }
  return output;
}

/** @param {Uint8Array} bytes @param {number} count @param {number} width */
function referenceBitUnpack(bytes, count, width) {
  const output = new Array(count);
  let position = 0;
  for (let index = 0; index < count; index += 1) {
    let value = 0;
    for (let bit = 0; bit < width; bit += 1) {
      if ((bytes[position >>> 3] & (1 << (position & 7))) !== 0) value += 2 ** bit;
      position += 1;
    }
    output[index] = value >>> 0;
  }
  return output;
}

test('buffered bit packing is byte-identical at every width and unsigned boundary', () => {
  const random = randomSource(0xc4b17);
  const lengths = [0, 1, 2, 3, 7, 8, 9, 31, 32, 33, 127];
  for (let width = 0; width <= 32; width += 1) {
    const limit = 2 ** width;
    for (const length of lengths) {
      const values = Array.from({ length }, (_, index) => {
        if (width === 0) return 0;
        if (index % 11 === 0) return 0;
        if (index % 11 === 1) return limit - 1;
        return Math.floor(random() * limit);
      });
      const expected = referenceBitPack(values, width);
      const packed = bitPack(values, width);
      assert.deepEqual(packed, expected, `width=${width}, length=${length}`);
      assert.deepEqual(Array.from(bitUnpack(packed, length, width)), referenceBitUnpack(expected, length, width));
      assert.deepEqual(Array.from(bitUnpack(packed, length, width)), values.map((value) => value >>> 0));
    }
  }

  assert.deepEqual(bitPack([0, 1, 2, 0xffffffff], 32), referenceBitPack([0, 1, 2, 0xffffffff], 32));
  assert.deepEqual(Array.from(bitUnpack(bitPack([0xffffffff], 32), 1, 32)), [0xffffffff]);
  assert.throws(() => bitPack([0, 1, 2], 1), /does not fit/u);
  assert.throws(() => bitPack([-1], 32), /does not fit/u);
  assert.throws(() => bitUnpack(Uint8Array.of(0x80), 1, 1), /padding/u);
  assert.throws(() => bitUnpack(Uint8Array.of(0, 0), 1, 8), /length/u);
});

test('BM25 bounded ranking matches complete sorting for scores, ties, offsets, and mixed IDs', () => {
  const index = new BM25Index();
  const ids = [1, '1', '01', -2, 0, 'a', 'A', 10, '10'];
  for (let id = 2; id < 180; id += 1) ids.push(id);
  for (let position = ids.length - 1; position >= 0; position -= 1) {
    const id = ids[position];
    const repetitions = Math.abs(position * 17 % 9) + 1;
    const text = `${'common '.repeat(repetitions)}shared topic${position % 13} ${position % 7 === 0 ? 'rare' : 'ordinary'}`;
    index.addDocument(id, text, { position });
  }

  for (const query of ['common', 'common OR rare', 'common~1', 'NOT absent']) {
    const complete = index.search(query, { limit: Number.POSITIVE_INFINITY, snippet: false });
    for (const offset of [0, 1, 7, 31, complete.length, complete.length + 20]) {
      for (const limit of [0, 1, 5, 32, 1000]) {
        const actual = index.search(query, { limit, offset, snippet: false });
        assert.deepEqual(actual, complete.slice(offset, offset + limit), `${query}: offset=${offset}, limit=${limit}`);
      }
    }
  }

  for (const tiedIds of [
    Array.from({ length: 80 }, (_, id) => 79 - id),
    Array.from({ length: 80 }, (_, id) => `id-${String(79 - id).padStart(2, '0')}`),
  ]) {
    const tied = new BM25Index();
    for (const id of tiedIds) tied.addDocument(id, 'same text');
    const complete = tied.search('NOT absent', { limit: Number.POSITIVE_INFINITY, snippet: false });
    for (const offset of [0, 3, 40]) {
      for (const limit of [1, 4, 50]) {
        assert.deepEqual(
          tied.search('NOT absent', { limit, offset, snippet: false }),
          complete.slice(offset, offset + limit),
          `tied IDs: offset=${offset}, limit=${limit}`,
        );
      }
    }
  }

  assert.deepEqual(index.search('common', {
    limit: 2,
    offset: Number.MAX_SAFE_INTEGER,
    snippet: false,
  }), []);
  assert.throws(() => index.search('common', { limit: -1 }), RangeError);
  assert.throws(() => index.search('common', { offset: 1.5 }), RangeError);
});

test('BM25 term scoring preserves exact formulas and strongest fuzzy expansion semantics', () => {
  const index = new BM25Index();
  index.addDocument('frequent', 'cat cat dog');
  index.addDocument('single', 'cat dog bird fish');
  index.addDocument('none', 'bird fish otter');
  const [frequent, single] = index.search('cat', { limit: 1 + 1, snippet: false });
  const documents = 3;
  const documentFrequency = 2;
  const averageLength = 10 / 3;
  const idf = Math.log(1 + (documents - documentFrequency + 0.5) / (documentFrequency + 0.5));
  const score = (frequency, length) => idf * ((frequency * 2.2)
    / (frequency + 1.2 * (0.25 + 0.75 * length / averageLength)));
  assert.equal(frequent.id, 'frequent');
  assert.equal(single.id, 'single');
  assert.equal(frequent.score, score(2, 3));
  assert.equal(single.score, score(1, 4));

  const fuzzy = new BM25Index();
  fuzzy.addDocument('short', 'cat');
  fuzzy.addDocument('long', 'cats cats cats cats');
  const exact = fuzzy.search('cat', { limit: Number.POSITIVE_INFINITY, snippet: false });
  const expanded = fuzzy.search('cat~1', { limit: Number.POSITIVE_INFINITY, snippet: false });
  for (const result of expanded) {
    const original = exact.find(({ id }) => id === result.id);
    assert.ok(result.score >= original.score, 'fuzzy expansion keeps the strongest exact or expanded score');
  }
});

test('Gorilla decoding preserves numeric and bigint range semantics without per-sample normalization', () => {
  const numericSamples = [
    { timestamp: -Number.MAX_SAFE_INTEGER, value: -0 },
    { timestamp: -1, value: Number.NaN },
    { timestamp: 0, value: Number.MIN_VALUE },
    { timestamp: 1, value: Number.POSITIVE_INFINITY },
    { timestamp: Number.MAX_SAFE_INTEGER, value: -Number.MAX_VALUE },
  ];
  const numeric = new GorillaChunkDecoder(GorillaChunkEncoder.encode(numericSamples));
  assert.deepEqual(numeric.decodeRange(-(2n ** 63n), 2n ** 63n - 1n), numericSamples);
  assert.deepEqual(numeric.decodeRange(-1n, 1n, { inclusiveStart: false, inclusiveEnd: false }), numericSamples.slice(2, 3));
  assert.deepEqual(numeric.decodeRange(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, {
    inclusiveStart: false,
    inclusiveEnd: false,
  }), numericSamples.slice(1, 4));
  const selected = numeric.decodeRange();
  selected[0].value = 42;
  assert.ok(Object.is(numeric.decodeRange()[0].value, -0));
  assert.ok(Number.isNaN(numeric.decode()[1].value));

  const bigintSamples = [
    { timestamp: -(2n ** 63n), value: 1 },
    { timestamp: -1n, value: 2 },
    { timestamp: 0n, value: 3 },
    { timestamp: 1n, value: 4 },
    { timestamp: 2n ** 63n - 1n, value: 5 },
  ];
  const bigints = new GorillaChunkDecoder(GorillaChunkEncoder.encode(bigintSamples));
  assert.deepEqual(bigints.decodeRange(-1, 1), bigintSamples.slice(1, 4));
  assert.deepEqual(bigints.decodeRange(-(2n ** 63n), 2n ** 63n - 1n, {
    inclusiveStart: false,
    inclusiveEnd: false,
  }), bigintSamples.slice(1, 4));
});

test('Gorilla optimized metadata validation still rejects unsafe numeric timestamp streams', () => {
  const bytes = GorillaChunkEncoder.encode([[0, 7]]).slice();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const unsafe = 2n ** 53n;
  view.setBigInt64(16, unsafe, false);
  view.setBigInt64(24, unsafe, false);
  view.setBigUint64(64, unsafe, false);
  view.setUint32(bytes.length - 4, crc32c(bytes.subarray(0, -4)), false);
  assert.throws(() => new GorillaChunkDecoder(bytes).decode(), /numeric timestamps must be safe integers/u);
  assert.throws(() => new GorillaChunkDecoder(bytes).decodeRange(), /numeric timestamps must be safe integers/u);
});

test('Cycle 4 microbenchmark reports bit packing, BM25 ranking, and Gorilla range timings', (t) => {
  const values = Uint32Array.from({ length: 25_000 }, (_, index) => (index * 7919) % 131072);
  const bitStarted = performance.now();
  for (let round = 0; round < 10; round += 1) {
    const decoded = bitUnpack(bitPack(values, 17), values.length, 17);
    assert.equal(decoded.at(-1), values.at(-1));
  }
  const bitMilliseconds = (performance.now() - bitStarted) / 10;

  const index = new BM25Index();
  for (let id = 0; id < 3000; id += 1) {
    index.addDocument(id, `common shared tokens document ${id % 97} topic${id % 31} alpha beta gamma`);
  }
  const searchStarted = performance.now();
  for (let round = 0; round < 10; round += 1) {
    assert.equal(index.search('common shared tokens', { limit: 10, snippet: false }).length, 10);
  }
  const searchMilliseconds = (performance.now() - searchStarted) / 10;

  const encoder = new GorillaChunkEncoder();
  for (let id = 0; id < 20_000; id += 1) encoder.append(id * 10, Math.sin(id));
  const encoded = encoder.snapshot();
  const gorillaStarted = performance.now();
  for (let round = 0; round < 3; round += 1) {
    assert.equal(new GorillaChunkDecoder(encoded).decodeRange(20_000, 159_990).length, 14_000);
  }
  const gorillaMilliseconds = (performance.now() - gorillaStarted) / 3;

  t.diagnostic(`bitPack+bitUnpack 25k width 17: ${bitMilliseconds.toFixed(3)} ms; BM25 3k matches/top 10: ${searchMilliseconds.toFixed(3)} ms; Gorilla 20k decode/14k range: ${gorillaMilliseconds.toFixed(3)} ms`);
});
