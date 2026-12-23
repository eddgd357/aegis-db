import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { MaterializedView } from '../src/cdc/materialized-view.mjs';
import { bboxIntersects, normalizeBBox, RTree } from '../src/geo/rtree.mjs';
import {
  FrameDecoder,
  decodeFrame,
  encodeFrame,
  OP_BATCH,
  OP_PING,
} from '../src/rpc/protocol.mjs';
import {
  cosineDistance,
  dotProductDistance,
  euclideanDistance,
  squaredL2Distance,
} from '../src/vector/distance.mjs';
import { HNSWIndex } from '../src/vector/hnsw.mjs';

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

/** @param {any} left @param {any} right */
function referenceBBoxIntersects(left, right) {
  const a = normalizeBBox(left);
  const b = normalizeBBox(right);
  if (a.maxLat < b.minLat || b.maxLat < a.minLat) return false;
  const intervals = (box) => box.minLon <= box.maxLon
    ? [[box.minLon, box.maxLon]]
    : [[box.minLon, 180], [-180, box.maxLon]];
  const includesDateline = (box) => box.minLon === -180 || box.maxLon === 180 || box.minLon > box.maxLon;
  for (const aInterval of intervals(a)) {
    for (const bInterval of intervals(b)) {
      if (aInterval[0] <= bInterval[1] && bInterval[0] <= aInterval[1]) return true;
    }
  }
  return includesDateline(a) && includesDateline(b);
}

test('R-tree intersections match the interval model across dateline and polar boundaries', () => {
  const boxes = [
    [-10, -5, 10, 5],
    [170, -10, -170, 10],
    [175, 0, 180, 1],
    [-180, 0, -175, 1],
    [180, 0, 180, 0],
    [-180, 0, -180, 0],
    [-180, -90, 180, 90],
    [-20, 80, 20, 90],
    [150, 20, 160, 30],
    [-160, 20, -150, 30],
    [179, -90, -179, -80],
    [0, 0, 0, 0],
  ];
  const queries = [
    ...boxes,
    [179, -1, -179, 1],
    [178, -1, 179, 1],
    [-179, -1, -178, 1],
    [170, 2, -170, 3],
    [-180, 89, 180, 90],
  ];
  for (const left of boxes) {
    for (const right of queries) {
      assert.equal(bboxIntersects(left, right), referenceBBoxIntersects(left, right),
        `${JSON.stringify(left)} vs ${JSON.stringify(right)}`);
    }
  }

  const tree = new RTree({ maxEntries: 3 });
  for (let index = 0; index < boxes.length; index += 1) tree.insert(boxes[index], `value-${index}`);
  for (const query of queries) {
    const expected = tree.entries()
      .filter((entry) => referenceBBoxIntersects(entry.bbox, query))
      .map((entry) => entry.value);
    assert.deepEqual(tree.search(query), expected, `query ${JSON.stringify(query)}`);
  }
  assert.equal(tree.remove('value-1', boxes[1]), true);
  assert.equal(tree.search(boxes[1]).includes('value-1'), false);
  assert.equal(tree.remove('value-1', boxes[1]), false);
});

