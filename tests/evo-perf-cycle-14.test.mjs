import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { performance } from 'node:perf_hooks';

import { RTree, bboxIntersectsPolygon, normalizeBBox, pointInPolygon } from '../src/geo/rtree.mjs';
import { normalizeLongitude, toLonLat } from '../src/geo/geohash.mjs';
import { checkLinearizability, counterSpec, kvRegisterSpec } from '../src/raft/linearizability.mjs';
import { stableStringify } from '../src/raft/simulator.mjs';
import { toFloat32Array } from '../src/vector/distance.mjs';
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

/** @param {number[]} values */
function median(values) {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

/** @param {HNSWIndex} index @param {string|number} id @param {any} vector @param {any} metadata */
function legacyUpsert(index, id, vector, metadata = {}) {
  const copy = new Float32Array(toFloat32Array(vector));
  const properties = JSON.parse(JSON.stringify(metadata ?? {}));
  const existing = index.ids.get(id);
  if (existing !== undefined) return index._replace(existing, copy, properties);
  return index.add(id, copy, properties);
}

/** @param {any} polygon */
function legacyRings(polygon) {
  let coordinates = polygon;
  if (polygon !== null && typeof polygon === 'object' && !Array.isArray(polygon)) {
    if (polygon.type !== undefined && polygon.type !== 'Polygon') {
      throw new TypeError('polygon must be a GeoJSON Polygon or a coordinate ring');
    }
    coordinates = polygon.coordinates ?? polygon.rings;
  }
  if (!Array.isArray(coordinates) || coordinates.length === 0) {
    throw new TypeError('polygon must contain an outer ring');
  }
  const first = coordinates[0];
  const firstIsPoint = Array.isArray(first)
    ? typeof first[0] === 'number'
    : first !== null && typeof first === 'object' && (first.lat !== undefined || first.latitude !== undefined);
  const rings = firstIsPoint ? [coordinates] : coordinates;
  return rings.map((ring) => {
    if (!Array.isArray(ring) || ring.length < 3) throw new RangeError('polygon rings need at least three points');
    const points = ring.map(toLonLat);
    if (points.length > 3 && points[0].lat === points.at(-1).lat && points[0].lon === points.at(-1).lon) points.pop();
    if (points.length < 3) throw new RangeError('polygon rings need at least three distinct positions');
    return points;
  });
}

/** @param {any} point @param {Array<{lon:number,lat:number}>} ring */
function legacyPointInRing(point, ring) {
  if (ring.length < 3) return false;
  const unwrapped = [];
  let previous = ring[0].lon;
  unwrapped.push({ lon: previous, lat: ring[0].lat });
  for (let index = 1; index < ring.length; index += 1) {
    let longitude = ring[index].lon;
    while (longitude - previous > 180) longitude -= 360;
    while (longitude - previous < -180) longitude += 360;
    unwrapped.push({ lon: longitude, lat: ring[index].lat });
    previous = longitude;
  }
  const query = toLonLat(point);
  const longitude = query.lon + 360 * Math.round((unwrapped[0].lon - query.lon) / 360);
  const latitude = query.lat;
  let inside = false;
  for (let index = 0, previousIndex = unwrapped.length - 1; index < unwrapped.length; previousIndex = index, index += 1) {
    const a = unwrapped[previousIndex];
    const b = unwrapped[index];
    const dx = b.lon - a.lon;
    const dy = b.lat - a.lat;
    const cross = (longitude - a.lon) * dy - (latitude - a.lat) * dx;
    const scale = Math.max(1, Math.abs(dx), Math.abs(dy));
    if (Math.abs(cross) <= 1e-12 * scale
      && longitude >= Math.min(a.lon, b.lon) - 1e-12 && longitude <= Math.max(a.lon, b.lon) + 1e-12
      && latitude >= Math.min(a.lat, b.lat) - 1e-12 && latitude <= Math.max(a.lat, b.lat) + 1e-12) {
      return true;
    }
    if ((a.lat > latitude) !== (b.lat > latitude)
      && longitude < (b.lon - a.lon) * (latitude - a.lat) / (b.lat - a.lat) + a.lon) {
      inside = !inside;
    }
  }
  return inside;
}

/** @param {any} point @param {any} polygon */
function legacyPointInPolygon(point, polygon) {
  const rings = legacyRings(polygon);
  if (!legacyPointInRing(point, rings[0])) return false;
  for (let index = 1; index < rings.length; index += 1) {
    if (legacyPointInRing(point, rings[index])) return false;
  }
  return true;
}

/** @param {any} ring */
function legacyUnwrap(ring) {
  const result = [{ ...ring[0] }];
  for (let index = 1; index < ring.length; index += 1) {
    let longitude = ring[index].lon;
    const previous = result[index - 1].lon;
    while (longitude - previous > 180) longitude -= 360;
    while (longitude - previous < -180) longitude += 360;
    result.push({ lon: longitude, lat: ring[index].lat });
  }
  return result;
}

/** @param {any} a @param {any} b @param {any} c */
function orientation(a, b, c) {
  return (b.lon - a.lon) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lon - a.lon);
}

