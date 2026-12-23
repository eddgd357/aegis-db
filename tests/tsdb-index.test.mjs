import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import {
  ARRAY_CONTAINER_LIMIT,
  InvertedIndex,
  PostingList,
  canonicalSeriesKey,
  canonicalizeLabelSet,
  encodeSeriesKey,
  fingerprintLabels,
  fnv1a,
  normalizeLabelSet,
  normalizeLabels,
  seriesFingerprint,
} from '../src/tsdb/index.mjs';

/** @param {number} seed @returns {() => number} */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** @param {Iterable<number>} ids @returns {number[]} */
function sorted(ids) {
  return Array.from(new Set(ids)).sort((left, right) => left - right);
}

/**
 * @param {Record<string, string>} labels
 * @param {{ label: string, operator: string, value: string }} matcher
 * @returns {boolean}
 */
function bruteMatcher(labels, matcher) {
  const actual = Object.hasOwn(labels, matcher.label) ? labels[matcher.label] : '';
  switch (matcher.operator) {
    case '=': return actual === matcher.value;
    case '!=': return actual !== matcher.value;
    case '=~': return new RegExp(`^(?:${matcher.value})$`, 'u').test(actual);
    case '!~': return !new RegExp(`^(?:${matcher.value})$`, 'u').test(actual);
    default: throw new RangeError(`unknown operator ${matcher.operator}`);
  }
}

test('PostingList keeps sorted unique uint32 IDs and validates membership inputs', () => {
  const list = new PostingList([9, 1, 5, 1, 0, 0xffffffff, 5]);
  assert.deepEqual(list.toArray(), [0, 1, 5, 9, 0xffffffff]);
  assert.equal(list.size, 5);
  assert.deepEqual([...list], list.toArray());
  assert.equal(list.containerType, 'array');
  assert.equal(list.container, 'array');
  assert.equal(list.isBitmap, false);
  assert.equal(list.has(5), true);
  assert.equal(list.has(6), false);
  assert.equal(list.add(6), list);
  assert.deepEqual(list.toArray().slice(0, 5), [0, 1, 5, 6, 9]);
  list.add(6);
  assert.equal(list.size, 6);
  assert.equal(list.remove(6), true);
  assert.equal(list.remove(6), false);
  assert.equal(list.delete(5), true);
  assert.deepEqual(list.toArray(), [0, 1, 9, 0xffffffff]);

  for (const invalid of [-1, 1.5, Number.NaN, 0x100000000, '1', null]) {
    assert.throws(() => list.add(invalid), RangeError);
    assert.throws(() => list.has(invalid), RangeError);
    assert.throws(() => list.remove(invalid), RangeError);
  }
  assert.throws(() => new PostingList(null), TypeError);
  assert.throws(() => new PostingList([0x100000000]), RangeError);
});

test('PostingList transitions array -> bitmap -> array and roundtrips each representation', () => {
  const list = new PostingList();
  for (let id = 0; id < ARRAY_CONTAINER_LIMIT; id += 1) {
    list.add(id);
    assert.equal(list.containerType, 'array');
  }
  assert.equal(list.size, ARRAY_CONTAINER_LIMIT);
  list.add(ARRAY_CONTAINER_LIMIT);
  assert.equal(list.containerType, 'bitmap');
  assert.equal(list.isBitmap, true);
  assert.equal(list.size, ARRAY_CONTAINER_LIMIT + 1);
  list.add(100);
  assert.equal(list.size, ARRAY_CONTAINER_LIMIT + 1);

  const denseBytes = list.serialize();
  const dense = PostingList.deserialize(denseBytes);
  assert.equal(dense.containerType, 'bitmap');
  assert.deepEqual(dense.toArray(), list.toArray());
  assert.deepEqual(PostingList.fromBuffer(Buffer.from(denseBytes)).toArray(), list.toArray());
  assert.deepEqual(PostingList.deserialize(list.toBuffer()).toArray(), list.toArray());

  assert.equal(list.remove(ARRAY_CONTAINER_LIMIT), true);
  assert.equal(list.containerType, 'array');
  assert.equal(list.size, ARRAY_CONTAINER_LIMIT);
  const sparse = PostingList.deserialize(list.serialize());
  assert.equal(sparse.containerType, 'array');
  assert.deepEqual(sparse.toArray(), list.toArray());
  assert.equal(sparse.compact(), sparse);
});

