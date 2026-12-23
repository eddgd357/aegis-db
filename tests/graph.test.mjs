import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DuplicateVertexError,
  GraphCorruptionError,
  GraphStore,
  GraphStoreError,
  VertexNotFoundError,
} from '../src/graph/graph-store.mjs';
import {
  GraphCycleError,
  bfs,
  bidirectionalBFS,
  connectedComponents,
  dfs,
  dijkstra,
  kHop,
  kHopDistances,
  pageRank,
  stronglyConnectedComponents,
  topologicalSort,
} from '../src/graph/algorithms.mjs';
import {
  PatternQuery,
  executePattern,
  parsePatternQuery,
} from '../src/graph/pattern-query.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-graph-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function socialGraph() {
  const graph = new GraphStore();
  graph.addVertex('alice', ['User', 'Admin'], { name: 'Alice', age: 34 });
  graph.addVertex('bob', 'User', { name: 'Bob', age: 29 });
  graph.addVertex('carol', 'User', { name: 'Carol', age: 31 });
  graph.addVertex('dave', 'User', { name: 'Dave', age: 20 });
  graph.addVertex('acme', 'Company', { name: 'Acme' });
  graph.addEdge('ab', 'alice', 'bob', 'FOLLOWS', { since: 2020, weight: 1 });
  graph.addEdge('bc', 'bob', 'carol', 'FOLLOWS', { since: 2021, weight: 2 });
  graph.addEdge('ac', 'alice', 'carol', 'FOLLOWS', { since: 2022, weight: 4 });
  graph.addEdge('aa', 'alice', 'acme', 'WORKS_AT', { since: 2019 });
  graph.addEdge('friends', 'bob', 'dave', 'FRIEND', { weight: 3 }, { directed: false });
  return graph;
}

test('GraphStore maintains vertex/edge labels and directed and undirected adjacency', () => {
  const graph = socialGraph();
  assert.equal(graph.vertexCount, 5);
  assert.equal(graph.edgeCount, 5);
  assert.deepEqual(graph.getVertex('alice'), {
    id: 'alice', labels: ['User', 'Admin'], properties: { name: 'Alice', age: 34 },
  });
  assert.deepEqual(graph.verticesByLabel('User'), ['alice', 'bob', 'carol', 'dave']);
  assert.deepEqual(graph.edgesByLabel('FOLLOWS'), ['ab', 'bc', 'ac']);
  assert.deepEqual(graph.outEdges('alice').map((edge) => edge.id), ['ab', 'ac', 'aa']);
  assert.deepEqual(graph.inEdges('carol').map((edge) => edge.id), ['bc', 'ac']);
  assert.deepEqual(graph.outNeighbors('bob'), ['carol', 'dave']);
  assert.deepEqual(graph.inNeighbors('dave'), ['bob']);
  assert.deepEqual(graph.neighbors('dave'), ['bob']);
  assert.equal(graph.getEdge('friends').directed, false);
  assert.equal(graph.getEdge('ab').source, 'alice');
  assert.equal(graph.getEdge('ab').from, 'alice');
  assert.equal(graph.getEdge('ab').target, 'bob');
  assert.equal(graph.getEdge('ab').to, 'bob');

  const copy = graph.getVertex('alice');
  copy.properties.name = 'mutated outside';
  copy.labels.length = 0;
  assert.equal(graph.getVertex('alice').properties.name, 'Alice');
  assert.deepEqual(graph.getVertex('alice').labels, ['User', 'Admin']);

  graph.updateVertex('bob', { labels: ['User', 'Moderator'], properties: { active: true } });
  assert.deepEqual(graph.verticesByLabel('Moderator'), ['bob']);
  assert.deepEqual(graph.getVertex('bob').properties, { name: 'Bob', age: 29, active: true });
  graph.setVertexProperties('bob', { replaced: true });
  assert.deepEqual(graph.getVertex('bob').properties, { replaced: true });
  graph.updateEdge('ab', { weight: 7 });
  assert.equal(graph.getEdge('ab').properties.weight, 7);

  assert.equal(graph.deleteVertex('bob'), true);
  assert.equal(graph.hasVertex('bob'), false);
  assert.equal(graph.hasEdge('ab'), false);
  assert.equal(graph.hasEdge('bc'), false);
  assert.equal(graph.hasEdge('friends'), false);
  assert.deepEqual(graph.outEdges('alice').map((edge) => edge.id), ['ac', 'aa']);
  assert.deepEqual(graph.inEdges('dave'), []);
  assert.equal(graph.deleteVertex('bob'), false);
  assert.throws(() => graph.addVertex('alice'), DuplicateVertexError);
  assert.throws(() => graph.addEdge('bad', 'alice', 'missing', 'X'), VertexNotFoundError);
  assert.throws(() => graph.addVertex('cycle', [], { value: Number.NaN }), TypeError);
});

