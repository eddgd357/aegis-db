import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { BPlusTree } from '../src/btree/btree.mjs';
import { PAGE_TYPE_LEAF } from '../src/btree/page-file.mjs';
import { crc32c } from '../src/storage/crc32.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { ARRAY_CONTAINER_LIMIT, PostingList } from '../src/tsdb/index.mjs';

const quietOptions = {
  backgroundFlush: false,
  backgroundCompaction: false,
  closeFlush: false,
  syncOnWrite: false,
};

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-evo-perf-c1-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {Iterable<number>} ids */
function sortedUnique(ids) {
  return [...new Set(ids)].sort((left, right) => left - right);
}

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

test('LSM forward scans yield before exhausting sources and release references on early return', async (t) => {
  const directory = await temporaryDirectory(t);
  const store = await LSMStore.open(directory, quietOptions);
  t.after(() => store.close());
  const count = 256;
  await store.writeBatch(Array.from({ length: count }, (_, index) => ({
    type: 'put',
    key: `key:${String(index).padStart(4, '0')}`,
    value: `value:${index}`,
  })));

  const table = store.memTables.active;
  const originalEntries = table._internalEntries.bind(table);
  let pulls = 0;
  let finalized = false;
  table._internalEntries = function* (...args) {
    try {
      for (const entry of originalEntries(...args)) {
        pulls += 1;
        yield entry;
      }
    } finally {
      finalized = true;
    }
  };

  const scan = store.scan();
  const first = await scan.next();
  assert.equal(first.done, false);
  assert.deepEqual(first.value, [Buffer.from('key:0000'), Buffer.from('value:0')]);
  assert.ok(pulls <= 2, `first result pulled ${pulls} source entries`);
  assert.equal(table.refCount, 2);
  await scan.return();
  assert.equal(finalized, true);
  assert.equal(table.refCount, 1);

  pulls = 0;
  const all = await Array.fromAsync(store.scan());
  assert.equal(all.length, count);
  assert.equal(pulls, count);
  const limited = await Array.fromAsync(store.scan(undefined, undefined, { limit: 3 }));
  assert.deepEqual(limited.map(([key]) => key.toString()), ['key:0000', 'key:0001', 'key:0002']);
  const reverse = await Array.fromAsync(store.scan(undefined, undefined, { reverse: true, limit: 3 }));
  assert.deepEqual(reverse.map(([key]) => key.toString()), ['key:0255', 'key:0254', 'key:0253']);
});

test('B+Tree forward scans read one leaf per result while reverse scans preserve limits', async (t) => {
  const directory = await temporaryDirectory(t);
  const tree = await BPlusTree.open(join(directory, 'stream.db'), { bufferCapacity: 16 });
  t.after(() => tree.close());
  const count = 600;
  for (let index = 0; index < count; index += 1) {
    await tree.put(`key:${String(index).padStart(4, '0')}`, `value:${index}`);
  }
  assert.ok(tree.height > 1);

  const originalReadNode = tree._readNode.bind(tree);
  let leafReads = 0;
  tree._readNode = async (...args) => {
    const node = await originalReadNode(...args);
    if (node.type === PAGE_TYPE_LEAF) leafReads += 1;
    return node;
  };
  const scan = tree.scan();
  const first = await scan.next();
  assert.equal(first.done, false);
  assert.deepEqual(first.value, [Buffer.from('key:0000'), Buffer.from('value:0')]);
  assert.equal(leafReads, 1);
  await scan.return();

  const all = await Array.fromAsync(tree.scan());
  assert.equal(all.length, count);
  const reverse = await Array.fromAsync(tree.scan(undefined, undefined, { reverse: true, limit: 4 }));
  assert.deepEqual(reverse.map(([key]) => key.toString()), [
    'key:0599', 'key:0598', 'key:0597', 'key:0596',
  ]);
  const bounded = await Array.fromAsync(tree.scan('key:0100', 'key:0103', {
    inclusiveStart: false,
    inclusiveEnd: true,
    limit: 2,
  }));
  assert.deepEqual(bounded.map(([key]) => key.toString()), ['key:0101', 'key:0102']);
});

test('posting set operations match Set for every container pairing without expanding inputs', () => {
  const random = randomSource(0xe11c1);
  const operations = [
    ['intersect', (left, right) => left.filter((id) => right.has(id))],
    ['union', (left, right) => [...left, ...right]],
    ['difference', (left, right) => left.filter((id) => !right.has(id))],
  ];

  for (let round = 0; round < 80; round += 1) {
    const leftIds = new Set();
    const rightIds = new Set();
    const leftCount = round % 4 === 0 ? ARRAY_CONTAINER_LIMIT + 50 : Math.floor(random() * 7000);
    const rightCount = round % 4 === 2 ? ARRAY_CONTAINER_LIMIT + 50 : Math.floor(random() * 7000);
    for (let index = 0; index < leftCount; index += 1) leftIds.add(Math.floor(random() * 20_000));
    for (let index = 0; index < rightCount; index += 1) rightIds.add(Math.floor(random() * 20_000));
    if (round % 9 === 0) {
      leftIds.add(0);
      rightIds.add(31);
      rightIds.add(32);
    }
    const left = new PostingList(leftIds);
    const right = new PostingList(rightIds);
    const leftBefore = left.toArray();
    const rightBefore = right.toArray();
    left.toArray = () => { throw new Error('left input was expanded'); };
    right.toArray = () => { throw new Error('right input was expanded'); };

    for (const [operation, reference] of operations) {
      const expected = sortedUnique(reference(leftBefore, new Set(rightBefore)));
      const result = PostingList[operation](left, right);
      assert.deepEqual(result.toArray(), expected, `${operation}, round ${round}`);
      assert.equal(result.size, expected.length);
      assert.equal(result.containerType, expected.length > ARRAY_CONTAINER_LIMIT ? 'bitmap' : 'array');
      assert.deepEqual(PostingList.deserialize(result.serialize()).toArray(), expected);
    }
    assert.deepEqual(left._bitmap === null ? left._ids : left._bitmapToArray(), leftBefore);
    assert.deepEqual(right._bitmap === null ? right._ids : right._bitmapToArray(), rightBefore);
  }
});

