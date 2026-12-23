import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  cosineDistance,
  decodeSQ8,
  dotProduct,
  dotProductDistance,
  encodeSQ8,
  euclideanDistance,
  normalize,
  squaredL2Distance,
  toFloat32Array,
} from '../src/vector/distance.mjs';
import {
  DuplicateVectorError,
  HNSW,
  HNSWChecksumError,
  HNSWIndex,
  HNSWSnapshotError,
} from '../src/vector/hnsw.mjs';

/** @param {number} seed */
function randomGenerator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value >>> 7, value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** @param {number} count @param {number} dimension @param {() => number} random */
function randomVectors(count, dimension, random) {
  return Array.from({ length: count }, () => (
    Float32Array.from({ length: dimension }, () => random() * 2 - 1)
  ));
}

/** @param {import('../src/vector/distance.mjs').VectorInput} vector @returns {number[]} */
function components(vector) {
  return Array.from(toFloat32Array(vector));
}

/** @param {HNSWIndex} index @param {Float32Array[]} queries @param {(left: Float32Array, right: Float32Array) => number} distance */
function recallAt10(index, queries, distance) {
  const active = index.nodes.filter((node) => !node.deleted);
  const recalls = queries.map((query) => {
    const expected = active.map((node) => ({ id: node.id, distance: distance(query, node.vector) }))
      .sort((left, right) => left.distance - right.distance || Number(left.id) - Number(right.id))
      .slice(0, 10)
      .map((result) => result.id);
    const actual = index.search(query, 10).map((result) => result.id);
    const expectedIds = new Set(expected);
    return actual.filter((id) => expectedIds.has(id)).length / expected.length;
  });
  return recalls.reduce((sum, recall) => sum + recall, 0) / recalls.length;
}

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-hnsw-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('float32 distances, dot products, normalization, and zero vectors are correct', () => {
  const a = Float32Array.of(1, 2, 3);
  const b = Float32Array.of(4, -5, 6);
  assert.equal(dotProduct(a, b), 4 - 10 + 18);
  assert.equal(dotProductDistance(a, b), -12);
  assert.equal(squaredL2Distance(a, b), 9 + 49 + 9);
  assert.equal(euclideanDistance(a, b), Math.sqrt(67));
  assert.equal(cosineDistance(a, a), 0);
  assert.ok(Math.abs(cosineDistance(a, b) - (1 - 12 / Math.sqrt(14 * 77))) < 1e-12);
  assert.equal(cosineDistance([1, 0], [-1, 0]), 2);
  assert.equal(cosineDistance([0, 0], [0, 0]), 0);
  assert.equal(cosineDistance([0, 0], [1, 0]), 1);

  const normalized = normalize([3, 4]);
  assert.ok(normalized instanceof Float32Array);
  assert.ok(Math.abs(components(normalized)[0] - 0.6) < 1e-7);
  assert.ok(Math.abs(components(normalized)[1] - 0.8) < 1e-7);
  assert.ok(Math.abs(euclideanDistance(normalized, [0, 0]) - 1) < 1e-7);
  assert.deepEqual(components(normalize([0, 0, 0])), [0, 0, 0]);
  assert.deepEqual(components(toFloat32Array([0.1, 0.2])), components(Float32Array.of(0.1, 0.2)));
  assert.equal(squaredL2Distance([], []), 0);
});

test('distance functions reject dimension mismatches and non-finite or invalid components', () => {
  assert.throws(() => euclideanDistance([1], [1, 2]), RangeError);
  assert.throws(() => cosineDistance([1, NaN], [1, 2]), TypeError);
  assert.throws(() => dotProduct([1, Infinity], [1, 2]), TypeError);
  assert.throws(() => squaredL2Distance(null, []), TypeError);
  assert.throws(() => normalize('123'), TypeError);
  assert.throws(() => toFloat32Array({ length: -1 }), RangeError);
  assert.throws(() => toFloat32Array([Number.MAX_VALUE]), TypeError);
  assert.throws(() => toFloat32Array([1, undefined]), TypeError);
});

