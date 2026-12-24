// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { crc32c } from '../storage/crc32.mjs';
import {
  cosineDistanceFloat32,
  dotProductDistanceFloat32,
  euclideanDistanceFloat32,
  squaredL2DistanceFloat32,
  toFloat32Array,
} from './distance.mjs';

const MAGIC = Uint8Array.of(0x41, 0x47, 0x48, 0x57);
const VERSION = 1;
const HEADER_SIZE = 72;
const CHECKSUM_SIZE = 4;
const MAX_LEVEL = 64;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

/** @typedef {import('./distance.mjs').VectorInput} VectorInput */
/** @typedef {string | number} VectorId */
/** @typedef {{ [key: string]: any }} VectorMetadata */
/** @typedef {{ id: VectorId, vector: Float32Array, metadata: VectorMetadata,
 *   deleted: boolean, level: number, neighbors: number[][] }} HNSWNode */
/** @typedef {{ index: number, distance: number }} Candidate */
/** @typedef {{ id: VectorId, distance: number, metadata: VectorMetadata }} SearchResult */
/** @typedef {{ dimension?: number, dimensions?: number, metric?: string, M?: number,
 *   efConstruction?: number, efSearch?: number, seed?: number, levelMultiplier?: number }} HNSWOptions */
/** @typedef {{ k?: number, efSearch?: number,
 *   filter?: (metadata: VectorMetadata, id: VectorId) => boolean }} SearchOptions */

export class HNSWError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class DuplicateVectorError extends HNSWError {
  /** @param {VectorId} id */
  constructor(id) {
    super(`Vector already exists: ${String(id)}`);
    this.id = id;
  }
}

export class HNSWSnapshotError extends HNSWError {}
export class HNSWChecksumError extends HNSWSnapshotError {}

const METRICS = Object.freeze({
  cosine: { code: 1, distance: cosineDistanceFloat32 },
  euclidean: { code: 2, distance: euclideanDistanceFloat32 },
  l2: { code: 2, distance: euclideanDistanceFloat32 },
  'squared-l2': { code: 3, distance: squaredL2DistanceFloat32 },
  squaredl2: { code: 3, distance: squaredL2DistanceFloat32 },
  'dot-product': { code: 4, distance: dotProductDistanceFloat32 },
  dot: { code: 4, distance: dotProductDistanceFloat32 },
  dotproduct: { code: 4, distance: dotProductDistanceFloat32 },
});
const METRIC_NAMES = Object.freeze(['cosine', 'euclidean', 'squared-l2', 'dot-product']);

/** @param {unknown} value @param {string} name @param {number} minimum @returns {number} */
function unsignedOption(value, name, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum || value > 0xffffffff) {
    throw new RangeError(`${name} must be an integer between ${minimum} and 2^32 - 1`);
  }
  return value;
}

/** @param {unknown} id */
function validateId(id) {
  if (typeof id === 'string') {
    if (id.length === 0) throw new RangeError('Vector ID must not be empty');
    return;
  }
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) {
    throw new TypeError('Vector ID must be a non-empty string or a safe integer');
  }
}

/** @param {unknown} value @param {string} name */
function assertObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {unknown} value @param {string} path @param {Set<object>} seen */
function validateJson(value, path, seen) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${path} must contain finite numbers`);
    return;
  }
  if (typeof value !== 'object') throw new TypeError(`${path} must be JSON-serializable`);
  if (seen.has(value)) throw new TypeError(`${path} must not contain cycles`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) throw new TypeError(`${path} must not contain sparse arrays`);
      validateJson(value[index], `${path}[${index}]`, seen);
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${path} must contain only plain objects and arrays`);
    }
    for (const [key, child] of Object.entries(value)) validateJson(child, `${path}.${key}`, seen);
  }
  seen.delete(value);
}

/** @param {unknown} metadata @returns {VectorMetadata} */
function cloneMetadata(metadata) {
  const value = metadata ?? {};
  assertObject(value, 'metadata');
  validateJson(value, 'metadata', new Set());
  return JSON.parse(JSON.stringify(value));
}