test('GraphStore batches are atomic and preserve counters, labels, and adjacency on rollback', () => {
  const graph = socialGraph();
  const results = graph.batch([
    { type: 'addVertex', id: 'erin', labels: ['User'], properties: { name: 'Erin' } },
    { type: 'addVertex', id: 'frank', labels: 'User', properties: { name: 'Frank' } },
    { type: 'addEdge', id: 'ef', source: 'erin', target: 'frank', label: 'FOLLOWS' },
    { type: 'updateVertex', id: 'alice', properties: { active: true } },
    { type: 'deleteEdge', id: 'ac' },
  ]);
  assert.equal(results.length, 5);
  assert.equal(graph.getEdge('ef').source, 'erin');
  assert.equal(graph.getVertex('alice').properties.active, true);
  assert.equal(graph.hasEdge('ac'), false);

  const committed = graph.toJSON();
  assert.throws(() => graph.batch([
    { type: 'addVertex', id: 'grace', labels: ['User'] },
    { type: 'addEdge', id: 'temporary', source: 'alice', target: 'grace', label: 'FOLLOWS' },
    { type: 'deleteVertex', id: 'not-there', required: true },
  ]), VertexNotFoundError);
  assert.deepEqual(graph.toJSON(), committed);
  assert.equal(graph.hasVertex('grace'), false);
  assert.equal(graph.hasEdge('temporary'), false);
  assert.deepEqual(graph.verticesByLabel('User'), ['alice', 'bob', 'carol', 'dave', 'erin', 'frank']);

  assert.throws(() => graph.transaction(() => {
    graph.deleteVertex('acme');
    throw new Error('abort');
  }), /abort/u);
  assert.deepEqual(graph.toJSON(), committed);
});

test('GraphStore batch rollback restores the generated edge ID sequence', () => {
  const graph = new GraphStore();
  for (const id of ['a', 'b', 'c']) graph.addVertex(id);
  assert.equal(graph.connect('a', 'b', 'E').id, 'e1');
  const committed = graph.toJSON();
  assert.throws(() => graph.batch([
    { type: 'addEdge', source: 'b', target: 'c', label: 'E' },
    { type: 'addEdge', source: 'c', target: 'missing', label: 'E' },
  ]), VertexNotFoundError);
  assert.deepEqual(graph.toJSON(), committed);
  assert.equal(graph.connect('b', 'c', 'E').id, 'e2');
  assert.deepEqual(graph.outNeighbors('b'), ['c']);
});

test('GraphStore direct updates validate completely before changing records or indexes', () => {
  const graph = socialGraph();
  const committed = graph.toJSON();
  assert.throws(() => graph.updateVertex('alice', {
    labels: ['User', 'Changed'],
    properties: { invalid: Number.NaN },
  }), TypeError);
  assert.deepEqual(graph.toJSON(), committed);
  assert.equal(graph.verticesByLabel('Changed').length, 0);
  assert.deepEqual(graph.verticesByLabel('Admin'), ['alice']);

  assert.throws(() => graph.updateVertex('alice', {
    labels: ['Changed'],
    properties: { active: true },
  }, { merge: 'invalid' }), TypeError);
  assert.deepEqual(graph.toJSON(), committed);

  assert.throws(() => graph.updateEdge('ab', {
    label: 'CHANGED',
    properties: { invalid: Number.POSITIVE_INFINITY },
  }), TypeError);
  assert.deepEqual(graph.toJSON(), committed);
  assert.equal(graph.edgesByLabel('CHANGED').length, 0);
  assert.deepEqual(graph.edgesByLabel('FOLLOWS'), ['ab', 'bc', 'ac']);

  assert.throws(() => graph.updateEdge('ab', {
    label: 'CHANGED',
    properties: { weight: 8 },
  }, []), TypeError);
  assert.deepEqual(graph.toJSON(), committed);
});