test('SQ8 uses one byte per component and stays within its quantization error bound', () => {
  const random = randomGenerator(0x5a8);
  for (const dimension of [1, 2, 31, 128]) {
    const vector = randomVectors(1, dimension, random)[0];
    const encoded = encodeSQ8(vector);
    assert.ok(encoded.data instanceof Int8Array);
    assert.equal(encoded.data, encoded.quantized);
    assert.equal(encoded.data.length, dimension);
    assert.equal(encoded.data.byteLength * 4, vector.byteLength);
    const decoded = decodeSQ8(encoded);
    assert.ok(decoded instanceof Float32Array);
    for (let index = 0; index < dimension; index += 1) {
      assert.ok(Math.abs(decoded[index] - vector[index]) <= encoded.scale / 2 + 1e-7);
      assert.ok(Math.abs(components(decodeSQ8(encoded.data, encoded.scale))[index] - decoded[index]) < 1e-7);
    }
  }
  const extreme = encodeSQ8([-12, -3, 0, 3, 12]);
  assert.deepEqual(Array.from(extreme.data), [-127, -32, 0, 32, 127]);
  assert.deepEqual(components(decodeSQ8(encodeSQ8([0, 0, 0]))), [0, 0, 0]);
  assert.equal(encodeSQ8([0, 0]).scale, 0);
  assert.throws(() => decodeSQ8(new Int8Array([1])), RangeError);
  assert.throws(() => decodeSQ8({ data: [1], scale: 1 }), TypeError);
  assert.throws(() => decodeSQ8(new Int8Array([1]), -1), RangeError);
});

test('seeded level generation and insertion produce a deterministic bounded graph', () => {
  const random = randomGenerator(77);
  const vectors = randomVectors(100, 8, random);
  const options = { dimensions: 8, metric: 'l2', M: 6, efConstruction: 50, efSearch: 30, seed: 1234 };
  const first = new HNSWIndex(options);
  const second = new HNSW(options);
  for (let id = 0; id < vectors.length; id += 1) {
    first.insert(id, vectors[id], { id });
    second.addVector({ id, vector: vectors[id], metadata: { id } });
  }
  assert.deepEqual(first.serialize(), second.serialize());
  assert.equal(first.size, 100);
  assert.equal(first.nodeCount, 100);
  assert.ok(first.maxLevel > 0);
  for (const node of first.nodes) {
    assert.equal(node.neighbors.length, node.level + 1);
    for (let level = 0; level <= node.level; level += 1) {
      assert.ok(node.neighbors[level].length <= (level === 0 ? 12 : 6));
      assert.equal(new Set(node.neighbors[level]).size, node.neighbors[level].length);
      assert.ok(!node.neighbors[level].includes(first.ids.get(node.id)));
    }
  }
  first.clear();
  assert.equal(first.size, 0);
  assert.equal(first.entryPoint, -1);
  for (let id = 0; id < vectors.length; id += 1) first.add(id, vectors[id], { id });
  assert.deepEqual(first.serialize(), second.serialize());
});

test('HNSW achieves recall@10 >= 0.90 against exact search on random vectors', { timeout: 120000 }, () => {
  const random = randomGenerator(0x12345678);
  const vectors = randomVectors(700, 32, random);
  const queries = randomVectors(40, 32, random);
  const index = new HNSWIndex({ dimension: 32, metric: 'l2', M: 16, efConstruction: 180, efSearch: 120, seed: 99 });
  for (let id = 0; id < vectors.length; id += 1) index.add(id, vectors[id]);
  const recall = recallAt10(index, queries, euclideanDistance);
  assert.ok(recall >= 0.90, `random-vector recall@10 was ${recall}`);
});

test('HNSW achieves recall@10 >= 0.90 against exact search on clustered cosine vectors', { timeout: 120000 }, () => {
  const random = randomGenerator(0xc1057e);
  const centers = randomVectors(8, 24, random).map((center) => normalize(center));
  const vectors = Array.from({ length: 700 }, () => {
    const center = centers[Math.floor(random() * centers.length)];
    return Float32Array.from(center, (value) => value + (random() * 0.3 - 0.15));
  });
  const queries = Array.from({ length: 40 }, () => {
    const center = centers[Math.floor(random() * centers.length)];
    return Float32Array.from(center, (value) => value + (random() * 0.3 - 0.15));
  });
  const index = new HNSWIndex({ dimension: 24, metric: 'cosine', M: 16, efConstruction: 180, efSearch: 120, seed: 123 });
  for (let id = 0; id < vectors.length; id += 1) index.add(id, vectors[id]);
  const recall = recallAt10(index, queries, cosineDistance);
  assert.ok(recall >= 0.90, `clustered-vector recall@10 was ${recall}`);
});

