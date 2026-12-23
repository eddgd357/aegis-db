import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EARTH_RADIUS_METERS,
  bounds,
  decodeGeohash,
  distanceToBoundingBox,
  encodeGeohash,
  geohashBounds,
  geohashesForRadius,
  haversineDistance,
  neighborGeohash,
  neighborGeohashes,
  vincentyDistance,
} from '../src/geo/geohash.mjs';
import {
  RTree,
  bboxArea,
  bboxContains,
  bboxIntersects,
  bboxIntersectsPolygon,
  bboxUnion,
  normalizeBBox,
  pointInPolygon,
} from '../src/geo/rtree.mjs';

/** @param {number} seed */
function randomFrom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value >>> 7, value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** @param {any[]} values */
function ids(values) {
  return values.map((value) => value.id);
}

/** @param {{ minLat: number, minLon: number, maxLat: number, maxLon: number }} box */
function oracleBBox(query, entry) {
  if (query.maxLat < entry.minLat || entry.maxLat < query.minLat) return false;
  const intervals = (box) => box.minLon <= box.maxLon
    ? [[box.minLon, box.maxLon]] : [[box.minLon, 180], [-180, box.maxLon]];
  return intervals(query).some((a) => intervals(entry)
    .some((b) => a[0] <= b[1] && b[0] <= a[1]));
}

/** @param {any} entry */
function pointOf(entry) {
  return { lon: (entry.bbox.minLon + entry.bbox.maxLon) / 2, lat: (entry.bbox.minLat + entry.bbox.maxLat) / 2 };
}

function makeDataset() {
  const random = randomFrom(0x6e07c1);
  const entries = [];
  for (let id = 0; id < 5000; id += 1) {
    const lon = random() * 360 - 180;
    const lat = random() * 160 - 80;
    let bbox;
    if (id % 2 === 0) {
      bbox = { minLon: lon, minLat: lat, maxLon: lon, maxLat: lat };
    } else {
      const maxLon = lon + random() * 5;
      bbox = {
        minLon: lon,
        minLat: Math.max(-90, lat - random() * 2),
        maxLon: maxLon > 180 ? maxLon - 360 : maxLon,
        maxLat: Math.min(90, lat + random() * 2),
      };
      if (bbox.minLat > bbox.maxLat) [bbox.minLat, bbox.maxLat] = [bbox.maxLat, bbox.minLat];
    }
    entries.push({ id, bbox, kind: id % 2 === 0 ? 'point' : 'rectangle' });
  }
  return entries;
}

const dataset = makeDataset();

test('geohash encoding, decoding, bounds, and aliases match known cells', () => {
  assert.equal(encodeGeohash(42.6, -5.6, 5), 'ezs42');
  assert.equal(encodeGeohash({ lat: 42.6, lon: -5.6 }, 5), 'ezs42');
  assert.equal(encodeGeohash([ -5.6, 42.6 ], 5), 'ezs42');
  const decoded = decodeGeohash('ezs42');
  assert.ok(Math.abs(decoded.latitude - 42.60498046875) < 1e-12);
  assert.ok(Math.abs(decoded.longitude - -5.60302734375) < 1e-12);
  assert.equal(decoded.lat, decoded.latitude);
  assert.equal(decoded.lon, decoded.longitude);
  assert.deepEqual(bounds('ezs42'), geohashBounds('ezs42'));
  assert.ok(decoded.error.latitude > 0 && decoded.error.longitude > 0);
  assert.ok(decoded.bounds.minLat <= 42.6 && decoded.bounds.maxLat >= 42.6);
  assert.ok(decoded.bounds.minLon <= -5.6 && decoded.bounds.maxLon >= -5.6);
  assert.equal(encodeGeohash(-90, -180, 12).length, 12);
  assert.equal(encodeGeohash(90, 180, 12), encodeGeohash(90, -180, 12));
  assert.equal(decodeGeohash('EZS42').latitude, decoded.latitude);
  assert.throws(() => encodeGeohash(91, 0), RangeError);
  assert.throws(() => encodeGeohash(0, Number.NaN), TypeError);
  assert.throws(() => encodeGeohash(0, 0, 0), RangeError);
  assert.throws(() => decodeGeohash(''), TypeError);
  assert.throws(() => decodeGeohash('a'), RangeError);
});