test('GraphStore JSON and CRC32C-checked binary persistence round trip atomically', async (t) => {
  const directory = await temporaryDirectory(t);
  const jsonPath = join(directory, 'graph.json');
  const binaryPath = join(directory, 'graph.bin');
  const graph = socialGraph();
  graph.addVertex(0, ['Numeric'], { nested: [null, true, { unicode: '世界🙂' }] });
  graph.connect('alice', 0, 'NUMERIC', { weight: 2.5 }, { directed: false });

  const json = graph.serializeJSON();
  assert.deepEqual(GraphStore.fromJSON(json).toJSON(), graph.toJSON());
  assert.deepEqual(GraphStore.fromBinary(graph.toBinary()).toJSON(), graph.toJSON());
  await graph.save(jsonPath);
  await graph.save(binaryPath, { format: 'binary' });
  assert.deepEqual((await GraphStore.load(jsonPath)).toJSON(), graph.toJSON());
  assert.deepEqual((await GraphStore.open(binaryPath)).toJSON(), graph.toJSON());

  const damaged = graph.toBinary();
  damaged[damaged.length - 1] ^= 0x80;
  assert.throws(() => GraphStore.fromBinary(damaged), GraphCorruptionError);
  assert.throws(() => GraphStore.fromJSON({ version: 1, vertices: [], edges: [{ id: 'x' }] }), GraphCorruptionError);

  const previous = graph.toJSON();
  assert.throws(() => graph.batch([
    { type: 'addVertex', id: 'temporary' },
    { type: 'addEdge', id: 'x', source: 'temporary', target: 'absent', label: 'X' },
  ]), VertexNotFoundError);
  assert.deepEqual(graph.toJSON(), previous);
});

function traversalGraph() {
  const graph = new GraphStore();
  for (const id of ['a', 'b', 'c', 'd', 'e', 'isolated']) graph.addVertex(id);
  graph.addEdge('ab', 'a', 'b', 'E');
  graph.addEdge('ac', 'a', 'c', 'E');
  graph.addEdge('bd', 'b', 'd', 'E');
  graph.addEdge('cd', 'c', 'd', 'E');
  graph.addEdge('de', 'd', 'e', 'E');
  return graph;
}