test('metadata filters, deletion tombstones, and reinsertion affect only visible results', () => {
  const index = new HNSWIndex({ dimension: 2, metric: 'squared-l2', M: 4, efConstruction: 30, efSearch: 100, seed: 5 });
  for (let id = 0; id < 100; id += 1) {
    index.add(id, [id, id % 7], { group: id % 3, even: id % 2 === 0 });
  }
  for (let id = 0; id < 100; id += 10) assert.equal(index.delete(id), true);
  assert.equal(index.delete(0), false);
  assert.equal(index.delete(1000), false);
  assert.equal(index.size, 90);
  assert.equal(index.deletedCount, 10);
  assert.equal(index.has(0), false);
  assert.equal(index.get(0), undefined);
  assert.ok(index.tombstones.has(0));

  const inspected = [];
  const results = index.search([49, 0], 20, {
    efSearch: 120,
    filter: (metadata, id) => {
      inspected.push(id);
      return metadata.group === 1 && metadata.even;
    },
  });
  assert.ok(results.length > 0);
  assert.ok(results.every((result) => result.id % 3 === 1 && result.id % 2 === 0 && result.id % 10 !== 0));
  assert.ok(inspected.every((id) => id % 10 !== 0));
  const optionForm = index.search([49, 0], { k: 5, filter: (metadata) => metadata.group === 2 });
  assert.equal(optionForm.length, 5);
  assert.ok(optionForm.every((result) => result.metadata.group === 2));
  assert.ok(!index.search([1, 1], 100).some((result) => result.id % 10 === 0));

  index.add(0, [0, 0], { group: 0, restored: true });
  assert.equal(index.size, 91);
  assert.equal(index.deletedCount, 9);
  assert.equal(index.has(0), true);
  assert.equal(index.search([0, 0], 1)[0].id, 0);
  assert.equal(index.get(0).metadata.restored, true);
  index.upsert(1, [1000, 1000], { group: 1, updated: true });
  assert.equal(index.size, 91);
  assert.equal(index.get(1).metadata.updated, true);
  assert.equal(index.search([1000, 1000], 1)[0].id, 1);
  for (let id = 0; id < 100; id += 1) index.remove(id);
  assert.equal(index.size, 0);
  assert.deepEqual(index.search([0, 0], 10), []);
  index.add('after-all-deleted', [2, 2]);
  assert.deepEqual(index.search([2, 2], 1).map((result) => result.id), ['after-all-deleted']);
});

test('search returns stable distance ordering and supports every distance metric', () => {
  for (const metric of ['cosine', 'euclidean', 'squaredL2', 'dot-product']) {
    const index = new HNSWIndex({ dimension: 2, metric, M: 4, efConstruction: 30, efSearch: 30 });
    index.add('b', [1, 0], { rank: 2 });
    index.add('a', [1, 0], { rank: 1 });
    index.add('far', [-1, -1]);
    const results = index.search([1, 0], 3);
    assert.equal(results.length, 3);
    for (let position = 1; position < results.length; position += 1) {
      assert.ok(results[position - 1].distance <= results[position].distance);
    }
    if (metric !== 'dot-product') assert.deepEqual(results.slice(0, 2).map((result) => result.id), ['a', 'b']);
    else assert.equal(results[0].distance, -1);
  }
  const empty = new HNSWIndex();
  assert.deepEqual(empty.search([], 0), []);
});

test('binary snapshots preserve graph, tombstones, metadata, search results, and generator state', () => {
  const random = randomGenerator(0xb1ba);
  const vectors = randomVectors(80, 6, random);
  const index = new HNSWIndex({ dimension: 6, metric: 'cosine', M: 5, efConstruction: 45, efSearch: 25, seed: 0xdeadbeef });
  for (let id = 0; id < vectors.length; id += 1) index.add(`v${id}`, vectors[id], { id, tags: [id % 2, 'saved'] });
  index.delete('v3');
  index.delete('v8');
  const bytes = index.serialize();
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual(Array.from(bytes.subarray(0, 4)), [0x41, 0x47, 0x48, 0x57]);
  const restored = HNSWIndex.deserialize(bytes);
  assert.equal(restored.size, index.size);
  assert.equal(restored.deletedCount, 2);
  assert.deepEqual(restored.stats(), index.stats());
  assert.deepEqual(restored.serialize(), bytes);
  assert.deepEqual(restored.search(vectors[10], 10), index.search(vectors[10], 10));
  assert.deepEqual(restored.get('v10'), index.get('v10'));

  const nextVector = randomVectors(1, 6, random)[0];
  index.add('next', nextVector, { after: true });
  restored.add('next', nextVector, { after: true });
  assert.deepEqual(restored.serialize(), index.serialize(), 'resumed seeded level generation must match');
});

test('snapshot save and load use a real atomic binary file', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'nested', 'vectors.agh');
  const index = new HNSWIndex({ dimensions: 3, metric: 'dot', M: 4, efConstruction: 20 });
  index.add(1, [1, 2, 3], { persisted: true });
  index.add(2, [2, 3, 4]);
  index.delete(2);
  const destination = await index.save(path);
  assert.equal(destination, path);
  const restored = await HNSWIndex.load(path);
  assert.deepEqual(restored.search([1, 2, 3], 2), index.search([1, 2, 3], 2));
  assert.deepEqual([...restored.tombstones], [2]);
  assert.deepEqual(await fs.readdir(join(directory, 'nested')), ['vectors.agh']);
  assert.deepEqual((await HNSWIndex.open(path)).serialize(), index.serialize());
});

