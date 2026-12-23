import { VertexNotFoundError } from './graph-store.mjs';

/** @typedef {import('./graph-store.mjs').VertexId} VertexId */
/** @typedef {import('./graph-store.mjs').EdgeId} EdgeId */
/** @typedef {import('./graph-store.mjs').GraphStore} GraphStore */
/** @typedef {{ direction?: 'out' | 'in' | 'both', maxDepth?: number,
 *   visit?: (id: VertexId, depth: number, parent: VertexId | null) => void }} TraversalOptions */

export class GraphAlgorithmError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class GraphCycleError extends GraphAlgorithmError {
  /** @param {VertexId[]} cycle */
  constructor(cycle) {
    super(`Graph contains a cycle: ${cycle.map(String).join(' -> ')}`);
    this.cycle = [...cycle];
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is object} */
function assertOptions(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {GraphStore} graph @returns {VertexId[]} */
function vertexIds(graph) {
  if (graph?.vertices instanceof Map) return [...graph.vertices.keys()];
  if (typeof graph?.vertexIds === 'function') return graph.vertexIds();
  throw new TypeError('graph must be a GraphStore');
}

/** @param {GraphStore} graph @param {VertexId} id */
function requireVertex(graph, id) {
  if (typeof graph.hasVertex !== 'function' || !graph.hasVertex(id)) throw new VertexNotFoundError(id);
}

/** @param {string} direction */
function validateDirection(direction) {
  if (!['out', 'in', 'both'].includes(direction)) {
    throw new RangeError('direction must be out, in, or both');
  }
}

/** @param {GraphStore} graph @param {VertexId} id @param {'out' | 'in' | 'both'} direction
 * @returns {Array<{ id: VertexId, edge: import('./graph-store.mjs').Edge }>} */
function adjacent(graph, id, direction) {
  const edges = direction === 'out' ? graph.outEdges(id)
    : direction === 'in' ? graph.inEdges(id)
      : [...graph.outEdges(id), ...graph.inEdges(id)];
  const seenEdges = new Set();
  const seenVertices = new Set();
  const result = [];
  for (const edge of edges) {
    if (seenEdges.has(edge.id)) continue;
    seenEdges.add(edge.id);
    const neighbor = edge.source === id ? edge.target : edge.source;
    if (seenVertices.has(neighbor)) continue;
    seenVertices.add(neighbor);
    result.push({ id: neighbor, edge });
  }
  return result;
}

/** @param {TraversalOptions | ((id: VertexId, depth: number, parent: VertexId | null) => void)} options */
function traversalOptions(options) {
  if (typeof options === 'function') return { direction: 'out', maxDepth: Number.POSITIVE_INFINITY, visit: options };
  assertOptions(options, 'traversal options');
  const direction = options.direction ?? 'out';
  validateDirection(direction);
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  if (maxDepth !== Number.POSITIVE_INFINITY && (!Number.isSafeInteger(maxDepth) || maxDepth < 0)) {
    throw new RangeError('maxDepth must be a non-negative safe integer or Infinity');
  }
  if (options.visit !== undefined && typeof options.visit !== 'function') {
    throw new TypeError('visit must be a function');
  }
  return { direction, maxDepth, visit: options.visit };
}

/**
 * Visits each reachable vertex once in breadth-first order.
 * @param {GraphStore} graph @param {VertexId} start @param {TraversalOptions | Function} [options={}]
 * @returns {VertexId[]}
 */
export function bfs(graph, start, options = {}) {
  requireVertex(graph, start);
  const { direction, maxDepth, visit } = traversalOptions(options);
  const depths = new Map([[start, 0]]);
  const parents = new Map([[start, null]]);
  const queue = [start];
  const result = [];
  for (let head = 0; head < queue.length; head += 1) {
    const id = queue[head];
    const depth = depths.get(id);
    result.push(id);
    visit?.(id, depth, parents.get(id));
    if (depth >= maxDepth) continue;
    for (const neighbor of adjacent(graph, id, direction)) {
      if (depths.has(neighbor.id)) continue;
      depths.set(neighbor.id, depth + 1);
      parents.set(neighbor.id, id);
      queue.push(neighbor.id);
    }
  }
  return result;
}

/**
 * Visits each reachable vertex once in depth-first preorder.
 * @param {GraphStore} graph @param {VertexId} start @param {TraversalOptions | Function} [options={}]
 * @returns {VertexId[]}
 */
export function dfs(graph, start, options = {}) {
  requireVertex(graph, start);
  const { direction, maxDepth, visit } = traversalOptions(options);
  const visited = new Set();
  const stack = [{ id: start, parent: null, depth: 0 }];
  const result = [];
  while (stack.length > 0) {
    const { id, parent, depth } = stack.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    result.push(id);
    visit?.(id, depth, parent);
    if (depth >= maxDepth) continue;
    const neighbors = adjacent(graph, id, direction);
    for (let index = neighbors.length - 1; index >= 0; index -= 1) {
      const neighbor = neighbors[index].id;
      if (visited.has(neighbor)) continue;
      stack.push({ id: neighbor, parent: id, depth: depth + 1 });
    }
  }
  return result;
}

class MinHeap {
  constructor() {
    this.items = [];
    this.sequence = 0;
  }

  get size() { return this.items.length; }

  /** @param {VertexId} id @param {number} distance */
  push(id, distance) {
    const item = { id, distance, sequence: this.sequence++ };
    const items = this.items;
    items.push(item);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (MinHeap.compare(items[parent], item) <= 0) break;
      items[index] = items[parent];
      index = parent;
    }
    items[index] = item;
  }

  pop() {
    const items = this.items;
    if (items.length === 0) return undefined;
    const first = items[0];
    const last = items.pop();
    if (items.length > 0) {
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        if (left >= items.length) break;
        const right = left + 1;
        const child = right < items.length && MinHeap.compare(items[right], items[left]) < 0 ? right : left;
        if (MinHeap.compare(last, items[child]) <= 0) break;
        items[index] = items[child];
        index = child;
      }
      items[index] = last;
    }
    return first;
  }