test('randomized PostingList set operations match JavaScript Set across container modes', () => {
  const random = mulberry32(0x08a661);
  for (let round = 0; round < 60; round += 1) {
    const leftIds = new Set();
    const rightIds = new Set();
    const leftSize = Math.floor(random() * 7000);
    const rightSize = Math.floor(random() * 7000);
    for (let index = 0; index < leftSize; index += 1) {
      leftIds.add(Math.floor(random() * 18000));
    }
    for (let index = 0; index < rightSize; index += 1) {
      rightIds.add(Math.floor(random() * 18000));
    }
    const left = new PostingList(leftIds);
    const right = new PostingList(rightIds);

    const expectedIntersection = [...leftIds].filter((id) => rightIds.has(id));
    const expectedUnion = new Set([...leftIds, ...rightIds]);
    const expectedDifference = [...leftIds].filter((id) => !rightIds.has(id));
    assert.deepEqual(PostingList.intersect(left, right).toArray(), sorted(expectedIntersection), `intersection ${round}`);
    assert.deepEqual(PostingList.union(left, right).toArray(), sorted(expectedUnion), `union ${round}`);
    assert.deepEqual(PostingList.difference(left, right).toArray(), sorted(expectedDifference), `difference ${round}`);
    assert.deepEqual(left.intersect(right).toArray(), sorted(expectedIntersection));
    assert.deepEqual(left.union(right).toArray(), sorted(expectedUnion));
    assert.deepEqual(left.difference(right).toArray(), sorted(expectedDifference));
    assert.deepEqual(PostingList.unionAll([left, right, new PostingList()]).toArray(), sorted(expectedUnion));
  }

  assert.throws(() => PostingList.intersect(new PostingList(), []), TypeError);
  assert.throws(() => PostingList.union([], new PostingList()), TypeError);
  assert.throws(() => PostingList.difference(new PostingList(), null), TypeError);
  assert.throws(() => PostingList.unionAll(null), TypeError);
});

test('PostingList serialization roundtrips empty, boundary, and large-delta lists', () => {
  const vectors = [
    [],
    [0],
    [0xffffffff],
    [0, 1, 127, 128, 300, 65535, 65536, 0x7fffffff, 0xffffffff],
    Array.from({ length: ARRAY_CONTAINER_LIMIT }, (_, index) => index * 2),
    Array.from({ length: ARRAY_CONTAINER_LIMIT + 2 }, (_, index) => index * 3),
  ];
  for (const ids of vectors) {
    const original = new PostingList(ids);
    const bytes = original.serialize();
    const decoded = PostingList.deserialize(bytes);
    assert.deepEqual(decoded.toArray(), ids);
    assert.deepEqual(decoded.serialize(), bytes);
  }
  assert.throws(() => PostingList.deserialize('bytes'), TypeError);
});

