import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  InvertedIndex,
  PostingList,
  canonicalSeriesKey,
  normalizeLabelSet,
} from '../src/tsdb/index.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';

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

/** @param {PostingList[]} lists */
function referenceUnion(lists) {
  const combined = [];
  for (const list of lists) combined.push(...list.toArray());
  combined.sort((left, right) => left - right);
  const unique = [];
  for (const id of combined) {
    if (unique.length === 0 || unique.at(-1) !== id) unique.push(id);
  }
  return unique;
}

test('multi-posting union is a sorted, duplicate-free k-way merge across every container shape', () => {
  assert.deepEqual(PostingList.unionAll([]).toArray(), []);
  assert.deepEqual(PostingList.unionAll((function * () {})()).toArray(), []);
  const singleton = new PostingList([9, 3, 9, 0xffffffff]);
  const singletonResult = PostingList.unionAll([singleton]);
  assert.deepEqual(singletonResult.toArray(), [3, 9, 0xffffffff]);
  assert.notEqual(singletonResult, singleton);
  assert.deepEqual(PostingList.unionAll([singleton, new PostingList([4, 9])]).toArray(), [3, 4, 9, 0xffffffff]);

  const random = randomSource(0xc8a11);
  let sawBitmap = false;
  let sawSparseArray = false;
  for (let round = 0; round < 80; round += 1) {
    const lists = [];
    for (let listIndex = 0; listIndex < 3 + Math.floor(random() * 6); listIndex += 1) {
      const ids = [];
      const size = listIndex === 0 && round % 4 === 0 ? 5000 : Math.floor(random() * 1800);
      for (let index = 0; index < size; index += 1) {
        const sparse = (round + listIndex) % 5 === 0;
        const id = sparse
          ? Math.floor(random() * 0x100000000)
          : Math.floor(random() * 30_000);
        ids.push(id);
        if (random() < 0.08) ids.push(id);
      }
      if (listIndex === 0 && round % 7 === 0) ids.push(0, 0xffffffff, 0xffffffff);
      const list = new PostingList(ids);
      sawBitmap ||= list.containerType === 'bitmap';
      sawSparseArray ||= list.containerType === 'array' && list.toArray().includes(0xffffffff);
      lists.push(list);
    }
    const expected = referenceUnion(lists);
    const before = lists.map((list) => ({ type: list.containerType, ids: list.toArray() }));
    const actual = PostingList.unionAll(lists.values()).toArray();
    assert.deepEqual(actual, expected, `union round ${round}`);
    assert.deepEqual(lists.map((list) => ({ type: list.containerType, ids: list.toArray() })), before);
  }
  assert.equal(sawBitmap, true);
  assert.equal(sawSparseArray, true);

  const streamed = [
    new PostingList(Array.from({ length: 5000 }, (_, index) => index * 2)),
    new PostingList(Array.from({ length: 5000 }, (_, index) => index * 2 + 1)),
    new PostingList([0, 1, 5000, 0xffffffff]),
  ];
  const expected = referenceUnion(streamed);
  for (const list of streamed) {
    list.toArray = () => { throw new Error('k-way union allocated a public ID snapshot'); };
  }
  assert.deepEqual(PostingList.unionAll(streamed).toArray(), expected);
  assert.throws(() => PostingList.unionAll(null), TypeError);
  assert.throws(() => PostingList.unionAll([new PostingList(), null]), TypeError);
});

test('existing-series canonicalization avoids normalization while preserving every label form and isolation rule', () => {
  const index = new InvertedIndex();
  const labels = { zone: 'z1', job: 'api', instance: 'localhost:9090' };
  const id = index.getOrCreateSeries(labels);
  assert.equal(index.getOrCreateSeries(labels), id);
  assert.equal(index.getOrCreateSeries({ instance: 'localhost:9090', zone: 'z1', job: 'api' }), id);
  assert.deepEqual(index.getSeriesLabels(id), { instance: 'localhost:9090', job: 'api', zone: 'z1' });

  labels.job = 'worker';
  const changed = index.getOrCreateSeries(labels);
  assert.notEqual(changed, id);
  assert.equal(index.getSeriesLabels(id).job, 'api');
  const exposed = index.getSeriesLabels(changed);
  exposed.job = 'mutated';
  assert.equal(index.getSeriesLabels(changed).job, 'worker');

  const mapId = index.getOrCreateSeries(new Map([['__proto__', 'safe'], ['constructor', 'value']]));
  assert.equal(index.getOrCreateSeries([['constructor', 'value'], ['__proto__', 'safe']]), mapId);
  const mapLabels = index.getSeriesLabels(mapId);
  assert.equal(Object.hasOwn(mapLabels, '__proto__'), true);
  assert.equal(mapLabels.__proto__, 'safe');
  assert.equal(mapLabels.constructor, 'value');
  assert.throws(() => index.getOrCreateSeries([['job', 'a'], ['job', 'b']]), /duplicate label name/);
  assert.throws(() => index.getOrCreateSeries({ job: 42 }), TypeError);

  let keyEnumerations = 0;
  const proxied = new Proxy({ region: 'us-east', cluster: 'production', job: 'api' }, {
    ownKeys(target) {
      keyEnumerations += 1;
      return Reflect.ownKeys(target);
    },
  });
  const proxyId = index.getOrCreateSeries(proxied);
  keyEnumerations = 0;
  for (let lookup = 0; lookup < 25; lookup += 1) {
    assert.equal(index.getOrCreateSeries(proxied), proxyId);
  }
  assert.equal(keyEnumerations, 25);
  assert.equal(index.series.size, 4);
});