/** @param {VectorId} left @param {VectorId} right @returns {number} */
function compareIds(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left !== typeof right) return typeof left === 'number' ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** @param {Candidate} left @param {Candidate} right @param {HNSWNode[]} nodes */
function compareCandidates(left, right, nodes) {
  return left.distance - right.distance
    || compareIds(nodes[left.index].id, nodes[right.index].id)
    || left.index - right.index;
}

/** @template T @param {T[]} heap @param {T} value @param {(left: T, right: T) => number} compare */
function heapPush(heap, value, compare) {
  let position = heap.length;
  heap.push(value);
  while (position > 0) {
    const parent = (position - 1) >>> 1;
    if (compare(heap[parent], value) <= 0) break;
    heap[position] = heap[parent];
    position = parent;
  }
  heap[position] = value;
}

/** @template T @param {T[]} heap @param {(left: T, right: T) => number} compare @returns {T | undefined} */
function heapPop(heap, compare) {
  if (heap.length === 0) return undefined;
  const first = heap[0];
  const last = heap.pop();
  if (heap.length === 0) return first;
  let position = 0;
  while (true) {
    const left = position * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    const child = right < heap.length && compare(heap[right], heap[left]) < 0 ? right : left;
    if (compare(heap[child], last) >= 0) break;
    heap[position] = heap[child];
    position = child;
  }
  heap[position] = last;
  return first;
}

/** @param {Uint8Array} bytes @param {number} offset @returns {number} */
function readUint32(bytes, offset) {
  return (bytes[offset] + bytes[offset + 1] * 0x100
    + bytes[offset + 2] * 0x10000 + bytes[offset + 3] * 0x1000000) >>> 0;
}