test('BFS and DFS honor directed order, depth bounds, reverse adjacency, and undirected edges', () => {
  const graph = traversalGraph();
  assert.deepEqual(bfs(graph, 'a'), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(dfs(graph, 'a'), ['a', 'b', 'd', 'e', 'c']);
  assert.deepEqual(bfs(graph, 'a', { maxDepth: 1 }), ['a', 'b', 'c']);
  assert.deepEqual(bfs(graph, 'd', { direction: 'in' }), ['d', 'b', 'c', 'a']);
  assert.deepEqual(dfs(graph, 'a', { maxDepth: 0 }), ['a']);
  assert.deepEqual(bfs(graph, 'isolated'), ['isolated']);
  graph.addEdge('undirected', 'e', 'isolated', 'E', {}, { directed: false });
  assert.deepEqual(bfs(graph, 'isolated'), ['isolated', 'e']);
  assert.deepEqual(bfs(graph, 'isolated', { direction: 'both' }), ['isolated', 'e', 'd', 'b', 'c', 'a']);
  assert.deepEqual(kHop(graph, 'a', 1), ['b', 'c']);
  assert.deepEqual(kHop(graph, 'a', 2), ['b', 'c', 'd']);
  assert.deepEqual(kHop(graph, 'a', 2, { exact: true }), ['d']);
  assert.deepEqual(kHop(graph, 'a', 0, { includeStart: true }), ['a']);
  assert.deepEqual([...kHopDistances(graph, 'a', 2)], [['a', 0], ['b', 1], ['c', 1], ['d', 2]]);
  assert.throws(() => bfs(graph, 'missing'), VertexNotFoundError);
  assert.throws(() => kHop(graph, 'a', -1), RangeError);
});

test('DFS keeps parent depths consistent when paths converge and enforces depth bounds', () => {
  const graph = new GraphStore();
  for (const id of ['s', 'a', 'b', 'c']) graph.addVertex(id);
  graph.addEdge('sa', 's', 'a', 'E');
  graph.addEdge('sb', 's', 'b', 'E');
  graph.addEdge('ab', 'a', 'b', 'E');
  graph.addEdge('bc', 'b', 'c', 'E');

  const boundedVisits = [];
  assert.deepEqual(dfs(graph, 's', {
    maxDepth: 2,
    visit: (id, depth, parent) => boundedVisits.push({ id, depth, parent }),
  }), ['s', 'a', 'b']);
  assert.deepEqual(boundedVisits, [
    { id: 's', depth: 0, parent: null },
    { id: 'a', depth: 1, parent: 's' },
    { id: 'b', depth: 2, parent: 'a' },
  ]);

  const visits = [];
  assert.deepEqual(dfs(graph, 's', {
    visit: (id, depth, parent) => visits.push({ id, depth, parent }),
  }), ['s', 'a', 'b', 'c']);
  assert.deepEqual(visits.at(-1), { id: 'c', depth: 3, parent: 'b' });
  for (const visit of visits.slice(1)) {
    const parent = visits.find((candidate) => candidate.id === visit.parent);
    assert.equal(visit.depth, parent.depth + 1);
  }
});

test('Dijkstra computes weighted shortest paths and rejects negative weights', () => {
  const graph = new GraphStore();
  for (const id of ['s', 't', 'x', 'y', 'z']) graph.addVertex(id);
  const rows = [
    ['st', 's', 't', 10], ['sy', 's', 'y', 5], ['tx', 't', 'x', 1],
    ['ty', 't', 'y', 2], ['yt', 'y', 't', 3], ['yx', 'y', 'x', 9],
    ['yz', 'y', 'z', 2], ['zs', 'z', 's', 7], ['zx', 'z', 'x', 6],
    ['xz', 'x', 'z', 4],
  ];
  for (const [id, source, target, weight] of rows) graph.addEdge(id, source, target, 'E', { weight });
  const shortest = dijkstra(graph, 's', 'x');
  assert.equal(shortest.distance, 9);
  assert.deepEqual(shortest.path, ['s', 'y', 't', 'x']);
  assert.equal(shortest.distances.get('z'), 7);
  assert.equal(shortest.distances.get('s'), 0);
  assert.deepEqual(shortest.getPath('z'), ['s', 'y', 'z']);
  assert.equal(dijkstra(graph, 'x', 's').distance, 11);
  graph.addVertex('unreachable');
  assert.equal(dijkstra(graph, 'x', 'unreachable').distance, Number.POSITIVE_INFINITY);
  assert.equal(dijkstra(graph, 'x', 'unreachable').path, null);
  assert.equal(dijkstra(graph, 's', 's').distance, 0);

  graph.addEdge('negative', 'x', 'y', 'E', { weight: -1 });
  assert.throws(() => dijkstra(graph, 's'), RangeError);
  assert.deepEqual(dijkstra(graph, 's', 'x', { weight: () => 1 }).path, ['s', 't', 'x']);
});

test('bidirectional BFS returns a shortest unweighted path in both graph kinds', () => {
  const graph = traversalGraph();
  assert.deepEqual(bidirectionalBFS(graph, 'a', 'e'), ['a', 'b', 'd', 'e']);
  assert.deepEqual(bidirectionalBFS(graph, 'a', 'a'), ['a']);
  assert.equal(bidirectionalBFS(graph, 'e', 'a'), null);
  assert.equal(bidirectionalBFS(graph, 'a', 'isolated'), null);
  graph.addEdge('join', 'e', 'isolated', 'E', {}, { directed: false });
  assert.deepEqual(bidirectionalBFS(graph, 'a', 'isolated'), ['a', 'b', 'd', 'e', 'isolated']);
  assert.deepEqual(bidirectionalBFS(graph, 'isolated', 'a', { direction: 'both' }), ['isolated', 'e', 'd', 'b', 'a']);
});

test('connected components and Tarjan SCCs handle cycles, self loops, and isolated vertices', () => {
  const graph = new GraphStore();
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']) graph.addVertex(id);
  const pairs = [
    ['a', 'b'], ['b', 'c'], ['c', 'a'], ['c', 'd'], ['d', 'e'], ['e', 'd'],
    ['e', 'f'], ['f', 'g'], ['g', 'f'], ['g', 'h'], ['h', 'h'],
  ];
  pairs.forEach(([source, target], index) => graph.addEdge(`e${index}`, source, target, 'E'));
  assert.deepEqual(connectedComponents(graph).map((component) => [...component].sort()), [
    ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], ['i'],
  ]);
  assert.deepEqual(stronglyConnectedComponents(graph).map((component) => [...component].sort()).sort((a, b) => a[0].localeCompare(b[0])), [
    ['a', 'b', 'c'], ['d', 'e'], ['f', 'g'], ['h'], ['i'],
  ]);
  assert.deepEqual(connectedComponents(new GraphStore()), []);
  assert.deepEqual(stronglyConnectedComponents(new GraphStore()), []);
});

