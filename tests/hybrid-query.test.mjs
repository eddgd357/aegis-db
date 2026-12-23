import test from 'node:test';
import assert from 'node:assert/strict';

import { BM25Index } from '../src/search/bm25-index.mjs';
import { HNSWIndex } from '../src/vector/hnsw.mjs';
import { RTree } from '../src/geo/rtree.mjs';
import { GraphStore } from '../src/graph/graph-store.mjs';
import {
  HybridQuery,
  compareDocumentIds,
  createHybridQuery,
  expandGraph,
  graphExpansion,
  reciprocalRankFusion,
  rrf,
} from '../src/query/hybrid-query.mjs';

const documents = [
  { id: 'a', text: 'red apple apple', vector: [0, 0], point: [0, 0], active: true, kind: 'fruit' },
  { id: 'b', text: 'red apple', vector: [0.001, 0], point: [0.001, 0], active: true, kind: 'fruit' },
  { id: 'c', text: 'red banana', vector: [0.002, 0], point: [1, 0], active: false, kind: 'fruit' },
  { id: 'd', text: 'green apple', vector: [1, 0], point: [0, 0.001], active: false, kind: 'orchard' },
  { id: 'e', text: 'red apple', vector: [-1, 0], point: [-1, 0], active: true, kind: 'orchard' },
];

function fixture() {
  const bm25 = new BM25Index();
  const vector = new HNSWIndex({
    dimension: 2, metric: 'euclidean', M: 4, efConstruction: 50, efSearch: 100, seed: 7,
  });
  const geo = new RTree({ maxEntries: 3 });
  for (const document of documents) {
    const metadata = { active: document.active, kind: document.kind };
    bm25.addDocument(document.id, document.text, metadata);
    vector.add(document.id, document.vector, metadata);
    geo.insert(document.point, { id: document.id, ...metadata });
  }
  return { bm25, vector, geo };
}

function socialGraph() {
  const graph = new GraphStore();
  for (const id of ['user', ...documents.map((document) => document.id)]) graph.addVertex(id);
  graph.addEdge('ua', 'user', 'a', 'LIKES');
  graph.addEdge('ab', 'a', 'b', 'LIKES');
  graph.addEdge('uc', 'user', 'c', 'LIKES');
  graph.addEdge('bd', 'b', 'd', 'RELATED');
  graph.addEdge('ea', 'e', 'a', 'LIKES');
  return graph;
}

function ids(results) {
  return results.map((result) => result.id);
}

function closeTo(actual, expected, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
}

test('RRF matches an exact weighted one-based-rank oracle and preserves source details', () => {
  const text = [
    { id: 'b', score: 10 },
    { id: 'a', score: 10, metadata: { source: 'text' }, text: 'a text' },
    { id: 'c', score: 1 },
  ];
  const vector = [
    { id: 'd', distance: 0.3 },
    { id: 'c', distance: 0.1 },
    { id: 'b', distance: 0 },
    { id: 'a', distance: 0.2 },
  ];
  const results = reciprocalRankFusion(text, vector, {
    rrfK: 60, weights: { text: 2, vector: 1 },
  });
  assert.deepEqual(ids(results), ['a', 'b', 'c', 'd']);
  closeTo(results[0].score, 2 / 61 + 1 / 63);
  closeTo(results[1].score, 2 / 62 + 1 / 61);
  closeTo(results[2].score, 2 / 63 + 1 / 62);
  closeTo(results[3].score, 1 / 64);
  assert.equal(results[0].textRank, 1);
  assert.equal(results[0].bm25Rank, 1);
  assert.equal(results[0].vectorRank, 3);
  assert.equal(results[0].metadata.source, 'text');
  assert.equal(results[0].text, 'a text');
  assert.equal(results[0].vectorDistance, 0.2);
  assert.equal(results[3].textRank, null);
  assert.equal(results[3].bm25Score, null);
  closeTo(results[0].contributions.text, 2 / 61);
  closeTo(results[0].contributions.vector, 1 / 63);
  assert.equal(rrf, reciprocalRankFusion);
});