test('LSM point reads return independent values without altering snapshots, binary keys, or tombstones', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'aegis-perf-c8-read-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = await LSMStore.open(root, {
    backgroundFlush: false,
    backgroundCompaction: false,
    closeFlush: false,
  });
  t.after(() => store.close());

  const key = Buffer.from([0, 255, 1, 128]);
  const value = Buffer.from([9, 0, 255, ...Buffer.from('original')]);
  await store.put(key, value);
  key.fill(0);
  value.fill(0);
  const expectedKey = Buffer.from([0, 255, 1, 128]);
  const expectedValue = Buffer.from([9, 0, 255, ...Buffer.from('original')]);

  for (const flushed of [false, true]) {
    if (flushed) await store.flush();
    const first = await store.get(expectedKey);
    const second = await store.get(expectedKey);
    assert.deepEqual(first, expectedValue);
    assert.notEqual(first, second);
    first.fill(42);
    assert.deepEqual(second, expectedValue);
    assert.deepEqual(await store.get(expectedKey), expectedValue);

    const entry = await store.getEntry(expectedKey);
    assert.deepEqual(entry.key, expectedKey);
    assert.deepEqual(entry.value, expectedValue);
    assert.notEqual(entry.key, expectedKey);
    entry.key.fill(3);
    entry.value.fill(4);
    assert.deepEqual(await store.get(expectedKey), expectedValue);
  }

  const snapshot = store.createSnapshot();
  await store.put(expectedKey, 'new-value');
  assert.deepEqual(await store.get(expectedKey, { snapshot }), expectedValue);
  assert.equal((await store.get(expectedKey)).toString(), 'new-value');
  assert.equal(await store.has(expectedKey, { snapshot }), true);
  await store.delete(expectedKey);
  assert.equal(await store.get(expectedKey), null);
  assert.equal(await store.has(expectedKey), false);
  assert.equal((await store.getEntry(expectedKey)).type, 'delete');
  assert.deepEqual(await store.get(expectedKey, { snapshot }), expectedValue);
  assert.equal(await store.has(expectedKey, { snapshot }), true);
  store.releaseSnapshot(snapshot);

  await store.put('empty', Buffer.alloc(0));
  const empty = await store.get('empty');
  assert.deepEqual(empty, Buffer.alloc(0));
  assert.equal(await store.has('empty'), true);
});

/** @param {number[]} values */
function median(values) {
  return values.sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

test('Cycle 8 microbenchmark reports union, series lookup, and point-read timings', async (t) => {
  const lists = Array.from({ length: 80 }, (_, listIndex) => new PostingList(
    Array.from({ length: 1500 }, (_, index) => index * 83 + listIndex * 17),
  ));
  const legacyUnionTimings = [];
  const mergedUnionTimings = [];
  let unionSize = 0;
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let iteration = 0; iteration < 5; iteration += 1) unionSize = referenceUnion(lists).length;
    legacyUnionTimings.push(performance.now() - started);
    started = performance.now();
    for (let iteration = 0; iteration < 5; iteration += 1) unionSize = PostingList.unionAll(lists).size;
    mergedUnionTimings.push(performance.now() - started);
  }
  assert.equal(unionSize, PostingList.unionAll(lists).size);

  const index = new InvertedIndex();
  const labels = { job: 'api', instance: 'localhost:9090', region: 'us-east', cluster: 'production' };
  const seriesId = index.getOrCreateSeries(labels);
  const legacyLookup = () => {
    const normalized = normalizeLabelSet(labels);
    return index.seriesByKey.get(canonicalSeriesKey(normalized));
  };
  const legacyLabelTimings = [];
  const directLabelTimings = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let iteration = 0; iteration < 50_000; iteration += 1) assert.equal(legacyLookup(), seriesId);
    legacyLabelTimings.push(performance.now() - started);
    started = performance.now();
    for (let iteration = 0; iteration < 50_000; iteration += 1) assert.equal(index.getOrCreateSeries(labels), seriesId);
    directLabelTimings.push(performance.now() - started);
  }

  const root = await fs.mkdtemp(join(tmpdir(), 'aegis-perf-c8-profile-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = await LSMStore.open(root, {
    backgroundFlush: false,
    backgroundCompaction: false,
    closeFlush: false,
  });
  t.after(() => store.close());
  await store.put('hot', Buffer.alloc(65_536, 7));
  const directReadTimings = [];
  const legacyCopyTimings = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let iteration = 0; iteration < 1000; iteration += 1) await store.get('hot');
    directReadTimings.push(performance.now() - started);
    started = performance.now();
    for (let iteration = 0; iteration < 1000; iteration += 1) {
      Buffer.from(Buffer.from((await store.getEntry('hot')).value));
    }
    legacyCopyTimings.push(performance.now() - started);
  }

  t.diagnostic(`5 unions of 80 × 1500-ID lists, flattened sort / k-way merge: ${median(legacyUnionTimings).toFixed(3)} / ${median(mergedUnionTimings).toFixed(3)} ms`);
  t.diagnostic(`50,000 existing-series lookups, normalize / canonical only: ${median(legacyLabelTimings).toFixed(3)} / ${median(directLabelTimings).toFixed(3)} ms`);
  t.diagnostic(`1,000 64-KiB LSM gets, three value copies / one value copy: ${median(legacyCopyTimings).toFixed(3)} / ${median(directReadTimings).toFixed(3)} ms`);
});