test('topological sort produces a valid DAG order and reports an actual cycle', () => {
  const graph = traversalGraph();
  const order = topologicalSort(graph);
  assert.equal(order.length, graph.vertexCount);
  const position = new Map(order.map((id, index) => [id, index]));
  for (const edge of graph.getEdges()) {
    assert.ok(position.get(edge.source) < position.get(edge.target));
  }
  graph.addEdge('cycle', 'e', 'b', 'E');
  assert.throws(() => topologicalSort(graph), (error) => {
    assert.ok(error instanceof GraphCycleError);
    assert.ok(error.cycle.length >= 4);
    assert.equal(error.cycle[0], error.cycle.at(-1));
    for (let index = 1; index < error.cycle.length; index += 1) {
      assert.ok(graph.outNeighbors(error.cycle[index - 1]).includes(error.cycle[index]));
    }
    return true;
  });
});

test('PageRank converges, distributes dangling rank, and normalizes on empty and cyclic graphs', () => {
  const empty = pageRank(new GraphStore());
  assert.equal(empty.size, 0);
  const ring = new GraphStore();
  for (const id of ['a', 'b', 'c', 'd']) ring.addVertex(id);
  ring.addEdge('ab', 'a', 'b', 'E');
  ring.addEdge('bc', 'b', 'c', 'E');
  ring.addEdge('ca', 'c', 'a', 'E');
  const ranks = pageRank(ring, { tolerance: 1e-14, maxIterations: 200 });
  assert.ok(Math.abs([...ranks.values()].reduce((sum, rank) => sum + rank, 0) - 1) < 1e-12);
  assert.ok(Math.abs(ranks.get('d') - 1 / 21) < 1e-10);
  assert.ok(Math.abs(ranks.get('a') - 20 / 63) < 1e-10);
  assert.ok(Math.abs(ranks.get('a') - ranks.get('b')) < 1e-12);
  assert.ok(Math.abs(ranks.get('b') - ranks.get('c')) < 1e-12);
  assert.ok(ranks.get('a') > ranks.get('d'));

  const cycle = new GraphStore();
  for (const id of ['x', 'y', 'z']) cycle.addVertex(id);
  cycle.addEdge('xy', 'x', 'y', 'E');
  cycle.addEdge('yx', 'y', 'x', 'E');
  cycle.addEdge('yz', 'y', 'z', 'E');
  cycle.addEdge('zy', 'z', 'y', 'E');
  const converged = pageRank(cycle, { dampingFactor: 0.85, tolerance: 1e-13 });
  assert.ok(Math.abs([...converged.values()].reduce((sum, rank) => sum + rank, 0) - 1) < 1e-12);
  assert.ok(converged.get('y') > converged.get('x'));
  assert.ok(converged.get('y') > converged.get('z'));
  assert.throws(() => pageRank(cycle, { maxIterations: 0 }), RangeError);
  assert.throws(() => pageRank(cycle, { dampingFactor: 1 }), RangeError);
});