/** @param {any} a @param {any} b @param {any} c @param {any} d */
function legacySegmentsIntersect(a, b, c, d) {
  const epsilon = 1e-12;
  const abC = orientation(a, b, c);
  const abD = orientation(a, b, d);
  const cdA = orientation(c, d, a);
  const cdB = orientation(c, d, b);
  if (((abC > epsilon && abD < -epsilon) || (abC < -epsilon && abD > epsilon))
    && ((cdA > epsilon && cdB < -epsilon) || (cdA < -epsilon && cdB > epsilon))) return true;
  const onSegment = (p, q, r, cross) => Math.abs(cross) <= epsilon
    && q.lon >= Math.min(p.lon, r.lon) - epsilon && q.lon <= Math.max(p.lon, r.lon) + epsilon
    && q.lat >= Math.min(p.lat, r.lat) - epsilon && q.lat <= Math.max(p.lat, r.lat) + epsilon;
  return onSegment(a, c, b, abC) || onSegment(a, d, b, abD)
    || onSegment(c, a, d, cdA) || onSegment(c, b, d, cdB);
}

/** @param {any} box @param {any} rings */
function legacyRectanglePolygonIntersects(box, rings) {
  const corners = [
    { lon: box.minLon, lat: box.minLat }, { lon: box.minLon, lat: box.maxLat },
    { lon: box.maxLon, lat: box.minLat }, { lon: box.maxLon, lat: box.maxLat },
  ];
  if (corners.some((point) => legacyPointInPolygon(point, rings))) return true;
  const rectangleEdges = [
    [corners[0], corners[1]], [corners[1], corners[3]],
    [corners[3], corners[2]], [corners[2], corners[0]],
  ];
  for (const ring of rings) {
    const unwrapped = legacyUnwrap(ring);
    for (const shift of [-360, 0, 360]) {
      const shifted = unwrapped.map((point) => ({ lon: point.lon + shift, lat: point.lat }));
      for (let index = 0; index < shifted.length; index += 1) {
        const a = shifted[index];
        const b = shifted[(index + 1) % shifted.length];
        if (a.lon >= box.minLon && a.lon <= box.maxLon && a.lat >= box.minLat && a.lat <= box.maxLat) return true;
        if (rectangleEdges.some(([c, d]) => legacySegmentsIntersect(a, b, c, d))) return true;
      }
    }
  }
  return false;
}