test('RRF tie-breaking is deterministic across input order and mixed typed IDs', () => {
  const text = [
    { id: 'b', score: 1 },
    { id: 'a', score: 2 },
    { id: 2, score: 3 },
    { id: 10, score: 4 },
  ];
  const vector = [
    { id: 'a', distance: 1 },
    { id: 'b', distance: 0 },
    { id: 2, distance: 2 },
    { id: 10, distance: 3 },
  ];
  const first = reciprocalRankFusion(text, vector, { rrfK: 0 });
  const second = reciprocalRankFusion([...text].reverse(), [...vector].reverse(), { rrfK: 0 });
  assert.deepEqual(first, second);
  assert.deepEqual(ids(first), [10, 'b', 2, 'a']);
  assert.ok(compareDocumentIds(2, 10) < 0);
  assert.ok(compareDocumentIds(10, 'a') < 0);

  const tied = reciprocalRankFusion(
    [{ id: 'a', score: 2 }, { id: 'b', score: 1 }],
    [{ id: 'a', distance: 1 }, { id: 'b', distance: 0 }],
  );
  assert.deepEqual(ids(tied), ['a', 'b']);
  assert.equal(tied[0].score, tied[1].score);
});

test('RRF supports zero source weights, limits, empty inputs, and strict validation', () => {
  const vector = [{ id: 'b', distance: 0 }, { id: 'a', distance: 1 }];
  assert.deepEqual(ids(reciprocalRankFusion([{ id: 'a', score: 100 }], vector, { textWeight: 0 })), ['b', 'a']);
  assert.deepEqual(reciprocalRankFusion([], []), []);
  assert.deepEqual(ids(reciprocalRankFusion([], vector, { limit: 1 })), ['b']);
  assert.throws(() => reciprocalRankFusion(null, []), TypeError);
  assert.throws(() => reciprocalRankFusion([{ id: 'a' }, { id: 'a' }], []), /duplicate ID/);
  assert.throws(() => reciprocalRankFusion([{ id: '' }], []), RangeError);
  assert.throws(() => reciprocalRankFusion([{ id: 'a', score: NaN }], []), TypeError);
  assert.throws(() => reciprocalRankFusion([], vector, { weights: { text: 0, vector: 0 } }), /positive/);
  assert.throws(() => reciprocalRankFusion([], vector, { rrfK: -1 }), RangeError);
});

test('integrated hybrid rankings equal brute-force fusion of complete engine outputs', () => {
  const engines = fixture();
  const hybrid = new HybridQuery(engines);
  const text = engines.bm25.search('red', { limit: Number.POSITIVE_INFINITY });
  const vector = engines.vector.search([0, 0], engines.vector.size).map((entry) => ({
    ...entry, similarity: 1 / (1 + entry.distance),
  }));
  const expected = reciprocalRankFusion(text, vector, {
    rrfK: 10, weights: { bm25: 3, vector: 2 },
  });
  const actual = hybrid.query({
    text: 'red', vector: [0, 0], candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY, rrfK: 10, weights: { bm25: 3, vector: 2 },
  });
  assert.deepEqual(ids(actual.results), ids(expected));
  for (let index = 0; index < expected.length; index += 1) {
    closeTo(actual.results[index].score, expected[index].score);
    assert.equal(actual.results[index].textRank, expected[index].textRank);
    assert.equal(actual.results[index].vectorRank, expected[index].vectorRank);
  }
  assert.deepEqual(hybrid.search('red', [0, 0], {
    candidateLimit: Number.POSITIVE_INFINITY, rrfK: 10, weights: { bm25: 3, vector: 2 },
  }).map((entry) => entry.id), ids(expected).slice(0, 10));
  assert.ok(createHybridQuery(engines) instanceof HybridQuery);
  assert.ok(new HybridQuery(engines.bm25, engines.vector) instanceof HybridQuery);
});