/** @param {number} seed */
function randomGenerator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test('seeded random directed graphs agree with Bellman-Ford and ordinary BFS oracles', () => {
  const random = randomGenerator(0x6a09e667);
  for (let round = 0; round < 12; round += 1) {
    const graph = new GraphStore();
    const count = 18;
    for (let id = 0; id < count; id += 1) graph.addVertex(id);
    const edges = [];
    for (let id = 0; id < 65; id += 1) {
      const source = Math.floor(random() * count);
      const target = Math.floor(random() * count);
      const weight = 1 + Math.floor(random() * 20);
      graph.addEdge(id, source, target, 'E', { weight });
      edges.push({ source, target, weight });
    }
    for (let source = 0; source < count; source += 3) {
      const expected = new Map(Array.from({ length: count }, (_, id) => [id, Number.POSITIVE_INFINITY]));
      expected.set(source, 0);
      for (let pass = 1; pass < count; pass += 1) {
        let changed = false;
        for (const edge of edges) {
          const candidate = expected.get(edge.source) + edge.weight;
          if (candidate < expected.get(edge.target)) {
            expected.set(edge.target, candidate);
            changed = true;
          }
        }
        if (!changed) break;
      }
      const actual = dijkstra(graph, source);
      for (let target = 0; target < count; target += 1) {
        assert.equal(actual.distances.get(target), expected.get(target), `round ${round}: ${source} -> ${target}`);
        if (expected.get(target) === 0 && source !== target) {
          assert.ok(actual.getPath(target).length > 1);
        }
      }

      const distance = new Map([[source, 0]]);
      const queue = [source];
      for (let head = 0; head < queue.length; head += 1) {
        const id = queue[head];
        for (const edge of edges) {
          if (edge.source !== id || distance.has(edge.target)) continue;
          distance.set(edge.target, distance.get(id) + 1);
          queue.push(edge.target);
        }
      }
      for (let target = 0; target < count; target += 5) {
        const path = bidirectionalBFS(graph, source, target);
        if (!distance.has(target)) assert.equal(path, null);
        else {
          assert.equal(path.length - 1, distance.get(target));
          assert.equal(path[0], source);
          assert.equal(path.at(-1), target);
        }
      }
    }
  }
});