test('PostingList deserialization rejects corruption, truncation, trailing bytes, and malformed payloads', () => {
  const encoded = new PostingList(Array.from({ length: 5000 }, (_, index) => index * 2)).serialize();
  for (const offset of [0, 4, 5, 6, 8, 12, 16, 20, encoded.length - 5, encoded.length - 1]) {
    const corrupted = encoded.slice();
    corrupted[offset] ^= 0x01;
    assert.throws(() => PostingList.deserialize(corrupted), /magic|version|flags|length|checksum|varint/i, `offset ${offset}`);
  }
  for (const length of [0, 1, 15, 16, encoded.length - 1]) {
    assert.throws(() => PostingList.deserialize(encoded.slice(0, length)), /truncated|length|magic|version|flags|checksum/i);
  }
  const trailing = new Uint8Array(encoded.length + 1);
  trailing.set(encoded);
  assert.throws(() => PostingList.deserialize(trailing), /length/i);

  const duplicate = new PostingList([1, 2]).serialize();
  duplicate[17] = 0;
  const view = new DataView(duplicate.buffer);
  view.setUint32(duplicate.length - 4, 0, false);
  assert.throws(() => PostingList.deserialize(duplicate), /checksum|increasing|varint/i);
});

test('label normalization sorts names, escapes special characters, and fingerprints canonical UTF-8 keys', () => {
  const labels = {
    host: 'a"b\\c\nd\re\tf',
    __name__: 'cpu_usage',
    env: 'prod',
    unicode: '雪😀',
  };
  const expected = '__name__="cpu_usage",env="prod",host="a\\"b\\\\c\\nd\\re\\tf",unicode="雪😀"';
  assert.equal(canonicalSeriesKey(labels), expected);
  assert.equal(canonicalizeLabelSet(new Map(Object.entries(labels).reverse())), expected);
  assert.equal(encodeSeriesKey(labels), expected);
  assert.deepEqual(normalizeLabels(labels), normalizeLabelSet(new Map(Object.entries(labels).reverse())));
  assert.deepEqual(Object.keys(normalizeLabelSet(labels)), ['__name__', 'env', 'host', 'unicode']);
  assert.equal(fingerprintLabels(labels), fingerprintLabels(new Map(Object.entries(labels).reverse())));
  assert.equal(seriesFingerprint(labels), fingerprintLabels(labels));
  assert.match(fingerprintLabels(labels), /^[0-9a-f]{8}$/);
  assert.equal(fnv1a(''), '811c9dc5');
  assert.equal(fnv1a('a'), 'e40c292c');
  assert.equal(canonicalSeriesKey({}), '');
  assert.equal(canonicalSeriesKey({ __proto__: 'ignored-by-object-literal', a: 'x' }), 'a="x"');
  assert.equal(canonicalSeriesKey([['__proto__', 'safe'], ['a', 'x']]), '__proto__="safe",a="x"');

  assert.throws(() => normalizeLabelSet(null), TypeError);
  assert.throws(() => normalizeLabelSet({ a: 1 }), TypeError);
  assert.throws(() => normalizeLabelSet([['a', 'x'], ['a', 'y']]), /duplicate/i);
  assert.throws(() => normalizeLabelSet([['a']]), TypeError);
  assert.throws(() => fnv1a(null), TypeError);
});

test('getOrCreateSeries is idempotent and isolates stored labels from caller mutation', () => {
  const index = new InvertedIndex();
  const input = { host: 'a', env: 'prod', __name__: 'cpu_usage' };
  const id = index.getOrCreateSeries(input);
  assert.equal(id, 0);
  assert.equal(index.getOrCreateSeries({ __name__: 'cpu_usage', env: 'prod', host: 'a' }), id);
  assert.equal(index.getOrCreateSeries(new Map([['env', 'prod'], ['host', 'a'], ['__name__', 'cpu_usage']])), id);
  assert.equal(index.stats().seriesCount, 1);
  input.host = 'mutated';
  assert.equal(index.getSeriesLabels(id).host, 'a');

  const snapshot = index.getSeriesLabels(id);
  snapshot.host = 'also-mutated';
  assert.equal(index.getSeriesLabels(id).host, 'a');
  assert.equal(index.getSeriesLabels(999), undefined);
  assert.equal(index.getOrCreateSeries({ __name__: 'cpu_usage', env: 'prod', host: 'b' }), 1);
  assert.throws(() => index.getSeriesLabels(-1), RangeError);
});