  static compare(left, right) {
    return left.distance - right.distance || left.sequence - right.sequence;
  }
}

/**
 * Computes non-negative weighted shortest paths from one source.
 * @param {GraphStore} graph @param {VertexId} source
 * @param {VertexId | { direction?: 'out' | 'in' | 'both', weight?: string | Function,
 *   weightProperty?: string }} [targetOrOptions={}]
 * @param {{ direction?: 'out' | 'in' | 'both', weight?: string | Function,
 *   weightProperty?: string }} [maybeOptions={}]
 */
export function dijkstra(graph, source, targetOrOptions = {}, maybeOptions = {}) {
  requireVertex(graph, source);
  const hasTarget = typeof targetOrOptions === 'string' || typeof targetOrOptions === 'number';
  const target = hasTarget ? targetOrOptions : null;
  const options = hasTarget ? maybeOptions : targetOrOptions;
  assertOptions(options, 'Dijkstra options');
  if (hasTarget) requireVertex(graph, target);
  const direction = options.direction ?? 'out';
  validateDirection(direction);
  const selector = typeof options.weight === 'function' ? options.weight : null;
  if (options.weight !== undefined && selector === null && typeof options.weight !== 'string') {
    throw new TypeError('weight must be a property name or a function');
  }
  const property = options.weightProperty ?? (typeof options.weight === 'string' ? options.weight : 'weight');
  if (typeof property !== 'string') throw new TypeError('weightProperty must be a string');
  /** @type {Map<VertexId, Array<{ id: VertexId, weight: number }>>} */
  const adjacency = new Map(vertexIds(graph).map((id) => [id, []]));
  for (const edge of graph.getEdges()) {
    const rawWeight = selector === null ? edge.properties[property] ?? 1 : selector(edge);
    if (typeof rawWeight !== 'number' || !Number.isFinite(rawWeight) || rawWeight < 0) {
      throw new RangeError(`Edge ${String(edge.id)} weight must be a non-negative finite number`);
    }
    const add = (from, to) => adjacency.get(from).push({ id: to, weight: rawWeight });
    if (direction === 'out' || direction === 'both' || !edge.directed) add(edge.source, edge.target);
    if (direction === 'in' || direction === 'both' || !edge.directed) add(edge.target, edge.source);
  }

  const distances = new Map(vertexIds(graph).map((id) => [id, Number.POSITIVE_INFINITY]));
  const previous = new Map();
  const settled = new Set();
  const heap = new MinHeap();
  distances.set(source, 0);
  heap.push(source, 0);
  while (heap.size > 0) {
    const current = heap.pop();
    if (settled.has(current.id) || current.distance !== distances.get(current.id)) continue;
    settled.add(current.id);
    if (hasTarget && current.id === target) break;
    for (const neighbor of adjacency.get(current.id)) {
      if (settled.has(neighbor.id)) continue;
      const candidate = current.distance + neighbor.weight;
      if (candidate < distances.get(neighbor.id)) {
        distances.set(neighbor.id, candidate);
        previous.set(neighbor.id, current.id);
        heap.push(neighbor.id, candidate);
      }
    }
  }
  const getPath = (destination) => {
    requireVertex(graph, destination);
    if (distances.get(destination) === Number.POSITIVE_INFINITY) return null;
    const path = [destination];
    let current = destination;
    while (current !== source) {
      current = previous.get(current);
      if (current === undefined) return null;
      path.push(current);
    }
    path.reverse();
    return path;
  };
  return {
    distances,
    previous,
    distance: hasTarget ? distances.get(target) : undefined,
    path: hasTarget ? getPath(target) : null,
    getPath,
  };
}