test('HNSW distances match public metrics and visited scratch state is reusable and reentrant', () => {
  const metrics = new Map([
    ['cosine', cosineDistance],
    ['euclidean', euclideanDistance],
    ['squared-l2', squaredL2Distance],
    ['dot-product', dotProductDistance],
  ]);
  const vectors = Array.from({ length: 36 }, (_, id) => (
    Float32Array.from({ length: 5 }, (_, component) => ((id * 17 + component * 13) % 31 - 15) / 7)
  ));
  vectors[0].fill(0);
  const query = Float32Array.of(0.25, -0.5, 0.75, 1, -1.25);
  for (const [metric, distance] of metrics) {
    const index = new HNSWIndex({ dimension: 5, metric, M: 5, efConstruction: 50, efSearch: 100 });
    for (let id = 0; id < vectors.length; id += 1) index.add(id, vectors[id], { id });
    const expected = vectors.map((vector, id) => ({ id, distance: distance(query, vector) }))
      .sort((left, right) => left.distance - right.distance || left.id - right.id);
    const actual = index.search(query, vectors.length, { efSearch: 100 });
    assert.deepEqual(actual.map(({ id, distance: value }) => ({ id, distance: value })), expected, metric);
  }

  const index = new HNSWIndex({ dimension: 2, metric: 'squared-l2', M: 5, efConstruction: 40, efSearch: 60 });
  for (let id = 0; id < 90; id += 1) index.add(id, [id, id % 11], { keep: id % 3 === 0 });
  const options = { efSearch: 80, filter: (metadata) => metadata.keep };
  const expected = index.search([45, 1], 20, options);
  let nested;
  let entered = false;
  const actual = index.search([45, 1], 20, {
    efSearch: 80,
    filter: (metadata) => {
      if (!entered) {
        entered = true;
        nested = index.search([45, 1], 7);
      }
      return metadata.keep;
    },
  });
  assert.deepEqual(actual, expected);
  assert.deepEqual(nested, index.search([45, 1], 7));
  assert.equal(index._visitedPool.length, 2, 'nested and outer searches release independent scratch buffers');
  const state = index._visitedPool.at(-1);
  const marks = state.marks;
  const generation = state.generation;
  for (let round = 0; round < 12; round += 1) assert.deepEqual(index.search([45, 1], 20, options), expected);
  assert.equal(index._visitedPool.length, 2);
  assert.equal(index._visitedPool.at(-1), state);
  assert.equal(state.marks, marks, 'steady-state searches do not allocate another node-sized visited array');
  assert.equal(state.generation, generation + 12);

  assert.throws(() => index.search([45, 1], 5, { filter: () => { throw new Error('filter failure'); } }),
    /filter failure/u);
  assert.equal(index._visitedPool.length, 2, 'exception paths release scratch state');
  assert.deepEqual(index.search([45, 1], 20, options), expected);
});

test('materialized views eliminate defensive copies without exposing callback-owned rows', () => {
  let retained;
  const view = new MaterializedView({
    filter(row) {
      retained = row;
      row.amount += 1;
      return row.active;
    },
    project: ['category', 'amount'],
    groupBy: 'category',
    aggregates: { count: 'count', total: ['sum', 'amount'] },
  });
  const input = { active: true, category: 'A', amount: 10, nested: { value: 1 } };
  view.put('a', input, 1);
  input.amount = 1000;
  input.nested.value = 1000;
  assert.deepEqual(view.getSource('a'), { active: true, category: 'A', amount: 11, nested: { value: 1 } });
  assert.deepEqual(view.rows(), [{ category: 'A', count: 1, total: 11 }]);
  retained.amount = 500;
  retained.nested.value = 500;
  assert.equal(view.getSource('a').amount, 11, 'a filter cannot mutate stored source after apply returns');
  assert.equal(view.getSource('a').nested.value, 1);
  assert.deepEqual(view.rows(), [{ category: 'A', count: 1, total: 11 }]);

  view.put('a', { active: false, category: 'B', amount: 20, nested: { value: 2 } }, 2);
  retained.amount = 900;
  assert.equal(view.getSource('a').amount, 21);
  assert.equal(view.getSource('a').nested.value, 2);
  assert.deepEqual(view.rows(), []);
  view.put('b', { active: true, category: 'B', amount: 7, nested: { value: 3 } }, 3);
  assert.deepEqual(view.rows(), [{ category: 'B', count: 1, total: 8 }]);

  const declarative = new MaterializedView({ filter: { active: true }, project: ['category', 'amount'] });
  const original = { active: true, category: 'A', amount: 4, nested: { values: [1, 2] } };
  declarative.put('row', original, 1);
  original.nested.values[0] = 99;
  assert.deepEqual(declarative.getSource('row').nested, { values: [1, 2] });
  assert.deepEqual(declarative.get('row'), { category: 'A', amount: 4 });
});