/** @param {any} box @param {any} polygon */
function legacyBBoxIntersectsPolygon(box, polygon) {
  const bounds = normalizeBBox(box);
  const rings = legacyRings(polygon);
  const intervals = bounds.minLon <= bounds.maxLon
    ? [[bounds.minLon, bounds.maxLon]]
    : [[bounds.minLon, 180], [-180, bounds.maxLon]];
  return intervals.some(([minLon, maxLon]) => legacyRectanglePolygonIntersects(
    { minLat: bounds.minLat, minLon, maxLat: bounds.maxLat, maxLon }, rings,
  ));
}

/** @param {any} rings */
function legacyPolygonBBox(rings) {
  const ring = legacyRings(rings)[0];
  const unwrapped = legacyUnwrap(ring);
  const minLon = Math.min(...unwrapped.map((point) => point.lon));
  const maxLon = Math.max(...unwrapped.map((point) => point.lon));
  return {
    minLat: Math.min(...ring.map((point) => point.lat)),
    minLon: normalizeLongitude(minLon),
    maxLat: Math.max(...ring.map((point) => point.lat)),
    maxLon: maxLon - minLon >= 360 ? 180 : normalizeLongitude(maxLon),
  };
}

/** @param {RTree} tree @param {any} polygon */
function legacyPolygonSearch(tree, polygon) {
  const rings = legacyRings(polygon);
  const bounds = legacyPolygonBBox(rings);
  return tree._searchEntries(bounds, (entry) => legacyBBoxIntersectsPolygon(entry.bbox, rings))
    .map((entry) => entry.value);
}

/** @param {any[]} operations */
function legacyPrecedenceMasks(operations) {
  return operations.map((operation) => {
    let mask = 0n;
    for (let index = 0; index < operations.length; index += 1) {
      const other = operations[index];
      if (other.opId !== operation.opId && other.completeTime <= operation.invokeTime) {
        mask |= 1n << BigInt(index);
      }
    }
    return mask;
  });
}

/** @param {any[]} history @param {'kv'|'counter'} kind */
function legacyLinearization(history, kind = 'kv') {
  const spec = kind === 'counter' ? counterSpec : kvRegisterSpec;
  const operations = history.map((operation) => structuredClone(operation)).sort((left, right) => (
    left.invokeTime - right.invokeTime || left.completeTime - right.completeTime
      || JSON.stringify(left.opId).localeCompare(JSON.stringify(right.opId))
  ));
  const predecessors = legacyPrecedenceMasks(operations);
  const visited = new Set();
  const fullMask = (1n << BigInt(operations.length)) - 1n;
  const initial = typeof spec.initialState === 'function' ? spec.initialState() : spec.initialState;

  /** @param {bigint} remaining @param {any} state @returns {number[]|null} */
  function search(remaining, state) {
    if (remaining === 0n) return [];
    const key = `${remaining.toString(16)}:${stableStringify(state)}`;
    if (visited.has(key)) return null;
    visited.add(key);
    for (let index = 0; index < operations.length; index += 1) {
      const bit = 1n << BigInt(index);
      if ((remaining & bit) === 0n || (remaining & predecessors[index]) !== 0n) continue;
      const operation = operations[index];
      const transition = spec.apply(structuredClone(state), operation);
      if (transition === null || transition === false || transition === undefined || transition.valid === false) continue;
      const result = Object.hasOwn(transition, 'result') ? transition.result : transition.output;
      if (!isDeepStrictEqual(result, operation.result)) continue;
      const suffix = search(remaining & ~bit, transition.state);
      if (suffix !== null) return [index, ...suffix];
    }
    return null;
  }

  const order = search(fullMask, structuredClone(initial));
  return order === null ? null : order.map((index) => operations[index].opId);
}