test('radius pre-filter preserves all eligible candidates and attaches exact distances', () => {
  const engines = fixture();
  const hybrid = new HybridQuery(engines);
  const result = hybrid.query({
    text: 'apple', vector: [0, 0], limit: Number.POSITIVE_INFINITY,
    candidateLimit: Number.POSITIVE_INFINITY,
    geo: { type: 'radius', center: [0, 0], radius: 120 },
  });
  assert.deepEqual(new Set(ids(result.results)), new Set(['a', 'b', 'd']));
  const expected = new Set(engines.geo.radiusSearch([0, 0], 120).map((entry) => entry.id));
  assert.deepEqual(new Set(ids(result.results)), expected);
  for (const entry of result.results) {
    assert.ok(Number.isFinite(entry.geoDistance));
    assert.ok(entry.geoDistance <= 120);
  }
  assert.equal(result.explain.candidateCounts.geo, 3);
  assert.equal(result.explain.stages[0].name, 'geo-filter');
});

test('geo post-filter uses the global radius set after candidate retrieval', () => {
  const { bm25, vector, geo } = fixture();
  const hybrid = new HybridQuery({ bm25, vector, geo });
  const result = hybrid.query({
    text: 'apple', vector: [0, 0], candidateLimit: 1, limit: 10,
    filterMode: 'post', geo: { center: [0, 0], radiusMeters: 120 },
  });
  const globallyEligible = new Set(geo.radiusSearch([0, 0], 120).map((entry) => entry.id));
  const text = bm25.search('apple', { limit: 1 });
  const vectors = vector.search([0, 0], 1);
  const expected = reciprocalRankFusion(text, vectors).filter((entry) => globallyEligible.has(entry.id));
  assert.deepEqual(ids(result.results), ids(expected));
  assert.equal(result.explain.filterMode, 'post');
  assert.equal(result.explain.stages.at(-2).name, 'post-filter');
});

test('bbox and kNN filters include boundaries, support zero k, and match RTree oracles', () => {
  const engines = fixture();
  const hybrid = new HybridQuery(engines);
  const bbox = [0, 0, 0.001, 0];
  const bounded = hybrid.search({
    text: 'apple', vector: [0, 0], candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY, geo: { bbox },
  });
  assert.deepEqual(new Set(ids(bounded)), new Set(engines.geo.search(bbox).map((entry) => entry.id)));
  assert.deepEqual(new Set(ids(bounded)), new Set(['a', 'b']));

  const nearest = hybrid.search({
    text: 'apple', vector: [0, 0], candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY, geo: { type: 'knn', center: [0, 0], k: 2 },
  });
  assert.deepEqual(new Set(ids(nearest)), new Set(engines.geo.knn([0, 0], 2).map((entry) => entry.id)));
  assert.deepEqual(hybrid.search({
    text: 'apple', vector: [0, 0], geo: { type: 'knn', center: [0, 0], k: 0 },
  }), []);
  assert.deepEqual(hybrid.search({
    text: 'apple', vector: [0, 0], candidateLimit: Number.POSITIVE_INFINITY,
    geo: { center: [0, 0], radius: 0 },
  }).map((entry) => entry.id), ['a']);
});

test('attribute pre-filtering retains recall where post-filtering can exhaust truncated candidates', () => {
  const engines = fixture();
  const hybrid = new HybridQuery(engines);
  const predicate = (metadata, id) => ['d', 'e'].includes(id) && metadata.kind === 'orchard';
  const pre = hybrid.query({
    text: 'apple', vector: [0, 0], candidateLimit: 2, limit: 10, predicate,
  });
  const textOracle = engines.bm25.search('apple', { limit: Number.POSITIVE_INFINITY })
    .filter((entry) => predicate(entry.metadata, entry.id)).slice(0, 2);
  const vectorOracle = engines.vector.search([0, 0], {
    k: 2, filter: (metadata, id) => predicate(metadata, id),
  });
  const expected = reciprocalRankFusion(textOracle, vectorOracle.map((entry) => ({
    ...entry, similarity: 1 / (1 + entry.distance),
  })));
  assert.deepEqual(ids(pre.results), ids(expected));
  assert.deepEqual(new Set(ids(pre.results)), new Set(['d', 'e']));

  const post = hybrid.query({
    text: 'apple', vector: [0, 0], candidateLimit: 2, limit: 10,
    filterMode: 'post', predicate,
  });
  assert.deepEqual(post.results, []);
  assert.equal(post.explain.stages.at(-2).name, 'post-filter');
  assert.equal(post.explain.stages.at(-2).outputCount, 0);
});