test('seeded mixed graphs agree with independent BFS and mutual-reachability oracles', () => {
  const random = randomGenerator(0xbb67ae85);
  const normalizeComponents = (components) => components
    .map((component) => [...component].sort((left, right) => left - right))
    .sort((left, right) => left[0] - right[0]);
  const reachable = (edges, count, start, direction) => {
    const distances = new Map([[start, 0]]);
    const queue = [start];
    for (let head = 0; head < queue.length; head += 1) {
      const id = queue[head];
      for (const edge of edges) {
        const next = [];
        if (!edge.directed || direction === 'both') {
          if (edge.source === id) next.push(edge.target);
          if (edge.target === id) next.push(edge.source);
        } else if (direction === 'out' && edge.source === id) next.push(edge.target);
        else if (direction === 'in' && edge.target === id) next.push(edge.source);
        for (const neighbor of next) {
          if (distances.has(neighbor)) continue;
          distances.set(neighbor, distances.get(id) + 1);
          queue.push(neighbor);
        }
      }
    }
    return distances;
  };

  for (let round = 0; round < 32; round += 1) {
    const graph = new GraphStore();
    const count = 12;
    for (let id = 0; id < count; id += 1) graph.addVertex(id);
    const edges = [];
    for (let id = 0; id < 36; id += 1) {
      const source = Math.floor(random() * count);
      const target = Math.floor(random() * count);
      const directed = random() < 0.75;
      graph.addEdge(id, source, target, 'E', {}, { directed });
      edges.push({ source, target, directed });
    }

    for (const direction of ['out', 'in', 'both']) {
      for (let source = 0; source < count; source += 3) {
        const expected = reachable(edges, count, source, direction);
        for (let target = 0; target < count; target += 4) {
          const path = bidirectionalBFS(graph, source, target, { direction });
          const message = `round ${round}: ${direction} ${source} -> ${target}`;
          if (!expected.has(target)) {
            assert.equal(path, null, message);
            continue;
          }
          assert.ok(path !== null, message);
          assert.equal(path.length - 1, expected.get(target), message);
          assert.equal(path[0], source, message);
          assert.equal(path.at(-1), target, message);
          for (let index = 1; index < path.length; index += 1) {
            assert.ok(graph.neighbors(path[index - 1], direction).includes(path[index]), message);
          }
        }
      }
    }

    const reachability = Array.from(
      { length: count },
      (_, source) => reachable(edges, count, source, 'out'),
    );
    const assigned = new Set();
    const expectedComponents = [];
    for (let id = 0; id < count; id += 1) {
      if (assigned.has(id)) continue;
      const component = [];
      for (let other = 0; other < count; other += 1) {
        if (!assigned.has(other) && reachability[id].has(other) && reachability[other].has(id)) {
          assigned.add(other);
          component.push(other);
        }
      }
      expectedComponents.push(component);
    }
    assert.deepEqual(
      normalizeComponents(stronglyConnectedComponents(graph)),
      normalizeComponents(expectedComponents),
      `SCC round ${round}`,
    );
  }
});

test('pattern matcher filters labeled directed edges and evaluates parameterized WHERE expressions', () => {
  const graph = socialGraph();
  const rows = executePattern(graph, `
    MATCH (a:User)-[r:FOLLOWS]->(b:User)
    WHERE a.age >= $minimum AND b.age < 32
    RETURN a.name AS follower, b.name AS followee, r.since AS since
    ORDER BY r.since DESC
  `, { minimum: 30 });
  assert.deepEqual(rows, [
    { follower: 'Alice', followee: 'Carol', since: 2022 },
    { follower: 'Alice', followee: 'Bob', since: 2020 },
  ]);
  assert.deepEqual(executePattern(graph, `
    MATCH (a:Admin {name: 'Alice'})-[:FOLLOWS]->(b:User)
    WHERE b.name STARTS WITH 'B' OR b.name ENDS WITH 'rol'
    RETURN b.name AS name ORDER BY name ASC
  `), [{ name: 'Bob' }, { name: 'Carol' }]);
  assert.deepEqual(executePattern(graph, `
    MATCH (a:User)-[r:FOLLOWS]->(b:User)
    WHERE r.weight IN [1, 4] AND NOT (a.name CONTAINS 'ob')
    RETURN a.id AS source, b.id AS target ORDER BY r.weight
  `), [{ source: 'alice', target: 'bob' }, { source: 'alice', target: 'carol' }]);
  assert.deepEqual(executePattern(graph, `
    MATCH (a:User)-[:FOLLOWS]->(b:User)
    WHERE a.missing IS NULL AND b.missing IS NOT NULL
    RETURN a.id
  `), []);
});