test('10,500-series matcher planner agrees with a brute-force Prometheus semantics oracle', () => {
  const index = new InvertedIndex();
  const allLabels = [];
  const total = 10_500;
  for (let id = 0; id < total; id += 1) {
    const labels = {
      __name__: ['cpu_usage', 'memory_usage', 'disk_io'][id % 3],
      env: ['prod', 'dev', 'qa', ''][id % 4],
      instance: `10.0.${Math.floor(id / 250) % 256}.${id % 250}`,
      code: String(200 + (id % 5) * 100),
    };
    if (id % 7 !== 0) labels.host = `host-${id % 97}`;
    if (id % 5 === 0) labels.zone = id % 10 === 0 ? '' : `zone-${id % 3}`;
    if (id % 11 === 0) labels.path = id % 22 === 0 ? '/health' : '/api/v1';
    assert.equal(index.getOrCreateSeries(labels), id);
    allLabels.push(labels);
  }
  assert.equal(index.allSeries.size, total);
  assert.equal(index.allSeries.containerType, 'bitmap');

  /** @type {Array<Array<{ label: string, operator: string, value: string }>>} */
  const queries = [
    [],
    [{ label: 'env', operator: '=', value: 'prod' }],
    [{ label: 'env', operator: '!=', value: 'prod' }],
    [{ label: 'host', operator: '=', value: 'host-1' }],
    [{ label: 'host', operator: '!=', value: 'host-1' }],
    [{ label: 'host', operator: '=~', value: 'host-(1|2|3)' }],
    [{ label: 'host', operator: '=~', value: 'host-1' }],
    [{ label: 'host', operator: '!~', value: 'host-.*' }],
    [{ label: 'host', operator: '!~', value: '.*' }],
    [{ label: 'missing', operator: '=', value: '' }],
    [{ label: 'missing', operator: '!=', value: 'x' }],
    [{ label: 'missing', operator: '!=', value: '' }],
    [{ label: 'missing', operator: '=~', value: '.+' }],
    [{ label: 'missing', operator: '=~', value: '.*' }],
    [{ label: 'missing', operator: '!~', value: '.+' }],
    [{ label: 'missing', operator: '!~', value: '.*' }],
    [{ label: 'zone', operator: '=', value: '' }],
    [{ label: 'zone', operator: '!=', value: '' }],
    [{ label: 'env', operator: '=', value: '' }],
    [{ label: 'code', operator: '=~', value: '[245]00' }],
    [{ label: 'path', operator: '!~', value: '/health' }],
    [
      { label: '__name__', operator: '=', value: 'cpu_usage' },
      { label: 'env', operator: '!=', value: 'dev' },
      { label: 'host', operator: '=~', value: 'host-(1[0-9]|[1-9])' },
      { label: 'zone', operator: '!~', value: 'zone-2' },
    ],
    [
      { label: 'instance', operator: '=~', value: '10[.]0[.]1[.].*' },
      { label: 'code', operator: '!=', value: '500' },
      { label: 'path', operator: '=~', value: '/api(/v1)?' },
      { label: 'env', operator: '!~', value: 'prod|qa' },
    ],
  ];

  for (const matchers of queries) {
    const expected = [];
    for (let id = 0; id < total; id += 1) {
      if (matchers.every((matcher) => bruteMatcher(allLabels[id], matcher))) expected.push(id);
    }
    assert.deepEqual(index.findSeries(matchers), expected, JSON.stringify(matchers));
  }
  assert.ok(index.stats().regexCacheSize > 0);
});