/**
 * Finds a shortest unweighted path using two alternating BFS frontiers.
 * @param {GraphStore} graph @param {VertexId} source @param {VertexId} target
 * @param {{ direction?: 'out' | 'in' | 'both' }} [options]
 * @returns {VertexId[] | null}
 */
export function bidirectionalBFS(graph, source, target, options = {}) {
  requireVertex(graph, source);
  requireVertex(graph, target);
  assertOptions(options, 'bidirectional BFS options');
  const direction = options.direction ?? 'out';
  validateDirection(direction);
  if (source === target) return [source];
  const forwardParent = new Map([[source, null]]);
  const backwardParent = new Map([[target, null]]);
  let forward = [source];
  let backward = [target];
  while (forward.length > 0 && backward.length > 0) {
    const expandForward = forward.length <= backward.length;
    const frontier = expandForward ? forward : backward;
    const own = expandForward ? forwardParent : backwardParent;
    const other = expandForward ? backwardParent : forwardParent;
    const next = [];
    let meeting;
    for (const id of frontier) {
      const traversalDirection = direction === 'both' ? 'both' : expandForward ? direction
        : direction === 'out' ? 'in' : 'out';
      for (const neighbor of adjacent(graph, id, traversalDirection)) {
        if (own.has(neighbor.id)) continue;
        own.set(neighbor.id, id);
        if (other.has(neighbor.id)) {
          meeting = neighbor.id;
          break;
        }
        next.push(neighbor.id);
      }
      if (meeting !== undefined) break;
    }
    if (meeting !== undefined) {
      const left = [meeting];
      let current = meeting;
      while (forwardParent.get(current) !== null) {
        current = forwardParent.get(current);
        left.push(current);
      }
      left.reverse();
      const right = [];
      current = meeting;
      while (backwardParent.get(current) !== null) {
        current = backwardParent.get(current);
        right.push(current);
      }
      return [...left, ...right];
    }
    if (expandForward) forward = next;
    else backward = next;
  }
  return null;
}