test('geo predicates compose with attribute predicates', () => {
  const hybrid = new HybridQuery(fixture());
  const results = hybrid.search({
    text: 'apple', vector: [0, 0], candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY,
    predicate: (metadata) => metadata.active,
    geo: {
      bbox: [-0.01, -0.01, 0.01, 0.01],
      predicate: (metadata, id) => metadata.kind === 'fruit' && id !== 'a',
    },
  });
  assert.deepEqual(ids(results), ['b']);
});

test('graph expansion returns shortest hops, honors labels and direction, and handles cycles', () => {
  const graph = socialGraph();
  assert.deepEqual(expandGraph(graph, 'user', { hops: 3 }), [
    { id: 'a', hops: 1, distance: 1 },
    { id: 'c', hops: 1, distance: 1 },
    { id: 'b', hops: 2, distance: 2 },
    { id: 'd', hops: 3, distance: 3 },
  ]);
  assert.deepEqual(expandGraph(graph, 'user', { hops: 2, edgeLabels: 'LIKES' }).map((entry) => entry.id), ['a', 'c', 'b']);
  assert.deepEqual(expandGraph(graph, 'b', { hops: 2, direction: 'in' }).map((entry) => entry.id), ['a', 'e', 'user']);
  assert.deepEqual(expandGraph(graph, 'user', { hops: 0, includeStart: true }), [
    { id: 'user', hops: 0, distance: 0 },
  ]);
  assert.deepEqual(expandGraph(graph, 'user', { hops: 0 }), []);
  assert.deepEqual(expandGraph(graph, 'missing', { hops: 3 }), []);
  assert.equal(graphExpansion, expandGraph);
});

test('graph-expanded recommendations fuse only reachable items and expose hop distances', () => {
  const engines = fixture();
  const graph = socialGraph();
  const hybrid = new HybridQuery({ ...engines, graph });
  const result = hybrid.recommend('user', {
    text: 'red', vector: [0, 0], candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY, graph: { hops: 2, edgeLabels: ['LIKES'] },
  });
  assert.deepEqual(new Set(ids(result.results)), new Set(['a', 'b', 'c']));
  for (const entry of result.results) {
    assert.ok(entry.hops >= 1 && entry.hops <= 2);
    assert.equal(entry.graphDistance, entry.hops);
  }
  assert.equal(result.explain.candidateCounts.graph, 3);
  const expected = new Set(expandGraph(graph, 'user', { hops: 2, labels: ['LIKES'] }).map((entry) => entry.id));
  assert.deepEqual(new Set(ids(result.results)), expected);

  const oneShot = hybrid.recommend({
    text: 'red', vector: [0, 0], graph: { start: 'user', hops: 1 },
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
  });
  assert.deepEqual(new Set(ids(oneShot.results)), new Set(['a', 'c']));
});

test('graph, geo, and attribute constraints intersect during recommendation', () => {
  const engines = fixture();
  const hybrid = new HybridQuery({ ...engines, graph: socialGraph() });
  const results = hybrid.search({
    text: 'apple', vector: [0, 0], candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY, predicate: (metadata) => metadata.active,
    geo: { center: [0, 0], radius: 120 },
    graph: { start: 'user', hops: 2 },
  });
  assert.deepEqual(new Set(ids(results)), new Set(['a', 'b']));
  assert.deepEqual(hybrid.search({
    text: 'apple', vector: [0, 0], graph: { start: 'missing', hops: 2 },
  }), []);
  assert.deepEqual(new HybridQuery(engines).search({
    text: 'apple', vector: [0, 0], graph: { start: 'user', hops: 2 },
  }), []);
});

