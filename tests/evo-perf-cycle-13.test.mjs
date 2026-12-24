import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { BM25Index } from '../src/search/bm25-index.mjs';
import {
  RESPError,
  RESPParser,
  RESPProtocolError,
  encodeCommand,
  encodeRESP,
  simpleString,
} from '../src/server/resp-codec.mjs';
import { zScoreAnomalies } from '../src/tsdb/analytics.mjs';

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

/** @param {number[]} values */
function median(values) {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

class FullScanRESPParser extends RESPParser {
  _readLine(start) {
    let end = -1;
    const buffer = this._buffer;
    const limit = this._end - 1;
    for (let index = start; index < limit; index += 1) {
      if (buffer[index] === 13 && buffer[index + 1] === 10) {
        end = index;
        break;
      }
    }
    if (end === -1) {
      if (this._end - start > this.maxLineLength) this._fail('Line length limit exceeded');
      return null;
    }
    if (end - start > this.maxLineLength) this._fail('Line length limit exceeded');
    this._offset = end + 2;
    return buffer.toString('utf8', start, end);
  }
}

/** @param {BM25Index} index @param {string} phrase */
function legacyPhraseScores(index, phrase) {
  const terms = index.analyzer.analyze(phrase);
  if (terms.length === 0) return new Map();
  const first = index.postings.get(terms[0].term);
  if (first === undefined) return new Map();
  const basePosition = terms[0].position;
  const candidates = new Map();
  for (const [id] of first) candidates.set(id, 0);
  for (let termIndex = 1; termIndex < terms.length; termIndex += 1) {
    const posting = index.postings.get(terms[termIndex].term);
    if (posting === undefined) return new Map();
    for (const id of candidates.keys()) if (!posting.has(id)) candidates.delete(id);
  }

  const occurrences = new Map();
  for (const id of candidates.keys()) {
    const firstPositions = first.get(id);
    const positionSets = terms.slice(1).map((token) => new Set(index.postings.get(token.term).get(id)));
    let count = 0;
    for (const position of firstPositions) {
      let matches = true;
      for (let termIndex = 1; termIndex < terms.length; termIndex += 1) {
        const expected = position + terms[termIndex].position - basePosition;
        if (!positionSets[termIndex - 1].has(expected)) {
          matches = false;
          break;
        }
      }
      if (matches) count += 1;
    }
    if (count > 0) occurrences.set(id, count);
  }
  const result = new Map();
  for (const [id, frequency] of occurrences) {
    result.set(id, index._score(occurrences.size, frequency, index.documents.get(id).length));
  }
  return result;
}

/** @param {number[]} values */
function referenceMean(values) {
  if (values.length === 0) return Number.NaN;
  let mean = 0;
  for (let index = 0; index < values.length; index += 1) {
    mean += (values[index] - mean) / (index + 1);
  }
  return mean;
}

/** @param {number[]} values */
function referenceVariance(values) {
  if (values.length === 0) return Number.NaN;
  const mean = referenceMean(values);
  let sumSquares = 0;
  for (const value of values) sumSquares += (value - mean) ** 2;
  return sumSquares / values.length;
}

/**
 * @param {Array<{ timestamp: number, value: number, [key: string]: any } | [number, number]>} samples
 * @param {{ windowSize?: number, threshold?: number }} options
 */
function legacyZScores(samples, options) {
  const windowSize = options.windowSize ?? 30;
  const threshold = options.threshold ?? 3;
  const ordered = samples.map((sample, order) => ({
    sample,
    timestamp: Array.isArray(sample) ? sample[0] : sample.timestamp,
    value: Array.isArray(sample) ? sample[1] : sample.value,
    order,
  })).sort((left, right) => left.timestamp - right.timestamp || left.order - right.order);
  const result = [];
  for (let index = windowSize; index < ordered.length; index += 1) {
    const baseline = ordered.slice(index - windowSize, index).map((entry) => entry.value);
    const mean = referenceMean(baseline);
    const deviation = Math.sqrt(referenceVariance(baseline));
    const difference = ordered[index].value - mean;
    if (deviation === 0 && difference === 0) continue;
    const zScore = deviation === 0
      ? Math.sign(difference) * Number.POSITIVE_INFINITY
      : difference / deviation;
    if (Math.abs(zScore) >= threshold) {
      const original = Array.isArray(ordered[index].sample) ? {} : { ...ordered[index].sample };
      result.push({
        ...original,
        timestamp: ordered[index].timestamp,
        value: ordered[index].value,
        zScore,
      });
    }
  }
  return result;
}

test('RESP fragmentation matches whole-buffer decoding across protocols, pipelines, and inline input', () => {
  const values = [
    simpleString('OK'),
    new RESPError('ERR example'),
    0,
    -42,
    9_007_199_254_740_993n,
    3.25,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    null,
    true,
    false,
    Buffer.from([0, 13, 10, 255, 128]),
    'unicode 🙂 東京',
    [simpleString('nested'), 7, Buffer.from('binary')],
    new Set(['a', 'b', 3]),
    new Map([['key', 'value'], ['nested', [1, 2]]]),
  ];
  const random = randomSource(0xc13);
  for (const protocol of [2, 3]) {
    const pipeline = Buffer.concat(values.map((value) => encodeRESP(value, { protocol })));
    const expected = new RESPParser().push(pipeline);
    for (const chunkSize of [1, 2, 3, 7, 31, 97, 1024, pipeline.length]) {
      const parser = new RESPParser();
      const actual = [];
      for (let offset = 0; offset < pipeline.length; offset += chunkSize) {
        actual.push(...parser.push(pipeline.subarray(offset, offset + chunkSize)));
      }
      assert.deepEqual(actual, expected, `RESP${protocol}, chunk ${chunkSize}`);
      assert.equal(parser.bufferedBytes, 0);
    }

    const parser = new RESPParser();
    const actual = [];
    let offset = 0;
    while (offset < pipeline.length) {
      const size = 1 + Math.floor(random() * 23);
      actual.push(...parser.feed(pipeline.subarray(offset, offset + size)));
      offset += size;
    }
    assert.deepEqual(actual, expected, `RESP${protocol}, random chunks`);
  }

  const command = encodeCommand(['PING', 'cycle-13']);
  assert.equal(new RESPParser().push(command).length, 1);
  const inline = Buffer.from(`PING ${'x'.repeat(8192)}\r\nSET key value\r\n`);
  const expectedInline = new RESPParser().push(inline);
  const fragmented = new RESPParser();
  const actualInline = [];
  for (let index = 0; index < inline.length; index += 1) {
    actualInline.push(...fragmented.write(inline.subarray(index, index + 1)));
  }
  assert.deepEqual(actualInline, expectedInline);
  assert.deepEqual(new RESPParser().push('+string\r\n'), ['string']);

  const reset = new RESPParser();
  reset.push('+incomplete');
  reset.reset();
  assert.equal(reset.bufferedBytes, 0);
  assert.deepEqual(reset.push('+fresh\r\n'), ['fresh']);
  assert.throws(() => reset.push('*1\r\n$3\r\nabcXX'), RESPProtocolError);
  assert.equal(reset.bufferedBytes, 0);
  assert.deepEqual(reset.push('+recovered\r\n'), ['recovered']);
});

test('phrase cursors preserve scores and ordering across randomized repeated and gapped terms', () => {
  const random = randomSource(0xb13);
  const vocabulary = ['quick', 'brown', 'fox', 'buffalo', 'the', 'a', 'running', 'forest'];
  const index = new BM25Index();
  for (let id = 0; id < 90; id += 1) {
    const length = Math.floor(random() * 55);
    const text = Array.from({ length }, () => vocabulary[Math.floor(random() * vocabulary.length)]).join(' ');
    index.addDocument(id % 3 === 0 ? `doc-${id}` : id, text, { id });
  }
  index.addDocument('repeat', 'buffalo buffalo buffalo quick the fox');
  index.addDocument('gap', 'quick a fox quick the fox');
  const before = index.serialize();
  const phrases = [
    '', 'the and', 'buffalo', 'buffalo buffalo buffalo', 'quick the fox',
    'quick a fox', 'running forest', 'missing term', 'fox quick brown',
  ];
  for (let round = 0; round < 140; round += 1) {
    phrases.push(Array.from(
      { length: 1 + Math.floor(random() * 5) },
      () => vocabulary[Math.floor(random() * vocabulary.length)],
    ).join(' '));
  }
  for (const phrase of phrases) {
    const terms = index.analyzer.analyze(phrase);
    const actual = terms.length === 0
      ? new Map()
      : index._evaluatePhrase({ type: 'phrase', terms });
    const expected = legacyPhraseScores(index, phrase);
    assert.deepEqual(actual, expected, phrase);
  }
  assert.deepEqual(index.serialize(), before);
  assert.deepEqual(
    index.searchPhrase('quick the fox', { limit: Number.POSITIVE_INFINITY, snippet: false }),
    index.search('"quick the fox"', { limit: Number.POSITIVE_INFINITY, snippet: false }),
  );
});

test('z-score scratch reuse preserves exact arithmetic, sample identity rules, and input ownership', () => {
  const random = randomSource(0xa13);
  const samples = Array.from({ length: 240 }, (_, index) => ({
    timestamp: Math.floor(random() * 80),
    value: Math.sin(index / 9) * 20 + (index % 47 === 0 ? 100 : 0),
    extra: { index },
  }));
  samples.push([80, -0], [80, Number.MIN_VALUE], [79, Number.MAX_VALUE], [78, -Number.MAX_VALUE]);
  const before = structuredClone(samples);
  for (const windowSize of [1, 2, 3, 10, 31, 100, 300]) {
    for (const threshold of [0.5, 3]) {
      const options = { windowSize, threshold };
      assert.deepEqual(zScoreAnomalies(samples, options), legacyZScores(samples, options));
    }
  }
  assert.deepEqual(samples, before);

  const tuples = [...Array.from({ length: 12 }, (_, index) => [index, 5]), [12, 50]];
  assert.deepEqual(zScoreAnomalies(tuples, { windowSize: 12 }), [
    { timestamp: 12, value: 50, zScore: Number.POSITIVE_INFINITY },
  ]);
  assert.deepEqual(zScoreAnomalies([], { windowSize: 2 }), []);
  assert.deepEqual(zScoreAnomalies(samples, { windowSize: Number.MAX_SAFE_INTEGER }), []);
});

test('Cycle 13 microbenchmarks compare full scans, position sets, and per-window allocations', (t) => {
  const inline = Buffer.from(`PING ${'x'.repeat(4096)}\r\n`);
  const fullScanTimes = [];
  const resumedScanTimes = [];
  for (let round = 0; round < 7; round += 1) {
    for (const [Parser, times] of [[FullScanRESPParser, fullScanTimes], [RESPParser, resumedScanTimes]]) {
      const started = performance.now();
      for (let run = 0; run < 10; run += 1) {
        const parser = new Parser();
        const output = [];
        for (let index = 0; index < inline.length; index += 1) {
          output.push(...parser.push(inline.subarray(index, index + 1)));
        }
        assert.equal(output.length, 1);
      }
      times.push(performance.now() - started);
    }
  }

  const index = new BM25Index();
  for (let id = 0; id < 1000; id += 1) {
    index.addDocument(id, Array.from({ length: 120 }, (_, position) => (
      `term${position % 12}${position % 12 === 0 && id % 3 === 0 ? ' phrase target' : ''}`
    )).join(' '));
  }
  const positionSetTimes = [];
  const cursorTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 20; run += 1) legacyPhraseScores(index, 'term0 phrase target');
    positionSetTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 20; run += 1) {
      index._evaluatePhrase({ type: 'phrase', terms: index.analyzer.analyze('term0 phrase target') });
    }
    cursorTimes.push(performance.now() - started);
  }

  const samples = Array.from({ length: 3000 }, (_, timestamp) => ({
    timestamp,
    value: Math.sin(timestamp) * 10 + (timestamp % 101 === 0 ? 50 : 0),
  }));
  const options = { windowSize: 100, threshold: 3 };
  const allocatingTimes = [];
  const scratchTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    legacyZScores(samples, options);
    allocatingTimes.push(performance.now() - started);
    started = performance.now();
    zScoreAnomalies(samples, options);
    scratchTimes.push(performance.now() - started);
  }

  t.diagnostic(`Ten byte-fragmented 4 KiB inline commands, full / resumed line scans: ${median(fullScanTimes).toFixed(3)} / ${median(resumedScanTimes).toFixed(3)} ms`);
  t.diagnostic(`Twenty three-term phrase queries over 1,000 documents, position sets / cursors: ${median(positionSetTimes).toFixed(3)} / ${median(cursorTimes).toFixed(3)} ms`);
  t.diagnostic(`3,000 samples with 100-value z-score windows, allocating / reusable baselines: ${median(allocatingTimes).toFixed(3)} / ${median(scratchTimes).toFixed(3)} ms`);
});