/** @param {GraphStore} graph @returns {VertexId[][]} */
export function connectedComponents(graph) {
  const unseen = new Set(vertexIds(graph));
  const components = [];
  for (const start of vertexIds(graph)) {
    if (!unseen.has(start)) continue;
    unseen.delete(start);
    const component = [];
    const queue = [start];
    for (let head = 0; head < queue.length; head += 1) {
      const id = queue[head];
      component.push(id);
      for (const neighbor of adjacent(graph, id, 'both')) {
        if (!unseen.has(neighbor.id)) continue;
        unseen.delete(neighbor.id);
        queue.push(neighbor.id);
      }
    }
    components.push(component);
  }
  return components;
}

/** @param {GraphStore} graph @returns {VertexId[][]} */
export function stronglyConnectedComponents(graph) {
  let nextIndex = 0;
  const indices = new Map();
  const lowLinks = new Map();
  const stack = [];
  const onStack = new Set();
  const components = [];
  const enter = (id) => {
    const index = nextIndex++;
    indices.set(id, index);
    lowLinks.set(id, index);
    stack.push(id);
    onStack.add(id);
    return { id, neighbors: adjacent(graph, id, 'out'), next: 0 };
  };
  for (const start of vertexIds(graph)) {
    if (indices.has(start)) continue;
    const frames = [enter(start)];
    while (frames.length > 0) {
      const frame = frames.at(-1);
      if (frame.next < frame.neighbors.length) {
        const neighbor = frame.neighbors[frame.next++].id;
        if (!indices.has(neighbor)) frames.push(enter(neighbor));
        else if (onStack.has(neighbor)) {
          lowLinks.set(frame.id, Math.min(lowLinks.get(frame.id), indices.get(neighbor)));
        }
        continue;
      }
      frames.pop();
      if (frames.length > 0) {
        const parent = frames.at(-1).id;
        lowLinks.set(parent, Math.min(lowLinks.get(parent), lowLinks.get(frame.id)));
      }
      if (lowLinks.get(frame.id) !== indices.get(frame.id)) continue;
      const component = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        component.push(member);
      } while (member !== frame.id);
      components.push(component);
    }
  }
  return components;
}

/** @param {GraphStore} graph @returns {VertexId[]} @throws {GraphCycleError} */
export function topologicalSort(graph) {
  const white = 0;
  const gray = 1;
  const black = 2;
  const colors = new Map(vertexIds(graph).map((id) => [id, white]));
  const parents = new Map();
  const order = [];
  for (const start of vertexIds(graph)) {
    if (colors.get(start) !== white) continue;
    colors.set(start, gray);
    const frames = [{ id: start, edges: graph.outEdges(start), next: 0 }];
    while (frames.length > 0) {
      const frame = frames.at(-1);
      if (frame.next < frame.edges.length) {
        const edge = frame.edges[frame.next++];
        const neighbor = edge.source === frame.id ? edge.target : edge.source;
        if (colors.get(neighbor) === gray) {
          const cycle = [neighbor];
          let current = frame.id;
          while (current !== neighbor) {
            cycle.push(current);
            current = parents.get(current);
          }
          cycle.push(neighbor);
          cycle.reverse();
          throw new GraphCycleError(cycle);
        }
        if (colors.get(neighbor) === white) {
          parents.set(neighbor, frame.id);
          colors.set(neighbor, gray);
          frames.push({ id: neighbor, edges: graph.outEdges(neighbor), next: 0 });
        }
        continue;
      }
      frames.pop();
      colors.set(frame.id, black);
      order.push(frame.id);
    }
  }
  return order.reverse();
}

/**
 * Computes PageRank, including uniform redistribution of dangling-node mass.
 * @param {GraphStore} graph
 * @param {{ dampingFactor?: number, damping?: number, tolerance?: number,
 *   maxIterations?: number }} [options]
 * @returns {Map<VertexId, number>}
 */