test('empty, missing, single-source, zero-limit, and disabled-source queries behave predictably', () => {
  const engines = fixture();
  const hybrid = new HybridQuery(engines);
  assert.deepEqual(hybrid.search({}), []);
  assert.deepEqual(hybrid.search({ text: '', vector: [0, 0], limit: 0 }), []);
  assert.deepEqual(hybrid.search({ text: 'no such tokens', vector: [0, 0], candidateLimit: 0 }), []);
  assert.deepEqual(new Set(ids(hybrid.search({ text: 'red', limit: 100 }))), new Set(['a', 'b', 'c', 'e']));
  assert.deepEqual(ids(hybrid.search({ vector: [0, 0], limit: 2 })), ['a', 'b']);
  assert.deepEqual(hybrid.search({ text: 'red', textWeight: 0 }), []);
  assert.deepEqual(new HybridQuery({ bm25: engines.bm25 }).search({ text: 'red', limit: 2 }).map((entry) => entry.id), ['b', 'c']);
  assert.deepEqual(new HybridQuery({ vector: engines.vector }).search({ vector: [0, 0], limit: 2 }).map((entry) => entry.id), ['a', 'b']);
  const empty = new HybridQuery({ bm25: new BM25Index(), vector: new HNSWIndex({ dimension: 2 }) });
  assert.deepEqual(empty.search({ text: 'anything', vector: [0, 0] }), []);
});

test('explain trace reports exact counts, pruning ratios, and per-stage latency', () => {
  let tick = 0;
  const hybrid = new HybridQuery({ ...fixture(), clock: () => ++tick });
  const result = hybrid.query({
    text: 'apple', vector: [0, 0], candidateLimit: 3, limit: 2,
    filterMode: 'post', predicate: (metadata) => metadata.active,
    geo: { center: [0, 0], radius: 200 },
  });
  assert.deepEqual(result.trace, result.explain);
  assert.deepEqual(result.explain.stages.map((stage) => stage.name), [
    'geo-filter', 'bm25-search', 'vector-search', 'reciprocal-rank-fusion', 'post-filter', 'limit',
  ]);
  for (const stage of result.explain.stages) {
    assert.equal(stage.candidateCount, stage.outputCount);
    assert.equal(stage.prunedCount, Math.max(0, stage.inputCount - stage.outputCount));
    assert.equal(stage.pruningRatio, stage.inputCount === 0 ? 0 : stage.prunedCount / stage.inputCount);
    assert.equal(stage.latencyMs, 1);
  }
  assert.equal(result.explain.totalLatencyMs, result.explain.stages.length);
  assert.equal(result.explain.totalLatencyMs, result.explain.stages.reduce((sum, stage) => sum + stage.latencyMs, 0));
  assert.ok(result.explain.wallLatencyMs >= result.explain.totalLatencyMs);
  assert.equal(result.explain.candidateCounts.returned, result.results.length);
  assert.equal(result.explain.candidateCounts.geo, 3);
  assert.equal(result.explain.stages.at(-1).inputCount >= result.results.length, true);
});

test('invalid requests and unsupported filters fail with explicit errors', () => {
  const engines = fixture();
  const hybrid = new HybridQuery(engines);
  assert.throws(() => new HybridQuery(null), TypeError);
  assert.throws(() => new HybridQuery({ bm25: {} }), /search/);
  assert.throws(() => new HybridQuery({ candidateLimit: -1 }), RangeError);
  assert.throws(() => hybrid.query({ limit: -1 }), RangeError);
  assert.throws(() => hybrid.query({ candidateLimit: 1.5 }), RangeError);
  assert.throws(() => hybrid.query({ text: 42 }), /text query/);
  assert.throws(() => hybrid.query({ vector: [0] }), /dimension/);
  assert.throws(() => hybrid.query({ text: 'a', predicate: true }), /predicate/);
  assert.throws(() => hybrid.query({ text: 'a', filterMode: 'sideways' }), RangeError);
  assert.throws(() => hybrid.query({ text: 'a', geo: { type: 'polygon' } }), /unsupported geo/);
  assert.throws(() => hybrid.query({ text: 'a', geo: { center: [0, 0], radius: -1 } }), RangeError);
  assert.throws(() => hybrid.query({ text: 'a', graph: { start: 'user', direction: 'random' } }), RangeError);
  assert.throws(() => expandGraph(socialGraph(), 'user', { edgeLabels: [1] }), TypeError);
});