test('new HNSW upserts match legacy graph bytes, replacement semantics, validation, and ownership', () => {
  const random = randomSource(0x14a);
  const options = { dimension: 6, metric: 'cosine', M: 5, efConstruction: 35, efSearch: 30, seed: 0xc14 };
  const actual = new HNSWIndex(options);
  const expected = new HNSWIndex(options);
  const entries = Array.from({ length: 140 }, (_, id) => ({
    id: id % 3 === 0 ? `vector-${id}` : id,
    vector: Array.from({ length: 6 }, () => random() * 2 - 1),
    metadata: { id, nested: { parity: id % 2 }, tags: [id % 5, 'original'] },
  }));
  const before = structuredClone(entries);
  for (const entry of entries) {
    actual.upsert(entry.id, entry.vector, entry.metadata);
    legacyUpsert(expected, entry.id, entry.vector, entry.metadata);
  }
  assert.deepEqual(actual.serialize(), expected.serialize());
  assert.deepEqual(entries, before);

  for (let index = 0; index < entries.length; index += 7) {
    const entry = entries[index];
    entry.vector[0] = 1000;
    entry.metadata.nested.parity = 1000;
    assert.deepEqual(actual.get(entry.id), expected.get(entry.id));
    assert.equal(actual.get(entry.id).metadata.nested.parity, index % 2);
    const replacement = { vector: Float32Array.from(entry.vector, () => random()), metadata: { replaced: index } };
    actual.upsert(entry.id, replacement.vector, replacement.metadata);
    legacyUpsert(expected, entry.id, replacement.vector, replacement.metadata);
  }
  assert.deepEqual(actual.serialize(), expected.serialize());

  for (let index = 0; index < 14; index += 1) {
    assert.equal(actual.delete(entries[index].id), true);
    assert.equal(expected.delete(entries[index].id), true);
    actual.upsert(entries[index].id, entries[index].vector, { restored: index });
    legacyUpsert(expected, entries[index].id, entries[index].vector, { restored: index });
  }
  assert.deepEqual(actual.serialize(), expected.serialize());

  const stable = actual.serialize();
  for (const [id, vector, metadata] of [
    ['invalid-vector', [1, Number.NaN], {}],
    ['invalid-dimension', [1], {}],
    ['invalid-metadata', [1, 2, 3, 4, 5, 6], { value: Number.POSITIVE_INFINITY }],
    [entries[20].id, [Number.POSITIVE_INFINITY, 2], {}],
  ]) assert.throws(() => actual.upsert(id, vector, metadata));
  const cyclic = {}; cyclic.self = cyclic;
  assert.throws(() => actual.upsert('cyclic', [1, 2, 3, 4, 5, 6], cyclic), TypeError);
  assert.deepEqual(actual.serialize(), stable);

  let reads = 0;
  const instrumented = new HNSWIndex({ dimension: 1 });
  instrumented.upsert('getter', [1], { get value() { reads += 1; return 7; } });
  assert.equal(reads, 2, 'validation and serialization should read the caller getter once each');
  assert.deepEqual(instrumented.get('getter').metadata, { value: 7 });
});