test('snapshot decoding rejects corruption, truncation, trailing bytes, and unsupported headers', () => {
  const index = new HNSWIndex({ dimension: 2, M: 4, efConstruction: 20 });
  for (let id = 0; id < 10; id += 1) index.add(id, [id, id + 1]);
  const encoded = index.serialize();
  const payloadCorruption = encoded.slice();
  payloadCorruption[100] ^= 0x80;
  assert.throws(() => HNSWIndex.deserialize(payloadCorruption), HNSWChecksumError);
  for (const offset of [0, 4, 52, 64, 68]) {
    const corrupted = encoded.slice();
    corrupted[offset] ^= 1;
    assert.throws(() => HNSWIndex.deserialize(corrupted), HNSWSnapshotError, `header offset ${offset}`);
  }
  for (const length of [0, 10, 71, encoded.length - 1]) {
    assert.throws(() => HNSWIndex.deserialize(encoded.slice(0, length)), HNSWSnapshotError);
  }
  const trailing = new Uint8Array(encoded.length + 1);
  trailing.set(encoded);
  assert.throws(() => HNSWIndex.deserialize(trailing), /length/u);
  assert.throws(() => HNSWIndex.deserialize('not bytes'), TypeError);
});

test('constructor, mutation, search, and persistence boundaries are validated', async () => {
  assert.throws(() => new HNSWIndex({ dimension: 0 }), RangeError);
  assert.throws(() => new HNSWIndex({ M: 1 }), RangeError);
  assert.throws(() => new HNSWIndex({ M: 16, efConstruction: 15 }), RangeError);
  assert.throws(() => new HNSWIndex({ efSearch: 0 }), RangeError);
  assert.throws(() => new HNSWIndex({ seed: -1 }), RangeError);
  assert.throws(() => new HNSWIndex({ metric: 'hamming' }), RangeError);
  assert.throws(() => new HNSWIndex({ levelMultiplier: 0 }), RangeError);
  assert.throws(() => new HNSWIndex().add('empty', []), RangeError);

  const index = new HNSWIndex({ dimension: 2, M: 4, efConstruction: 20 });
  index.add('a', [1, 2], { valid: true });
  assert.throws(() => index.add('a', [1, 2]), DuplicateVectorError);
  assert.throws(() => index.add('b', [1, 2, 3]), RangeError);
  assert.throws(() => index.add('', [1, 2]), RangeError);
  assert.throws(() => index.add(1.5, [1, 2]), TypeError);
  assert.throws(() => index.add('bad', [1, NaN]), TypeError);
  assert.throws(() => index.add('cycle', [1, 2], (() => { const value = {}; value.self = value; return value; })()), TypeError);
  assert.throws(() => index.has(''), RangeError);
  assert.throws(() => index.delete(null), TypeError);
  assert.throws(() => index.search([1], 1), RangeError);
  assert.throws(() => index.search([1, 2], -1), RangeError);
  assert.throws(() => index.search([1, 2], 1.5), RangeError);
  assert.throws(() => index.search([1, 2], 1, { efSearch: 0 }), RangeError);
  assert.throws(() => index.search([1, 2], 1, { filter: true }), TypeError);
  assert.throws(() => index.search([1, 2], 1, () => { throw new Error('filter failed'); }), /filter failed/u);
  await assert.rejects(index.save(''), RangeError);
  await assert.rejects(HNSWIndex.load(''), RangeError);
});

test('vector storage and returned values are isolated from caller mutations', () => {
  const vector = [1, 2];
  const metadata = { nested: { value: 1 }, tags: ['original'] };
  const index = new HNSWIndex({ dimension: 2, M: 4, efConstruction: 20 });
  index.add('isolated', vector, metadata);
  vector[0] = 100;
  metadata.nested.value = 100;
  metadata.tags[0] = 'changed';

  const fetched = index.get('isolated');
  assert.deepEqual(components(fetched.vector), [1, 2]);
  assert.deepEqual(fetched.metadata, { nested: { value: 1 }, tags: ['original'] });
  fetched.vector[0] = -100;
  fetched.metadata.nested.value = -100;
  assert.deepEqual(components(index.get('isolated').vector), [1, 2]);
  assert.equal(index.get('isolated').metadata.nested.value, 1);

  const result = index.search([1, 2], 5)[0];
  assert.equal(result.id, 'isolated');
  result.metadata.tags[0] = 'result-change';
  assert.equal(index.get('isolated').metadata.tags[0], 'original');
  assert.equal(index.search([1, 2], 100).length, 1);
  assert.deepEqual(index.search([1, 2], 10, { filter: () => false }), []);
});