test('all eight geohash neighbors reverse correctly across dateline and poles', () => {
  const center = encodeGeohash(42.6, -5.6, 5);
  const neighbors = neighborGeohashes(center);
  assert.deepEqual(Object.keys(neighbors), ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw']);
  const opposite = { n: 's', ne: 'sw', e: 'w', se: 'nw', s: 'n', sw: 'ne', w: 'e', nw: 'se' };
  for (const [direction, adjacent] of Object.entries(neighbors)) {
    assert.equal(adjacent.length, center.length);
    assert.equal(neighborGeohash(adjacent, opposite[direction]), center, direction);
  }
  assert.equal(neighborGeohash(center, 'north'), neighbors.n);
  assert.equal(neighborGeohash(center, [0, 1]), neighbors.n);
  assert.throws(() => neighborGeohash(center, 'up'), RangeError);

  const dateline = encodeGeohash(0, 179.999999, 8);
  const east = decodeGeohash(neighborGeohash(dateline, 'e'));
  assert.ok(east.longitude < -179.9);
  const datelineWest = decodeGeohash(neighborGeohash(encodeGeohash(0, -179.999999, 8), 'w'));
  assert.ok(datelineWest.longitude > 179.9);
  const pole = encodeGeohash(89.999999, 0, 7);
  const overPole = decodeGeohash(neighborGeohash(pole, 'n'));
  assert.ok(overPole.latitude > 89);
  assert.ok(Math.abs(Math.abs(overPole.longitude) - 180) < 0.01);
});

test('Haversine and WGS84 Vincenty distances handle known, polar, and antipodal points', () => {
  const equatorial = haversineDistance(0, 0, 0, 180);
  assert.ok(Math.abs(equatorial - Math.PI * EARTH_RADIUS_METERS) < 1e-6);
  assert.equal(haversineDistance([179, 0], [-179, 0]), haversineDistance([ -179, 0], [179, 0]));
  assert.ok(haversineDistance([179, 0], [-179, 0]) < 223000);
  assert.ok(Math.abs(haversineDistance(90, 0, 89, 180) - haversineDistance(90, 0, 89, 0)) < 1e-7);
  assert.equal(vincentyDistance(90, 0, 90, 180), 0);
  const vincentyReference = vincentyDistance(
    { lat: -37.9510334166667, lon: 144.424867888889 },
    { lat: -37.6528211388889, lon: 143.926495527778 },
  );
  assert.ok(Math.abs(vincentyReference - 54972.271) < 0.01, String(vincentyReference));
  const antipodal = vincentyDistance(0, 0, 0, 180);
  assert.ok(Number.isFinite(antipodal));
  assert.ok(Math.abs(antipodal - equatorial) < 1);
  const london = { lat: 51.5074, lon: -0.1278 };
  const paris = { lat: 48.8566, lon: 2.3522 };
  const spherical = haversineDistance(london, paris);
  const ellipsoidal = vincentyDistance(london, paris);
  assert.ok(spherical > 340000 && spherical < 347000);
  assert.ok(ellipsoidal > 340000 && ellipsoidal < 347000);
  assert.equal(vincentyDistance(london, london), 0);
});

test('radius geohash prefixes cover sampled spherical caps at poles and dateline', () => {
  const random = randomFrom(0xc0e4a6e);
  const centers = [
    { lat: 51.5, lon: -0.1 }, { lat: 89.8, lon: 20 },
    { lat: -89.8, lon: -120 }, { lat: 0, lon: 179.95 },
  ];
  for (const center of centers) {
    for (const radius of [1, 1000, 50000, 250000]) {
      const prefixes = geohashesForRadius(center, radius);
      assert.ok(prefixes.length > 0);
      const precision = Math.max(...prefixes.map((prefix) => prefix.length));
      for (let sample = 0; sample < 100; sample += 1) {
        const bearing = random() * Math.PI * 2;
        const angular = radius / EARTH_RADIUS_METERS * Math.sqrt(random());
        const lat1 = center.lat * Math.PI / 180;
        const lon1 = center.lon * Math.PI / 180;
        const lat2 = Math.asin(Math.sin(lat1) * Math.cos(angular)
          + Math.cos(lat1) * Math.sin(angular) * Math.cos(bearing));
        const lon2 = lon1 + Math.atan2(
          Math.sin(bearing) * Math.sin(angular) * Math.cos(lat1),
          Math.cos(angular) - Math.sin(lat1) * Math.sin(lat2),
        );
        const point = { lat: lat2 * 180 / Math.PI, lon: lon2 * 180 / Math.PI };
        const hash = encodeGeohash(point, Math.max(6, precision));
        assert.ok(prefixes.some((prefix) => hash.startsWith(prefix)),
          `${JSON.stringify(center)} radius=${radius} sample=${sample}`);
      }
      const fixed = geohashesForRadius(center, radius, Math.min(6, Math.max(2, precision)));
      assert.ok(fixed.every((prefix) => prefix.length <= 6));
    }
  }
  assert.deepEqual(geohashesForRadius({ lat: 0, lon: 0 }, Math.PI * EARTH_RADIUS_METERS), ['']);
  assert.throws(() => geohashesForRadius({ lat: 0, lon: 0 }, -1), RangeError);
});

test('circular longitude boxes intersect, contain, and union across the antimeridian', () => {
  const crossing = normalizeBBox([170, -10, -170, 10]);
  assert.equal(bboxIntersects(crossing, [175, -5, 180, 5]), true);
  assert.equal(bboxIntersects(crossing, [-180, -5, -175, 5]), true);
  assert.equal(bboxIntersects(crossing, [-160, -5, 160, 5]), false);
  assert.equal(bboxIntersects(crossing, [175, 10, 176, 20]), true);
  assert.equal(bboxIntersects(crossing, [175, 10.001, 176, 20]), false);
  assert.equal(bboxContains(crossing, [175, -2, -175, 2]), true);
  assert.equal(bboxContains([-180, -90, 180, 90], crossing), true);
  assert.equal(bboxContains(crossing, [-180, -90, 180, 90]), false);
  assert.equal(bboxIntersects([180, -1, 180, 1], [-180, -2, -180, 2]), true);
  assert.equal(bboxIntersects([170, -1, 180, 1], [-180, -2, -170, 2]), true);
  assert.equal(bboxIntersects([180, 3, 180, 4], [-180, -2, -180, 2]), false);
  assert.equal(bboxContains([170, -1, 180, 1], [-180, 0, -180, 0]), true);
  assert.equal(bboxContains([-180, -1, -170, 1], [180, 0, 180, 0]), true);
  assert.equal(bboxContains([170, -1, 175, 1], [-180, 0, -180, 0]), false);
  const datelineUnion = bboxUnion([[180, -1, 180, 1], [-180, -2, -180, 2]]);
  assert.equal(bboxArea(datelineUnion), 0);
  assert.equal(bboxContains(datelineUnion, [180, -2, 180, 2]), true);
  const union = bboxUnion([[170, -5, 175, 5], [-175, -2, -170, 3]]);
  assert.equal(union.minLon, 170);
  assert.equal(union.maxLon, -170);
  assert.equal(bboxContains(union, crossing), false);
  assert.throws(() => normalizeBBox([0, 10, 1, -10]), RangeError);
});

test('ray casting includes outer boundaries, excludes holes, and handles antimeridian polygons', () => {
  const polygon = {
    type: 'Polygon',
    coordinates: [
      [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
      [[2, 2], [2, 8], [8, 8], [8, 2], [2, 2]],
    ],
  };
  assert.equal(pointInPolygon([0, 5], polygon), true);
  assert.equal(pointInPolygon([1, 1], polygon), true);
  assert.equal(pointInPolygon([5, 5], polygon), false);
  assert.equal(pointInPolygon([2, 5], polygon), false);
  assert.equal(pointInPolygon([9, 5], polygon), true);
  assert.equal(pointInPolygon([11, 5], polygon), false);
  const crossing = [[170, -10], [-170, -10], [-170, 10], [170, 10]];
  assert.equal(pointInPolygon([179, 0], crossing), true);
  assert.equal(pointInPolygon([-179, 0], crossing), true);
  assert.equal(pointInPolygon([0, 0], crossing), false);
  assert.equal(bboxIntersectsPolygon([175, -2, 176, 2], crossing), true);
  assert.equal(bboxIntersectsPolygon([160, -2, 165, 2], crossing), false);
  assert.equal(bboxIntersectsPolygon([171, -2, 172, 2], polygon), false);
  assert.throws(() => pointInPolygon([0, 0], [[0, 0], [1, 1]]), RangeError);
});

test('spherical bbox distance is exact for interiors, edges, poles, and dateline boxes', () => {
  assert.equal(distanceToBoundingBox([175, 0], [170, -10, -170, 10]), 0);
  assert.equal(distanceToBoundingBox([0, 0], [0, 0, 0, 0]), 0);
  assert.equal(distanceToBoundingBox([0, 90], [170, 80, -170, 85]), haversineDistance(90, 0, 85, 170));
  assert.equal(distanceToBoundingBox([0, 90], [-20, 80, 20, 85]), haversineDistance(90, 0, 85, 0));
  assert.ok(distanceToBoundingBox([178, 0], [179, -1, -179, 1]) < 200000);
});

test('incremental insertion performs quadratic splits and removal condenses the tree', () => {
  const tree = new RTree({ maxEntries: 4, minEntries: 2 });
  const entries = [];
  for (let id = 0; id < 500; id += 1) {
    const lon = id % 25 - 12;
    const lat = Math.floor(id / 25) - 10;
    const entry = { id, bbox: { minLon: lon, minLat: lat, maxLon: lon + 0.5, maxLat: lat + 0.5 } };
    entries.push(entry);
    assert.equal(tree.insert(entry.bbox, entry), tree);
  }
  assert.equal(tree.size, 500);
  assert.ok(tree.height >= 4);
  assert.ok(tree.stats().leaves > 100);
  assert.deepEqual(ids(tree.search([-1, -1, 1, 1])), ids(entries.filter((entry) => oracleBBox(normalizeBBox([-1, -1, 1, 1]), entry.bbox))));
  for (let index = 0; index < entries.length; index += 2) {
    assert.equal(tree.remove(entries[index], entries[index].bbox), true);
    assert.equal(tree.remove(entries[index], entries[index].bbox), false);
  }
  assert.equal(tree.size, 250);
  assert.deepEqual(ids(tree.all()), ids(entries.filter((_, index) => index % 2 === 1)));
  const expectedHeight = tree.height;
  for (let index = 1; index < 400; index += 2) assert.equal(tree.delete(entries[index]), true);
  assert.ok(tree.height <= expectedHeight);
  assert.equal(tree.size, 50);
  assert.equal(tree.clear(), tree);
  assert.equal(tree.size, 0);
  assert.equal(tree.height, 1);
  assert.deepEqual(tree.all(), []);
});

test('STR bulk loading preserves exact query results and supports subsequent dynamic inserts', () => {
  const records = dataset.map((entry) => [entry.bbox, entry]);
  const bulk = RTree.bulkLoad(records, { maxEntries: 8 });
  assert.equal(bulk.size, dataset.length);
  assert.ok(bulk.height >= 3);
  assert.deepEqual(ids(bulk.all()), dataset.map((entry) => entry.id));
  for (let index = 0; index < 20; index += 1) {
    const entry = dataset[index * 97];
    const query = { ...entry.bbox };
    const expected = dataset.filter((item) => oracleBBox(query, item.bbox)).map((item) => item.id);
    assert.deepEqual(ids(bulk.search(query)), expected);
  }
  const added = { id: 5000, bbox: normalizeBBox([0, 0, 0, 0]) };
  bulk.insert(added, added.bbox);
  assert.ok(ids(bulk.search([0, 0, 0, 0])).includes(5000));
  assert.equal(bulk.remove(added), true);
  assert.equal(bulk.size, 5000);
});

test('5,000-entry brute-force differential queries exactly match bbox, radius, polygon, and kNN', { timeout: 120000 }, () => {
  const random = randomFrom(0x5eedb077);
  const incremental = new RTree({ maxEntries: 9 });
  for (const entry of dataset) incremental.insert(entry.bbox, entry);
  const bulk = RTree.from(dataset.map((entry) => ({ bbox: entry.bbox, value: entry })), { maxEntries: 12 });
  const byId = (left, right) => left.id - right.id;
  let bboxQueries = 0;
  let radiusQueries = 0;
  let polygonQueries = 0;
  let knnQueries = 0;

  for (let iteration = 0; iteration < 60; iteration += 1) {
    const anchor = dataset[Math.floor(random() * dataset.length)];
    const center = pointOf(anchor);
    const lon = center.lon + (random() - 0.5) * 20;
    const lat = Math.max(-85, Math.min(85, center.lat + (random() - 0.5) * 20));
    const width = random() * 30;
    const height = random() * 20;
    const query = normalizeBBox([
      lon - width / 2, Math.max(-90, lat - height / 2),
      lon + width / 2, Math.min(90, lat + height / 2),
    ]);
    const expectedBBox = dataset.filter((entry) => oracleBBox(query, entry.bbox)).map((entry) => entry.id);
    assert.deepEqual(ids(incremental.search(query)), expectedBBox, `bbox ${iteration}`);
    assert.deepEqual(ids(bulk.search(query)), expectedBBox, `bulk bbox ${iteration}`);
    bboxQueries += 1;

    const radius = 1000 + random() * 900000;
    const expectedRadius = dataset.filter((entry) => distanceToBoundingBox(center, entry.bbox) <= radius)
      .map((entry) => entry.id);
    assert.deepEqual(ids(incremental.radiusSearch(center, radius)), expectedRadius, `radius ${iteration}`);
    assert.deepEqual(ids(bulk.radiusSearch(center, radius)), expectedRadius, `bulk radius ${iteration}`);
    radiusQueries += 1;

    const polygon = [];
    const sides = 7;
    for (let side = 0; side < sides; side += 1) {
      const angle = side / sides * Math.PI * 2;
      const scale = 2 + random() * 8;
      polygon.push([center.lon + Math.cos(angle) * scale * 1.8, Math.max(-89, Math.min(89, center.lat + Math.sin(angle) * scale))]);
    }
    const expectedPolygon = dataset.filter((entry) => bboxIntersectsPolygon(entry.bbox, polygon))
      .map((entry) => entry.id);
    assert.deepEqual(ids(incremental.polygonSearch(polygon)), expectedPolygon, `polygon ${iteration}`);
    assert.deepEqual(ids(bulk.polygonSearch(polygon)), expectedPolygon, `bulk polygon ${iteration}`);
    polygonQueries += 1;

    const k = 1 + Math.floor(random() * 20);
    const oracle = dataset.map((entry) => ({ entry, distance: distanceToBoundingBox(center, entry.bbox) }))
      .sort((left, right) => left.distance - right.distance || byId(left.entry, right.entry));
    const expectedKnn = oracle.slice(0, k).map(({ entry }) => entry.id);
    assert.deepEqual(ids(incremental.knn(center, k)), expectedKnn, `kNN ${iteration}`);
    assert.deepEqual(ids(bulk.knn(center, k)), expectedKnn, `bulk kNN ${iteration}`);
    const detailed = incremental.knn(center, k, { withDistances: true });
    assert.deepEqual(detailed.map((result) => result.id), expectedKnn);
    for (let index = 0; index < k; index += 1) {
      assert.equal(detailed[index].distance, oracle[index].distance);
    }
    knnQueries += 1;
  }
  assert.equal(bboxQueries + radiusQueries + polygonQueries + knnQueries, 240);
});

test('polar and antimeridian R-tree queries agree with brute force', () => {
  const values = [
    { id: 0, bbox: normalizeBBox([179.9, 0, 179.9, 0]) },
    { id: 1, bbox: normalizeBBox([-179.9, 0, -179.9, 0]) },
    { id: 2, bbox: normalizeBBox([0, 0, 0, 0]) },
    { id: 3, bbox: normalizeBBox([170, 89.8, -170, 89.9]) },
    { id: 4, bbox: normalizeBBox([20, -89.9, 40, -89.8]) },
  ];
  const tree = RTree.bulkLoad(values.map((value) => [value.bbox, value]));
  const center = { lon: 180, lat: 0 };
  const radius = 50000;
  assert.deepEqual(ids(tree.radiusSearch(center, radius)), [0, 1]);
  assert.deepEqual(ids(tree.knn(center, 3)), [0, 1, 3]);
  assert.deepEqual(ids(tree.search([175, -1, -175, 1])), [0, 1]);
  assert.deepEqual(ids(tree.polygonSearch([[170, -5], [-170, -5], [-170, 5], [170, 5]])), [0, 1]);
  const poleExpected = values.filter((value) => distanceToBoundingBox([0, 90], value.bbox) <= 50000).map((value) => value.id);
  assert.deepEqual(ids(tree.radiusSearch([0, 90], 50000)), poleExpected);
  assert.equal(tree.nearest([0, 90]).id, 3);
});

test('radius and kNN ties, distances, empty trees, and argument validation are deterministic', () => {
  const empty = new RTree(2);
  assert.deepEqual(empty.search([0, 0, 1, 1]), []);
  assert.deepEqual(empty.radiusSearch([0, 0], 100), []);
  assert.deepEqual(empty.knn([0, 0], 3), []);
  assert.equal(empty.nearest([0, 0]), null);
  const values = [
    { id: 0, bbox: normalizeBBox([1, 0, 1, 0]) },
    { id: 1, bbox: normalizeBBox([-1, 0, -1, 0]) },
    { id: 2, bbox: normalizeBBox([0, 1, 0, 1]) },
  ];
  empty.insert(values[1].bbox, values[1]);
  empty.insert(values[0], values[0].bbox);
  empty.insert(values[2].bbox, values[2]);
  assert.deepEqual(ids(empty.knn([0, 0], 2)), [1, 0]);
  const detailed = empty.radiusSearch([0, 0], haversineDistance(0, 0, 0, 1) + 0.001, { withDistances: true });
  assert.deepEqual(detailed.map((result) => result.id), [0, 1, 2]);
  assert.ok(detailed.every((result) => result.distance >= 0 && result.item === result.value));
  assert.deepEqual(empty.knn([0, 0], 0), []);
  assert.throws(() => empty.knn([0, 0], -1), RangeError);
  assert.throws(() => empty.radiusSearch([0, 0], -1), RangeError);
  assert.throws(() => empty.insert([0, 20, 1, 10]), RangeError);
  assert.throws(() => new RTree({ maxEntries: 5, minEntries: 3 }), RangeError);
});