test('R-tree polygon reuse matches the allocating reference across holes, dateline, and random boxes', () => {
  const random = randomSource(0x14b);
  const polygons = [
    [[0, 0], [12, 0], [12, 12], [0, 12], [0, 0]],
    {
      type: 'Polygon',
      coordinates: [
        [[-20, -20], [20, -20], [20, 20], [-20, 20], [-20, -20]],
        [[-5, -5], [-5, 5], [5, 5], [5, -5], [-5, -5]],
      ],
    },
    [[170, -15], [-170, -15], [-170, 15], [170, 15]],
    [[-60, -10], [-45, 15], [-30, -5], [-15, 20], [0, -15], [-35, -12]],
    [[179, 70], [-179, 70], [-179, 89], [179, 89]],
  ];
  for (let index = 0; index < 12; index += 1) {
    const centerLon = random() * 360 - 180;
    const centerLat = random() * 150 - 75;
    const sides = 5 + Math.floor(random() * 8);
    const ring = [];
    for (let side = 0; side < sides; side += 1) {
      const angle = side / sides * Math.PI * 2;
      const scale = 3 + random() * 20;
      ring.push([
        centerLon + Math.cos(angle) * scale,
        Math.max(-89, Math.min(89, centerLat + Math.sin(angle) * scale)),
      ]);
    }
    polygons.push(ring);
  }
  const polygonSnapshots = structuredClone(polygons);
  const records = Array.from({ length: 320 }, (_, id) => {
    const minLon = random() * 360 - 180;
    const minLat = random() * 170 - 85;
    const unwrappedMax = minLon + random() * 35;
    return [{
      minLon,
      minLat,
      maxLon: unwrappedMax > 180 ? unwrappedMax - 360 : unwrappedMax,
      maxLat: Math.min(90, minLat + random() * 25),
    }, { id }];
  });
  const tree = RTree.bulkLoad(records, { maxEntries: 8 });
  const entriesBefore = tree.entries();
  for (const polygon of polygons) {
    assert.deepEqual(tree.polygonSearch(polygon), legacyPolygonSearch(tree, polygon));
    for (const [box] of records) {
      assert.equal(
        bboxIntersectsPolygon(box, polygon),
        legacyBBoxIntersectsPolygon(box, polygon),
        `${JSON.stringify(box)} / ${JSON.stringify(polygon)}`,
      );
    }
    for (const point of [[0, 0], [179, 0], [-179, 0], [10, 10], [0, 80]]) {
      assert.equal(pointInPolygon(point, polygon), legacyPointInPolygon(point, polygon));
    }
  }
  assert.deepEqual(polygons, polygonSnapshots);
  assert.deepEqual(tree.entries(), entriesBefore);
  assert.deepEqual(tree.polygonSearch(polygons[0]), tree.searchPolygon(polygons[0]));
  assert.deepEqual(tree.polygonSearch(polygons[0]), tree.withinPolygon(polygons[0]));
});

test('sorted precedence masks preserve exact randomized linearizations and failure outcomes', () => {
  const random = randomSource(0x14c);
  for (let round = 0; round < 260; round += 1) {
    const count = 2 + Math.floor(random() * 7);
    const history = Array.from({ length: count }, (_, index) => {
      const invokeTime = Math.floor(random() * 24);
      const completeTime = invokeTime + Math.floor(random() * 9);
      const kind = Math.floor(random() * 4);
      const value = Math.floor(random() * 4);
      if (kind === 0) return { opId: `op-${index}`, type: 'get', key: 'key', result: random() < 0.5 ? null : value, invokeTime, completeTime };
      if (kind === 1) return { opId: `op-${index}`, type: 'put', key: 'key', arg: value, result: value, invokeTime, completeTime };
      if (kind === 2) return { opId: `op-${index}`, type: 'delete', key: 'key', result: random() < 0.5, invokeTime, completeTime };
      return {
        opId: `op-${index}`, type: 'cas', key: 'key', arg: [Math.floor(random() * 4), value],
        result: random() < 0.5, invokeTime, completeTime,
      };
    });
    const before = structuredClone(history);
    const actual = checkLinearizability(history, { partitionByKey: false });
    const expected = legacyLinearization(history);
    assert.equal(actual.linearizable, expected !== null, `round ${round}`);
    if (expected !== null) assert.deepEqual(actual.linearizationOrder, expected, `round ${round}`);
    assert.deepEqual(history, before);
  }

  const zeroDuration = [
    { opId: 1, type: 'put', key: 'x', arg: 1, result: 1, invokeTime: 0, completeTime: 0 },
    { opId: 2, type: 'get', key: 'x', result: 1, invokeTime: 0, completeTime: 0 },
    { opId: 3, type: 'get', key: 'x', result: null, invokeTime: 0, completeTime: 0 },
  ];
  const expectedZero = legacyLinearization(zeroDuration);
  const actualZero = checkLinearizability(zeroDuration, { partitionByKey: false });
  assert.equal(actualZero.linearizable, expectedZero !== null);
  if (expectedZero !== null) assert.deepEqual(actualZero.linearizationOrder, expectedZero);
  assert.equal(checkLinearizability(zeroDuration, { partitionByKey: false, maxSteps: 0 }).linearizable, false);

  const counterHistory = Array.from({ length: 24 }, (_, index) => ({
    opId: index, type: 'inc', arg: 1, result: index + 1,
    invokeTime: index * 2, completeTime: index * 2 + 1,
  }));
  assert.deepEqual(
    checkLinearizability(counterHistory, 'counter').linearizationOrder,
    legacyLinearization(counterHistory, 'counter'),
  );
});