/** @param {Uint8Array} bytes @param {number} offset @param {number} value */
function writeUint32(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

/** A deterministic HNSW approximate nearest-neighbor graph. */
export class HNSWIndex {
  /** @param {HNSWOptions} [options={}] */
  constructor(options = {}) {
    assertObject(options, 'HNSW options');
    const dimension = options.dimension ?? options.dimensions ?? 0;
    if ((options.dimension !== undefined || options.dimensions !== undefined) && dimension === 0) {
      throw new RangeError('dimension must be positive when specified');
    }
    this.dimension = unsignedOption(dimension, 'dimension');
    const metricName = String(options.metric ?? 'cosine').toLowerCase();
    const metric = METRICS[metricName];
    if (metric === undefined) throw new RangeError(`Unsupported vector metric: ${metricName}`);
    this.metric = METRIC_NAMES[metric.code - 1];
    this.M = unsignedOption(options.M ?? 16, 'M', 2);
    this.efConstruction = unsignedOption(options.efConstruction ?? Math.max(200, this.M), 'efConstruction', 1);
    if (this.efConstruction < this.M) throw new RangeError('efConstruction must be at least M');
    this.efSearch = unsignedOption(options.efSearch ?? 50, 'efSearch', 1);
    this.seed = unsignedOption(options.seed ?? 0, 'seed');
    this.levelMultiplier = options.levelMultiplier ?? 1 / Math.log(this.M);
    if (typeof this.levelMultiplier !== 'number' || !Number.isFinite(this.levelMultiplier)
      || this.levelMultiplier <= 0) {
      throw new RangeError('levelMultiplier must be a finite positive number');
    }

    /** @type {HNSWNode[]} */
    this.nodes = [];
    /** @type {Map<VectorId, number>} */
    this.ids = new Map();
    /** @type {Set<VectorId>} */
    this.tombstones = new Set();
    this.entryPoint = -1;
    this.maxLevel = -1;
    this._randomState = this.seed;
    this._distance = metric.distance;
    /** @type {Array<{ marks: Uint32Array, generation: number }>} */
    this._visitedPool = [];
    this._nearest = (left, right) => compareCandidates(left, right, this.nodes);
    this._farthest = (left, right) => -this._nearest(left, right);
  }

  get size() { return this.nodes.length - this.tombstones.size; }
  get nodeCount() { return this.nodes.length; }
  get deletedCount() { return this.tombstones.size; }
  get dimensions() { return this.dimension; }

  /** @returns {number} */
  _random() {
    this._randomState = (this._randomState + 0x6d2b79f5) >>> 0;
    let value = this._randomState;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value >>> 7, value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  }

  _nextLevel() {
    return Math.min(MAX_LEVEL, Math.floor(-Math.log(Math.max(this._random(), 1 / 0x100000000))
      * this.levelMultiplier));
  }

  /** @param {VectorInput} vector @returns {Float32Array} */
  _vector(vector) {
    const converted = new Float32Array(toFloat32Array(vector));
    if (this.dimension === 0) throw new RangeError('A positive dimension is required before inserting vectors');
    if (converted.length !== this.dimension) {
      throw new RangeError(`Vector dimension must be ${this.dimension}`);
    }
    return converted;
  }

  /** @param {VectorId} id @returns {boolean} */
  has(id) {
    validateId(id);
    const position = this.ids.get(id);
    return position !== undefined && !this.nodes[position].deleted;
  }

  /** @param {VectorId} id @returns {{ id: VectorId, vector: Float32Array, metadata: VectorMetadata } | undefined} */
  get(id) {
    validateId(id);
    const position = this.ids.get(id);
    if (position === undefined || this.nodes[position].deleted) return undefined;
    const node = this.nodes[position];
    return { id: node.id, vector: new Float32Array(node.vector), metadata: cloneMetadata(node.metadata) };
  }

  /** @param {VectorId} id @param {VectorInput} vector @param {VectorMetadata} [metadata={}] */
  add(id, vector, metadata = {}) {
    validateId(id);
    const copy = this._vector(vector);
    const properties = cloneMetadata(metadata);
    const existing = this.ids.get(id);
    if (existing !== undefined && !this.nodes[existing].deleted) throw new DuplicateVectorError(id);
    if (existing !== undefined) return this._replace(existing, copy, properties);

    const position = this.nodes.length;
    if (position > 0xffffffff) throw new RangeError('HNSW index exceeds the snapshot node limit');
    const level = this._nextLevel();
    this.nodes.push({
      id,
      vector: copy,
      metadata: properties,
      deleted: false,
      level,
      neighbors: Array.from({ length: level + 1 }, () => []),
    });
    this.ids.set(id, position);
    this._connect(position);
    return this.get(id);
  }

  insert(...args) { return this.add(...args); }

  /** @param {{ id: VectorId, vector: VectorInput, metadata?: VectorMetadata }} value */
  addVector(value) {
    assertObject(value, 'vector entry');
    return this.add(value.id, value.vector, value.metadata);
  }

  /** @param {number} position @param {Float32Array} vector @param {VectorMetadata} metadata */
  _replace(position, vector, metadata) {
    const node = this.nodes[position];
    node.vector = vector;
    node.metadata = metadata;
    node.deleted = false;
    this.tombstones.delete(node.id);
    return this.get(node.id);
  }

  /** @param {VectorId} id @param {VectorInput} vector @param {VectorMetadata} [metadata={}] */
  upsert(id, vector, metadata = {}) {
    validateId(id);
    const existing = this.ids.get(id);
    if (existing === undefined) return this.add(id, vector, metadata);
    const copy = this._vector(vector);
    const properties = cloneMetadata(metadata);
    return this._replace(existing, copy, properties);
  }

  /** @param {VectorId} id @returns {boolean} */
  delete(id) {
    validateId(id);
    const position = this.ids.get(id);
    if (position === undefined || this.nodes[position].deleted) return false;
    this.nodes[position].deleted = true;
    this.tombstones.add(id);
    return true;
  }

  remove(...args) { return this.delete(...args); }

  clear() {
    this.nodes = [];
    this.ids.clear();
    this.tombstones.clear();
    this.entryPoint = -1;
    this.maxLevel = -1;
    this._randomState = this.seed;
    this._visitedPool = [];
  }

  /** @param {number} position */
  _connect(position) {
    const node = this.nodes[position];
    if (this.entryPoint === -1) {
      this.entryPoint = position;
      this.maxLevel = node.level;
      return;
    }
    let entry = this.entryPoint;
    for (let level = this.maxLevel; level > node.level; level -= 1) {
      entry = this._greedyClosest(node.vector, entry, level);
    }
    const top = Math.min(node.level, this.maxLevel);
    for (let level = top; level >= 0; level -= 1) {
      const candidates = this._searchLayer(node.vector, [entry], this.efConstruction, level, null, true);
      const selected = this._selectNeighbors(position, candidates, this.M);
      if (level === 0 && node.level > this.maxLevel && !selected.some((candidate) => candidate.index === this.entryPoint)) {
        const previous = { index: this.entryPoint, distance: this._distance(node.vector, this.nodes[this.entryPoint].vector) };
        if (selected.length < this.M) selected.push(previous);
        else selected[selected.length - 1] = previous;
      }
      node.neighbors[level] = selected.map((candidate) => candidate.index);
      for (const candidate of selected) {
        const neighbor = this.nodes[candidate.index];
        if (!neighbor.neighbors[level].includes(position)) neighbor.neighbors[level].push(position);
        this._prune(candidate.index, level);
      }
      if (candidates.length > 0) entry = candidates[0].index;
    }
    if (node.level > this.maxLevel) {
      this.entryPoint = position;
      this.maxLevel = node.level;
    }
  }

  /** @param {Float32Array} query @param {number} entry @param {number} level */
  _greedyClosest(query, entry, level) {
    let current = entry;
    let currentDistance = this._distance(query, this.nodes[current].vector);
    let changed = true;
    while (changed) {
      changed = false;
      for (const neighbor of this.nodes[current].neighbors[level] ?? []) {
        const distance = this._distance(query, this.nodes[neighbor].vector);
        if (distance < currentDistance) {
          current = neighbor;
          currentDistance = distance;
          changed = true;
        }
      }
    }
    return current;
  }

  /**
   * @param {Float32Array} query
   * @param {number[]} entries
   * @param {number} ef
   * @param {number} level
   * @param {((metadata: VectorMetadata, id: VectorId) => boolean) | null} filter
   * @param {boolean} [includeDeleted=false]
   * @returns {Candidate[]}
   */
  _searchLayer(query, entries, ef, level, filter, includeDeleted = false) {
    const state = this._visitedPool.pop() ?? { marks: new Uint32Array(0), generation: 0 };
    try {
      if (state.marks.length < this.nodes.length) {
        state.marks = new Uint32Array(this.nodes.length);
        state.generation = 0;
      } else if (state.generation === 0xffffffff) {
        state.marks.fill(0);
        state.generation = 0;
      }
      state.generation += 1;
      const visited = state.marks;
      const generation = state.generation;
      /** @type {Candidate[]} */
      const queue = [];
      /** @type {Candidate[]} */
      const nearest = [];
      for (const index of entries) {
        if (index < 0 || index >= this.nodes.length || this.nodes[index].level < level
          || visited[index] === generation) continue;
        visited[index] = generation;
        const candidate = { index, distance: this._distance(query, this.nodes[index].vector) };
        heapPush(queue, candidate, this._nearest);
        if (includeDeleted || !this.nodes[index].deleted) {
          if (filter === null || filter(this.nodes[index].metadata, this.nodes[index].id)) {
            heapPush(nearest, candidate, this._farthest);
          }
        }
      }

      while (queue.length > 0) {
        const current = heapPop(queue, this._nearest);
        if (nearest.length >= ef && current.distance > nearest[0].distance) break;
        for (const neighbor of this.nodes[current.index].neighbors[level] ?? []) {
          if (visited[neighbor] === generation) continue;
          visited[neighbor] = generation;
          const candidate = { index: neighbor, distance: this._distance(query, this.nodes[neighbor].vector) };
          const promising = nearest.length < ef || this._nearest(candidate, nearest[0]) < 0;
          if (!promising) continue;
          heapPush(queue, candidate, this._nearest);
          if (!includeDeleted && this.nodes[neighbor].deleted) continue;
          if (filter !== null && !filter(this.nodes[neighbor].metadata, this.nodes[neighbor].id)) continue;
          heapPush(nearest, candidate, this._farthest);
          if (nearest.length > ef) heapPop(nearest, this._farthest);
        }
      }
      return nearest.sort(this._nearest);
    } finally {
      this._visitedPool.push(state);
    }
  }

  /** @param {number} owner @param {Candidate[]} candidates @param {number} limit */
  _selectNeighbors(owner, candidates, limit) {
    const sorted = candidates.filter((candidate) => candidate.index !== owner).sort(this._nearest);
    /** @type {Candidate[]} */
    const selected = [];
    for (const candidate of sorted) {
      let diverse = true;
      for (const existing of selected) {
        const between = this._distance(this.nodes[candidate.index].vector, this.nodes[existing.index].vector);
        if (between < candidate.distance) {
          diverse = false;
          break;
        }
      }
      if (diverse) selected.push(candidate);
      if (selected.length === limit) break;
    }
    return selected;
  }

  /** @param {number} position @param {number} level */
  _prune(position, level) {
    const node = this.nodes[position];
    const limit = level === 0 ? this.M * 2 : this.M;
    if (node.neighbors[level].length <= limit) return;
    const previous = [...node.neighbors[level]];
    const candidates = previous.map((index) => ({
      index,
      distance: this._distance(node.vector, this.nodes[index].vector),
    }));
    const selected = this._selectNeighbors(position, candidates, limit)
      .map((candidate) => candidate.index);
    const retained = new Set();
    while (true) {
      node.neighbors[level] = [
        ...retained,
        ...selected.filter((target) => !retained.has(target)),
      ].slice(0, limit);
      const reachable = new Set([position]);
      const queue = [position];
      for (let head = 0; head < queue.length; head += 1) {
        for (const target of this.nodes[queue[head]].neighbors[level] ?? []) {
          if (reachable.has(target)) continue;
          reachable.add(target);
          queue.push(target);
        }
      }
      const missing = previous.filter((target) => !reachable.has(target));
      if (missing.length === 0) break;
      for (const target of missing) retained.add(target);
    }
  }

  /**
   * @param {VectorInput} query
   * @param {number | SearchOptions} [k=10]
   * @param {SearchOptions | ((metadata: VectorMetadata, id: VectorId) => boolean)} [options={}]
   * @returns {SearchResult[]}
   */
  search(query, k = 10, options = {}) {
    let count = k;
    let settings = options;
    if (typeof k === 'object' && k !== null) {
      settings = k;
      count = k.k ?? 10;
    }
    if (typeof settings === 'function') settings = { filter: settings };
    assertObject(settings, 'search options');
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('k must be a non-negative integer');
    const efSearch = settings.efSearch ?? this.efSearch;
    unsignedOption(efSearch, 'efSearch', 1);
    const filter = settings.filter ?? null;
    if (filter !== null && typeof filter !== 'function') throw new TypeError('filter must be a function');
    const converted = toFloat32Array(query);
    if (converted.length !== this.dimension) throw new RangeError(`Query dimension must be ${this.dimension}`);
    if (count === 0 || this.size === 0) return [];

    const ef = Math.max(efSearch, count);
    let entry = this.entryPoint;
    for (let level = this.maxLevel; level > 0; level -= 1) entry = this._greedyClosest(converted, entry, level);
    return this._searchLayer(converted, [entry], ef, 0, filter)
      .slice(0, count)
      .map((candidate) => {
        const node = this.nodes[candidate.index];
        return { id: node.id, distance: candidate.distance, metadata: cloneMetadata(node.metadata) };
      });
  }

  stats() {
    let edges = 0;
    for (const node of this.nodes) for (const neighbors of node.neighbors) edges += neighbors.length;
    return {
      size: this.size,
      nodeCount: this.nodeCount,
      deletedCount: this.deletedCount,
      maxLevel: this.maxLevel,
      entryPoint: this.entryPoint,
      edges,
      dimension: this.dimension,
      metric: this.metric,
      M: this.M,
      efConstruction: this.efConstruction,
      efSearch: this.efSearch,
    };
  }

  /** @returns {Uint8Array} */
  serialize() {
    const payload = textEncoder.encode(JSON.stringify({
      nodes: this.nodes.map((node) => ({
        id: node.id,
        vector: Array.from(node.vector),
        metadata: node.metadata,
        deleted: node.deleted,
        level: node.level,
        neighbors: node.neighbors,
      })),
    }));
    const output = new Uint8Array(HEADER_SIZE + payload.length + CHECKSUM_SIZE);
    output.set(MAGIC, 0);
    const view = new DataView(output.buffer);
    writeUint32(output, 4, VERSION);
    writeUint32(output, 8, HEADER_SIZE);
    writeUint32(output, 12, this.dimension);
    writeUint32(output, 16, METRICS[this.metric].code);
    writeUint32(output, 20, this.M);
    writeUint32(output, 24, this.efConstruction);
    writeUint32(output, 28, this.efSearch);
    writeUint32(output, 32, this.seed);
    writeUint32(output, 36, this._randomState);
    writeUint32(output, 40, this.maxLevel);
    writeUint32(output, 44, this.entryPoint);
    writeUint32(output, 48, this.nodes.length);
    writeUint32(output, 52, this.tombstones.size);
    view.setFloat64(56, this.levelMultiplier, true);
    writeUint32(output, 64, payload.length);
    writeUint32(output, 68, 0);
    output.set(payload, HEADER_SIZE);
    writeUint32(output, output.length - CHECKSUM_SIZE, crc32c(output.subarray(0, -CHECKSUM_SIZE)));
    return output;
  }

  /** @param {Uint8Array} bytes @returns {HNSWIndex} */
  static deserialize(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('HNSW snapshot must be a Uint8Array or Buffer');
    if (bytes.length < HEADER_SIZE + CHECKSUM_SIZE) throw new HNSWSnapshotError('HNSW snapshot is truncated');
    const payloadLength = readUint32(bytes, 64);
    if (bytes.length !== HEADER_SIZE + payloadLength + CHECKSUM_SIZE) {
      throw new HNSWSnapshotError('HNSW snapshot length does not match its header');
    }
    const checksumOffset = bytes.length - CHECKSUM_SIZE;
    if (readUint32(bytes, checksumOffset) !== crc32c(bytes.subarray(0, checksumOffset))) {
      throw new HNSWChecksumError('HNSW snapshot checksum mismatch');
    }
    try {
      if (!MAGIC.every((byte, index) => bytes[index] === byte)) throw new HNSWSnapshotError('Invalid HNSW magic');
      if (readUint32(bytes, 4) !== VERSION || readUint32(bytes, 8) !== HEADER_SIZE
        || readUint32(bytes, 68) !== 0) {
        throw new HNSWSnapshotError('Unsupported HNSW snapshot header');
      }
      const metric = METRIC_NAMES[readUint32(bytes, 16) - 1];
      if (metric === undefined) throw new HNSWSnapshotError('Unsupported HNSW metric');
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const index = new HNSWIndex({
        dimension: readUint32(bytes, 12),
        metric,
        M: readUint32(bytes, 20),
        efConstruction: readUint32(bytes, 24),
        efSearch: readUint32(bytes, 28),
        seed: readUint32(bytes, 32),
        levelMultiplier: view.getFloat64(56, true),
      });
      const state = readUint32(bytes, 36);
      const maxLevel = readUint32(bytes, 40) | 0;
      const entryPoint = readUint32(bytes, 44) | 0;
      const nodeCount = readUint32(bytes, 48);
      const deletedCount = readUint32(bytes, 52);
      const payload = JSON.parse(textDecoder.decode(bytes.subarray(HEADER_SIZE, checksumOffset)));
      assertObject(payload, 'HNSW payload');
      if (!Array.isArray(payload.nodes) || payload.nodes.length !== nodeCount) {
        throw new HNSWSnapshotError('HNSW node count does not match its payload');
      }
      index.nodes = payload.nodes.map((node, position) => {
        assertObject(node, `node ${position}`);
        validateId(node.id);
        if (index.ids.has(node.id)) throw new HNSWSnapshotError('HNSW snapshot contains duplicate IDs');
        if (!Number.isInteger(node.level) || node.level < 0 || node.level > MAX_LEVEL
          || typeof node.deleted !== 'boolean' || !Array.isArray(node.neighbors)
          || node.neighbors.length !== node.level + 1) {
          throw new HNSWSnapshotError(`Invalid HNSW node ${position}`);
        }
        const vector = index._vector(node.vector);
        const metadata = cloneMetadata(node.metadata);
        const neighbors = node.neighbors.map((list) => {
          if (!Array.isArray(list)) throw new HNSWSnapshotError(`Invalid adjacency list at node ${position}`);
          for (let offset = 0; offset < list.length; offset += 1) {
            if (!Number.isInteger(list[offset]) || list[offset] < 0 || list[offset] >= nodeCount
              || list[offset] === position || list.indexOf(list[offset]) !== offset) {
              throw new HNSWSnapshotError(`Invalid HNSW edge at node ${position}`);
            }
          }
          return [...list];
        });
        index.ids.set(node.id, position);
        if (node.deleted) index.tombstones.add(node.id);
        return { id: node.id, vector, metadata, deleted: node.deleted, level: node.level, neighbors };
      });
      for (const node of index.nodes) {
        for (let level = 0; level <= node.level; level += 1) {
          const limit = level === 0 ? index.M * 2 : index.M;
          if (node.neighbors[level].length > limit) throw new HNSWSnapshotError('HNSW adjacency list exceeds M');
          for (const neighbor of node.neighbors[level]) {
            if (index.nodes[neighbor].level < level) throw new HNSWSnapshotError('HNSW edge has no matching level');
          }
        }
      }
      const actualMaximum = index.nodes.reduce((maximum, node) => Math.max(maximum, node.level), -1);
      if (maxLevel !== actualMaximum || index.tombstones.size !== deletedCount
        || (nodeCount === 0 ? entryPoint !== -1 : entryPoint < 0 || entryPoint >= nodeCount)
        || (entryPoint >= 0 && index.nodes[entryPoint]?.level !== maxLevel)) {
        throw new HNSWSnapshotError('Inconsistent HNSW graph header');
      }
      index.maxLevel = maxLevel;
      index.entryPoint = entryPoint;
      index._randomState = state;
      return index;
    } catch (error) {
      if (error instanceof HNSWSnapshotError) throw error;
      throw new HNSWSnapshotError('Invalid HNSW snapshot payload', { cause: error });
    }
  }

  /** @param {string} path @param {{ data?: Uint8Array }} [options] @returns {Promise<string>} */
  async save(path, options = {}) {
    if (typeof path !== 'string' || path.length === 0) throw new RangeError('Snapshot path must be a non-empty string');
    const data = options.data ?? this.serialize();
    const destination = resolve(path);
    await fs.mkdir(dirname(destination), { recursive: true });
    const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await fs.open(temporary, 'wx');
      await handle.writeFile(data);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, destination);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return path;
  }

  /** @param {string} path @returns {Promise<HNSWIndex>} */
  static async load(path) {
    if (typeof path !== 'string' || path.length === 0) throw new RangeError('Snapshot path must be a non-empty string');
    return HNSWIndex.deserialize(await fs.readFile(path));
  }

  static open(path) { return HNSWIndex.load(path); }
}

export { HNSWIndex as HNSW };
export default HNSWIndex;