test('uncompressed RPC payloads reuse only private frame storage and remain input-isolated', () => {
  const payload = Buffer.from(Array.from({ length: 32 * 1024 }, (_, index) => index % 251));
  const encoded = encodeFrame(17, OP_BATCH, payload);
  const decoded = decodeFrame(encoded);
  assert.deepEqual(decoded.payload, payload);
  assert.equal(decoded.payload.buffer.byteLength, encoded.length,
    'the payload is a view into the decoder-owned complete frame');
  encoded.fill(0xa5, 20, encoded.length - 4);
  assert.deepEqual(decoded.payload, payload, 'decoding remains isolated from caller-owned encoded bytes');
  payload[0] = 255;
  assert.equal(decoded.payload[0], 0, 'encoding retains its existing payload snapshot behavior');

  const again = decodeFrame(encodeFrame(17, OP_BATCH, decoded.payload));
  assert.notEqual(again.payload.buffer, decoded.payload.buffer, 'separate frames never share mutable storage');
  const streaming = new FrameDecoder();
  const frames = [
    encodeFrame(1, OP_PING, 'first'),
    encodeFrame(2, OP_PING, Buffer.alloc(2048, 0x5a)),
  ];
  const input = Buffer.concat(frames);
  const output = [];
  for (let offset = 0; offset < input.length; offset += 7) output.push(...streaming.push(input.subarray(offset, offset + 7)));
  assert.deepEqual(output.map((frame) => frame.streamId), [1, 2]);
  assert.deepEqual(output[0].payload, Buffer.from('first'));
  assert.deepEqual(output[1].payload, Buffer.alloc(2048, 0x5a));
  assert.equal(streaming.bufferedBytes, 0);
});

test('Cycle 3 microbenchmark reports search, view, RPC, and R-tree timings', (t) => {
  const random = randomSource(0xc3a1157);
  const index = new HNSWIndex({ dimension: 8, metric: 'squared-l2', M: 8, efConstruction: 50, efSearch: 35 });
  for (let id = 0; id < 700; id += 1) {
    index.add(id, Array.from({ length: 8 }, () => random()), { id });
  }
  const queries = Array.from({ length: 50 }, () => Array.from({ length: 8 }, () => random()));
  const vectorStarted = performance.now();
  for (const query of queries) assert.equal(index.search(query, 8).length, 8);
  const vectorMilliseconds = performance.now() - vectorStarted;

  const view = new MaterializedView({
    project: ['kind', 'score', 'nested'],
    groupBy: 'kind',
    aggregates: { total: ['sum', 'score'], high: ['max', 'score'] },
  });
  const viewStarted = performance.now();
  for (let id = 0; id < 1500; id += 1) {
    view.put(id, { kind: `k${id % 17}`, score: id % 101, nested: { id, flags: [id % 2] } }, id + 1);
  }
  const viewMilliseconds = performance.now() - viewStarted;
  assert.equal(view.rowCount, 1500);

  const encoded = encodeFrame(7, OP_BATCH, Buffer.alloc(16 * 1024, 0x5a));
  const rpcStarted = performance.now();
  for (let round = 0; round < 250; round += 1) assert.equal(decodeFrame(encoded).payload.length, 16 * 1024);
  const rpcMilliseconds = performance.now() - rpcStarted;

  const tree = new RTree();
  for (let id = 0; id < 1500; id += 1) {
    const lon = (id * 47 % 359) - 179;
    const lat = (id * 29 % 179) - 89;
    tree.insert([lon, lat, lon + 0.2, lat + 0.2], id);
  }
  const treeStarted = performance.now();
  for (let id = 0; id < 150; id += 1) {
    const lon = (id * 37 % 340) - 170;
    const lat = (id * 19 % 150) - 75;
    tree.search([lon, lat, lon + 5, lat + 5]);
  }
  const treeMilliseconds = performance.now() - treeStarted;

  t.diagnostic(`HNSW 50 searches: ${vectorMilliseconds.toFixed(3)} ms; 1,500 view updates: ${viewMilliseconds.toFixed(3)} ms; 250 RPC decodes: ${rpcMilliseconds.toFixed(3)} ms; 150 R-tree queries: ${treeMilliseconds.toFixed(3)} ms`);
});