test('regex matchers are cached, bounded, validated, and length guarded', () => {
  const index = new InvertedIndex({ maxRegexLength: 20, regexCacheSize: 2 });
  index.getOrCreateSeries({ value: 'aaaa' });
  const query = [{ label: 'value', operator: '=~', value: 'a+' }];
  assert.deepEqual(index.findSeries(query), [0]);
  assert.deepEqual(index.findSeries(query), [0]);
  assert.equal(index.regexCache.size, 1);
  assert.equal(index.stats().regexCacheSize, 1);
  assert.throws(() => index.findSeries([{ label: 'value', operator: '=~', value: 'a'.repeat(21) }]), /exceeds/i);
  assert.throws(() => index.findSeries([{ label: 'value', operator: '=~', value: '(' }]), SyntaxError);
  assert.throws(() => index.findSeries([{ label: 'value', operator: '==', value: 'x' }]), /operator/i);
  assert.throws(() => index.findSeries([null]), TypeError);
  assert.throws(() => index.findSeries(null), TypeError);

  index.findSeries([{ label: 'value', operator: '=~', value: 'b+' }]);
  index.findSeries([{ label: 'value', operator: '=~', value: 'c+' }]);
  assert.equal(index.regexCache.size, 2);
  assert.deepEqual([...index.regexCache.keys()], ['b+', 'c+']);
  const uncached = new InvertedIndex({ regexCacheSize: 0 });
  uncached.getOrCreateSeries({ value: 'x' });
  uncached.findSeries([{ label: 'value', operator: '=~', value: 'x' }]);
  assert.equal(uncached.regexCache.size, 0);
  assert.throws(() => new InvertedIndex({ maxRegexLength: -1 }), RangeError);
  assert.throws(() => new InvertedIndex({ regexCacheSize: -1 }), RangeError);
});

test('series deletion, compaction, metadata, and stats remain consistent', () => {
  const index = new InvertedIndex();
  const first = index.getOrCreateSeries({ __name__: 'cpu', env: 'prod', host: 'a', empty: '' });
  const second = index.getOrCreateSeries({ __name__: 'cpu', env: 'dev', host: 'b' });
  const third = index.getOrCreateSeries({ __name__: 'mem', env: 'prod', host: 'a' });
  index.getOrCreateSeries({ __name__: 'disk', env: 'qa', host: 'c' });

  assert.deepEqual(index.labelNames(), ['__name__', 'empty', 'env', 'host']);
  assert.deepEqual(index.labelValues('env'), ['dev', 'prod', 'qa']);
  assert.deepEqual(index.labelValues('env', [{ label: 'host', operator: '=', value: 'a' }]), ['prod']);
  assert.deepEqual(index.labelValues('empty'), ['']);
  assert.deepEqual(index.labelValues('missing'), []);
  assert.deepEqual(index.findSeries([{ name: 'env', op: '=', value: 'prod' }]), [first, third]);

  assert.equal(index.deleteSeries([second, second, 999]), 1);
  assert.equal(index.getSeriesLabels(second), undefined);
  assert.equal(index.allSeries.has(second), false);
  assert.deepEqual(index.findSeries([{ label: '__name__', operator: '=', value: 'cpu' }]), [first]);
  assert.deepEqual(index.labelNames(), ['__name__', 'empty', 'env', 'host']);
  assert.deepEqual(index.labelValues('env'), ['prod', 'qa']);
  assert.equal(index.compactPostings(), index);

  const stats = index.stats();
  assert.equal(stats.seriesCount, 3);
  assert.equal(stats.labelNameCount, 4);
  assert.equal(stats.labelValueCount, 8);
  assert.equal(stats.postingListCount, 8);
  assert.equal(stats.postingEntryCount, 10);
  assert.equal(stats.deletedSeriesCount, 1);

  const recreated = index.getOrCreateSeries({ __name__: 'cpu', env: 'dev', host: 'b' });
  assert.equal(recreated, 4);
  assert.equal(index.getOrCreateSeries({ host: 'b', env: 'dev', __name__: 'cpu' }), recreated);
  assert.equal(index.deleteSeries(recreated), 1);
  assert.equal(index.deleteSeries([]), 0);
  assert.throws(() => index.deleteSeries('1'), TypeError);
  assert.throws(() => index.labelValues(null), TypeError);
});