test('mixed posting unions grow beyond bitmap capacity and sparse results release trailing words', () => {
  const bitmap = new PostingList(Array.from({ length: ARRAY_CONTAINER_LIMIT + 1 }, (_, index) => index * 2));
  const distantArray = new PostingList([1, 1_000_000, 2_000_000]);
  const united = PostingList.union(bitmap, distantArray);
  assert.deepEqual(united.toArray(), sortedUnique([...bitmap.toArray(), ...distantArray.toArray()]));
  assert.equal(united.has(2_000_000), true);
  assert.equal(united._bitmap.length, (2_000_000 >>> 5) + 1);

  const removed = PostingList.difference(united, bitmap);
  assert.deepEqual(removed.toArray(), distantArray.toArray());
  const onlyLowBits = PostingList.difference(bitmap, distantArray);
  assert.deepEqual(onlyLowBits.toArray(), bitmap.toArray());
  const intersection = PostingList.intersect(distantArray, bitmap);
  assert.deepEqual(intersection.toArray(), []);
  assert.equal(intersection._bitmap, null);

  const emptied = PostingList.difference(bitmap, bitmap);
  assert.equal(emptied.size, 0);
  assert.equal(emptied._bitmap, null);
  assert.deepEqual(emptied.toArray(), []);
});

/** @param {number[]} ids @param {'array' | 'bitmap'} containerType */
function referenceSerialization(ids, containerType) {
  const payload = [];
  let previous = 0;
  for (let index = 0; index < ids.length; index += 1) {
    let delta = index === 0 ? ids[index] : ids[index] - previous;
    do {
      const byte = delta % 128;
      delta = Math.floor(delta / 128);
      payload.push(byte | (delta === 0 ? 0 : 0x80));
    } while (delta !== 0);
    previous = ids[index];
  }
  const bytes = new Uint8Array(20 + payload.length);
  bytes.set([0x41, 0x47, 0x50, 0x4c, 1, containerType === 'bitmap' ? 1 : 0, 0, 0]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, ids.length, false);
  view.setUint32(12, payload.length, false);
  bytes.set(payload, 16);
  view.setUint32(bytes.length - 4, crc32c(bytes.subarray(0, -4)), false);
  return bytes;
}

test('posting serialization is byte-identical to an independent reference without temporary ID arrays', () => {
  const vectors = [
    [],
    [0],
    [0xffffffff],
    [0, 1, 31, 32, 127, 128, 129, 16_383, 16_384, 0x7fffffff, 0xffffffff],
    Array.from({ length: ARRAY_CONTAINER_LIMIT }, (_, index) => index * 3),
    Array.from({ length: ARRAY_CONTAINER_LIMIT + 1 }, (_, index) => index * 3),
    Array.from({ length: ARRAY_CONTAINER_LIMIT + 20 }, (_, index) => index * 7),
  ];
  for (const ids of vectors) {
    const list = new PostingList(ids);
    const expected = referenceSerialization(ids, list.containerType);
    list.toArray = () => { throw new Error('serializer allocated a public ID snapshot'); };
    const encoded = list.serialize();
    assert.deepEqual(encoded, expected);
    assert.deepEqual(list.toBuffer(), expected);
    assert.deepEqual(PostingList.deserialize(encoded).toArray(), ids);
    assert.equal(new DataView(encoded.buffer).getUint32(8, false), ids.length);
  }
});

test('posting-list microbenchmark reports set-operation and serialization timings', (t) => {
  const left = new PostingList(Array.from({ length: 6000 }, (_, index) => index * 3));
  const right = new PostingList(Array.from({ length: 5500 }, (_, index) => index * 4 + 1));
  const rounds = 50;
  let checksum = 0;
  const setStarted = performance.now();
  for (let round = 0; round < rounds; round += 1) {
    checksum ^= PostingList.union(left, right).size;
    checksum ^= PostingList.intersect(left, right).size;
    checksum ^= PostingList.difference(left, right).size;
  }
  const setMilliseconds = performance.now() - setStarted;
  const serializeStarted = performance.now();
  for (let round = 0; round < rounds; round += 1) {
    const encoded = left.serialize();
    checksum ^= encoded[16] ^ encoded.length;
  }
  const serializeMilliseconds = performance.now() - serializeStarted;
  assert.equal(PostingList.union(left, right).size, new Set([...left.toArray(), ...right.toArray()]).size);
  assert.equal(PostingList.deserialize(left.serialize()).size, left.size);
  assert.equal(typeof checksum, 'number');
  t.diagnostic(`posting set operations: ${(setMilliseconds / rounds).toFixed(3)} ms/round; serialization: ${(serializeMilliseconds / rounds).toFixed(3)} ms/list`);
});