test('Cycle 14 microbenchmarks compare duplicate upsert work, polygon normalization, and pairwise precedence', (t) => {
  const random = randomSource(0x14d);
  const vectorEntries = Array.from({ length: 600 }, (_, id) => ({
    id,
    vector: Float32Array.from({ length: 20 }, () => random() * 2 - 1),
    metadata: { id, nested: { group: id % 11 }, tags: [id % 7] },
  }));
  const options = { dimension: 20, M: 4, efConstruction: 16, seed: 14 };
  const duplicateTimes = [];
  const directTimes = [];
  for (let round = 0; round < 7; round += 1) {
    for (const [legacy, times] of [[true, duplicateTimes], [false, directTimes]]) {
      const index = new HNSWIndex(options);
      const started = performance.now();
      for (const entry of vectorEntries) {
        if (legacy) legacyUpsert(index, entry.id, entry.vector, entry.metadata);
        else index.upsert(entry.id, entry.vector, entry.metadata);
      }
      times.push(performance.now() - started);
      assert.equal(index.size, vectorEntries.length);
    }
  }

  const polygon = Array.from({ length: 24 }, (_, side) => {
    const angle = side / 24 * Math.PI * 2;
    return [Math.cos(angle) * 45, Math.sin(angle) * 45];
  });
  const tree = new RTree({ maxEntries: 8 });
  for (let id = 0; id < 1600; id += 1) {
    const lon = id % 80 - 40;
    const lat = Math.floor(id / 80) - 10;
    tree.insert([lon, lat, lon + 0.8, lat + 0.8], { id });
  }
  assert.deepEqual(tree.polygonSearch(polygon), legacyPolygonSearch(tree, polygon));
  const allocatingPolygonTimes = [];
  const reusedPolygonTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 4; run += 1) legacyPolygonSearch(tree, polygon);
    allocatingPolygonTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 4; run += 1) tree.polygonSearch(polygon);
    reusedPolygonTimes.push(performance.now() - started);
  }

  const counterHistory = Array.from({ length: 180 }, (_, index) => ({
    opId: index, type: 'inc', arg: 1, result: index + 1,
    invokeTime: index * 2, completeTime: index * 2 + 1,
  }));
  const pairwiseTimes = [];
  const sortedTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    const expected = legacyLinearization(counterHistory, 'counter');
    pairwiseTimes.push(performance.now() - started);
    started = performance.now();
    const actual = checkLinearizability(counterHistory, 'counter').linearizationOrder;
    sortedTimes.push(performance.now() - started);
    assert.deepEqual(actual, expected);
  }

  t.diagnostic(`600 new HNSW upserts, duplicate / direct preprocessing: ${median(duplicateTimes).toFixed(3)} / ${median(directTimes).toFixed(3)} ms`);
  t.diagnostic(`Four 24-sided polygon searches over 1,600 boxes, reallocating / normalized rings: ${median(allocatingPolygonTimes).toFixed(3)} / ${median(reusedPolygonTimes).toFixed(3)} ms`);
  t.diagnostic(`180 sequential counter operations, pairwise / sorted precedence: ${median(pairwiseTimes).toFixed(3)} / ${median(sortedTimes).toFixed(3)} ms`);
});