export function pageRank(graph, options = {}) {
  assertOptions(options, 'PageRank options');
  const damping = options.dampingFactor ?? options.damping ?? 0.85;
  const tolerance = options.tolerance ?? 1e-10;
  const maxIterations = options.maxIterations ?? 100;
  if (typeof damping !== 'number' || !Number.isFinite(damping) || damping < 0 || damping >= 1) {
    throw new RangeError('dampingFactor must be a finite number in [0, 1)');
  }
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance <= 0) {
    throw new RangeError('tolerance must be a positive finite number');
  }
  if (!Number.isSafeInteger(maxIterations) || maxIterations < 1) {
    throw new RangeError('maxIterations must be a positive safe integer');
  }
  const ids = vertexIds(graph);
  const count = ids.length;
  const ranks = new Map();
  if (count === 0) return ranks;
  const outgoing = new Map(ids.map((id) => [id, []]));
  for (const edge of graph.getEdges()) {
    outgoing.get(edge.source).push(edge.target);
    if (!edge.directed) outgoing.get(edge.target).push(edge.source);
  }
  for (const id of ids) ranks.set(id, 1 / count);
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    let dangling = 0;
    for (const id of ids) if (outgoing.get(id).length === 0) dangling += ranks.get(id);
    const base = (1 - damping) / count + damping * dangling / count;
    const next = new Map(ids.map((id) => [id, base]));
    for (const id of ids) {
      const targets = outgoing.get(id);
      if (targets.length === 0) continue;
      const contribution = damping * ranks.get(id) / targets.length;
      for (const target of targets) next.set(target, next.get(target) + contribution);
    }
    let delta = 0;
    for (const id of ids) delta += Math.abs(next.get(id) - ranks.get(id));
    for (const [id, rank] of next) ranks.set(id, rank);
    if (delta <= tolerance) break;
  }
  return ranks;
}

/** @param {GraphStore} graph @param {VertexId} start @param {number} hops
 * @param {{ direction?: 'out' | 'in' | 'both' }} [options] @returns {Map<VertexId, number>} */
export function kHopDistances(graph, start, hops, options = {}) {
  requireVertex(graph, start);
  if (!Number.isSafeInteger(hops) || hops < 0) throw new RangeError('hops must be a non-negative safe integer');
  assertOptions(options, 'k-hop options');
  const direction = options.direction ?? 'out';
  validateDirection(direction);
  const distances = new Map([[start, 0]]);
  let frontier = [start];
  for (let depth = 1; depth <= hops && frontier.length > 0; depth += 1) {
    const next = [];
    for (const id of frontier) {
      for (const neighbor of adjacent(graph, id, direction)) {
        if (distances.has(neighbor.id)) continue;
        distances.set(neighbor.id, depth);
        next.push(neighbor.id);
      }
    }
    frontier = next;
  }
  return distances;
}

/** @param {GraphStore} graph @param {VertexId} start @param {number} hops
 * @param {{ direction?: 'out' | 'in' | 'both', exact?: boolean, includeStart?: boolean }} [options]
 * @returns {VertexId[]} */
export function kHop(graph, start, hops, options = {}) {
  const distances = kHopDistances(graph, start, hops, options);
  const exact = options.exact ?? false;
  const includeStart = options.includeStart ?? false;
  if (typeof exact !== 'boolean' || typeof includeStart !== 'boolean') {
    throw new TypeError('exact and includeStart must be booleans');
  }
  return [...distances].filter(([id, distance]) => (exact ? distance === hops : distance <= hops)
    && (includeStart || id !== start)).map(([id]) => id);
}

export const breadthFirstSearch = bfs;
export const depthFirstSearch = dfs;
export const shortestPath = dijkstra;
export const bidirectionalSearch = bidirectionalBFS;
export const weaklyConnectedComponents = connectedComponents;
export const tarjan = stronglyConnectedComponents;
export const tarjanSCC = stronglyConnectedComponents;
export const topologicalOrder = topologicalSort;
export const kHopNeighbors = kHop;
export const neighborhood = kHop;