test('pattern matcher handles reverse, undirected, chained, repeated-variable, and anonymous patterns', () => {
  const graph = socialGraph();
  assert.deepEqual(executePattern(graph, `
    MATCH (a:User)<-[r:FOLLOWS]-(b:User)
    WHERE a.id = 'carol' RETURN b.id AS id ORDER BY id
  `), [{ id: 'alice' }, { id: 'bob' }]);
  assert.deepEqual(executePattern(graph, `
    MATCH (a:User)-[r:FRIEND]-(b:User)
    WHERE a.name = 'Bob' RETURN b.name AS friend, r.weight AS weight
  `), [{ friend: 'Dave', weight: 3 }]);
  assert.deepEqual(executePattern(graph, `
    MATCH (a)-[first:FOLLOWS]->(b)-[second:FOLLOWS]->(c)
    RETURN a.id AS a, b.id AS b, c.id AS c, first.id AS first, second.id AS second
  `), [{ a: 'alice', b: 'bob', c: 'carol', first: 'ab', second: 'bc' }]);
  assert.deepEqual(executePattern(graph, `
    MATCH (a:User)-[:FOLLOWS]->(b:User), (a)-[:WORKS_AT]->(company:Company)
    RETURN a.name AS employee, b.name AS follows, company.name AS company
    ORDER BY follows DESC
  `), [
    { employee: 'Alice', follows: 'Carol', company: 'Acme' },
    { employee: 'Alice', follows: 'Bob', company: 'Acme' },
  ]);
  assert.deepEqual(executePattern(graph, `
    MATCH (:Company)<-[:WORKS_AT]-(employee) RETURN employee.name AS name
  `), [{ name: 'Alice' }]);
});

test('pattern matcher returns graph records, DISTINCT, aliases, SKIP, and LIMIT deterministically', () => {
  const graph = new GraphStore();
  graph.addVertex('a', 'User', { name: 'Alice', rank: 2 });
  graph.addVertex('b', 'User', { name: 'Bob', rank: 1 });
  graph.addEdge('one', 'a', 'b', 'FOLLOWS', { weight: 1 });
  graph.addEdge('two', 'a', 'b', 'FOLLOWS', { weight: 2 });
  assert.deepEqual(executePattern(graph, `
    MATCH (a:User)-[r:FOLLOWS]->(b:User)
    RETURN DISTINCT b.name AS name
  `), [{ name: 'Bob' }]);
  const full = executePattern(graph, `MATCH (a)-[r]->(b) RETURN a, r, b ORDER BY r.weight DESC LIMIT 1`);
  assert.equal(full.length, 1);
  assert.equal(full[0].a.id, 'a');
  assert.equal(full[0].r.id, 'two');
  assert.equal(full[0].b.properties.name, 'Bob');
  assert.deepEqual(executePattern(graph, `
    MATCH (a)-[r]->(b) RETURN r.weight AS weight ORDER BY weight ASC SKIP 1 LIMIT 1
  `), [{ weight: 2 }]);
  assert.deepEqual(executePattern(graph, `
    MATCH (a)-[r]->(b) RETURN a.id AS source, b.id AS target ORDER BY r.weight ASC LIMIT $limit
  `, { limit: 1 }), [{ source: 'a', target: 'b' }]);
  assert.deepEqual(executePattern(graph, `
    MATCH (a)-[r:FOLLOWS|LIKES]->(b) RETURN type(r) AS type, labels(a) AS labels LIMIT 1
  `), [{ type: 'FOLLOWS', labels: ['User'] }]);
  const query = new PatternQuery(graph);
  assert.deepEqual(query.execute('MATCH (a:User) RETURN count(a) AS count'), [{ count: 2 }]);
});

test('pattern parser rejects malformed queries and unknown variables with explicit errors', () => {
  const graph = socialGraph();
  assert.equal(parsePatternQuery('MATCH (a) RETURN a').type, 'match');
  for (const query of [
    '',
    'MATCH (a RETURN a',
    'MATCH (a)-[r:FOLLOWS](b) RETURN a',
    'MATCH (a) WHERE RETURN a',
    'MATCH (a) RETURN',
    'MATCH (a) RETURN a ORDER BY',
    'MATCH (a) RETURN a LIMIT -1',
  ]) {
    assert.throws(() => executePattern(graph, query), SyntaxError, query);
  }
  assert.throws(() => executePattern(graph, 'MATCH (a) RETURN missing.name'), GraphStoreError);
  assert.throws(() => executePattern(graph, 'MATCH (a) WHERE a.age > $required RETURN a'), GraphStoreError);
  assert.throws(() => executePattern(graph, 'MATCH (a) RETURN nope(a)'), GraphStoreError);
});
