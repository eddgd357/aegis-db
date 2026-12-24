// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
const UINT32_RANGE = 0x100000000;
const encoder = new TextEncoder();

/** @param {unknown} value @returns {string} */
function stableValue(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`;
  if (value instanceof Uint8Array) return `bytes:${value.join(',')}`;
  if (value instanceof Map) {
    return `map:{${[...value.entries()].map(([key, item]) => `${stableValue(key)}=>${stableValue(item)}`).sort().join(',')}}`;
  }
  if (value instanceof Set) return `set:{${[...value].map(stableValue).sort().join(',')}}`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableValue(value[key])}`).join(',')}}`;
  }
  return String(value);
}

/** @param {unknown} value @returns {Uint8Array} */
function bytes(value) {
  return encoder.encode(stableValue(value));
}

/** MurmurHash3 x86_32, deterministic across platforms. */
export function murmur3_32(value, seed = 0) {
  if (!Number.isSafeInteger(seed)) throw new TypeError('Murmur3 seed must be a safe integer');
  const input = bytes(value);
  let hash = seed >>> 0;
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  const blocks = Math.floor(input.length / 4);
  for (let index = 0; index < blocks; index += 1) {
    const offset = index * 4;
    let key = (input[offset] | (input[offset + 1] << 8)
      | (input[offset + 2] << 16) | (input[offset + 3] << 24)) >>> 0;
    key = Math.imul(key, c1);
    key = (key << 15) | (key >>> 17);
    key = Math.imul(key, c2);
    hash ^= key;
    hash = (hash << 13) | (hash >>> 19);
    hash = (Math.imul(hash, 5) + 0xe6546b64) >>> 0;
  }
  let tail = 0;
  const offset = blocks * 4;
  switch (input.length & 3) {
    case 3: tail ^= input[offset + 2] << 16;
    case 2: tail ^= input[offset + 1] << 8;
    case 1:
      tail ^= input[offset];
      tail = Math.imul(tail, c1);
      tail = (tail << 15) | (tail >>> 17);
      tail = Math.imul(tail, c2);
      hash ^= tail;
  }
  hash ^= input.length;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/** FNV-1a 32-bit over UTF-8 bytes. */
export function fnv1a32(value) {
  let hash = 0x811c9dc5;
  for (const byte of bytes(value)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** @param {unknown} nodeId */
function assertNodeId(nodeId) {
  if ((typeof nodeId !== 'string' && typeof nodeId !== 'number') || nodeId === '' || !Number.isFinite(typeof nodeId === 'number' ? nodeId : 0)) {
    throw new TypeError('Node ids must be non-empty strings or finite numbers');
  }
}

/** @param {unknown} value @param {string} name @param {number} minimum */
function assertInteger(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new RangeError(`${name} must be a safe integer >= ${minimum}`);
}

/** @param {string | number} nodeId @returns {string} */
function nodeKey(nodeId) {
  return `${typeof nodeId}:${String(nodeId)}`;
}

/** @param {{ hash: number, key: string, replica: number }} left
 * @param {{ hash: number, key: string, replica: number }} right */
function comparePoints(left, right) {
  return left.hash - right.hash
    || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
    || left.replica - right.replica;
}

/** A virtual-node consistent hash ring with deterministic preference lists. */
export class ConsistentHashRing {
  /**
   * @param {(string | number)[] | { nodes?: (string | number)[], replicas?: number, hash?: 'murmur3' | 'fnv1a' | 'fnv', hashFunction?: (value: unknown) => number }} [nodesOrOptions]
   * @param {number | { replicas?: number, hash?: 'murmur3' | 'fnv1a' | 'fnv', hashFunction?: (value: unknown) => number }} [options]
   */
  constructor(nodesOrOptions = [], options = {}) {
    let nodes = nodesOrOptions;
    if (!Array.isArray(nodesOrOptions) && nodesOrOptions !== null && typeof nodesOrOptions === 'object') {
      options = { ...nodesOrOptions, ...options };
      nodes = nodesOrOptions.nodes ?? [];
    }
    if (!Array.isArray(nodes)) throw new TypeError('Ring nodes must be an array');
    if (typeof options === 'number') options = { replicas: options };
    this.replicas = options.replicas ?? 64;
    assertInteger(this.replicas, 'replicas', 1);
    this.hashName = options.hash ?? 'murmur3';
    if (options.hashFunction !== undefined && typeof options.hashFunction !== 'function') {
      throw new TypeError('hashFunction must be a function');
    }
    if (!['murmur3', 'fnv1a', 'fnv'].includes(this.hashName)) throw new RangeError(`Unknown hash function: ${this.hashName}`);
    this.hashFunction = options.hashFunction ?? (this.hashName === 'murmur3' ? murmur3_32 : fnv1a32);
    /** @type {Map<string, { id: string | number, replicas: number }>} */
    this._nodes = new Map();
    /** @type {Array<{ hash: number, nodeId: string | number, replica: number, key: string }>} */
    this._points = [];
    for (const nodeId of nodes) {
      assertNodeId(nodeId);
      const key = nodeKey(nodeId);
      if (!this._nodes.has(key)) this._nodes.set(key, { id: nodeId, replicas: this.replicas });
    }
    this._rebuild();
  }

  get size() {
    return this._nodes.size;
  }

  get nodeCount() {
    return this._nodes.size;
  }

  get nodes() {
    return [...this._nodes.values()].map((node) => node.id);
  }

  get points() {
    return this._points.map((point) => ({ hash: point.hash, nodeId: point.nodeId, replica: point.replica }));
  }

  /** @param {unknown} key @returns {number} */
  hash(key) {
    const value = this.hashFunction(key);
    if (!Number.isFinite(value)) throw new TypeError('Hash function must return a finite number');
    return value >>> 0;
  }

  /** @param {{ id: string | number, replicas: number }} node */
  _nodePoints(node) {
    const key = nodeKey(node.id);
    const points = new Array(node.replicas);
    for (let replica = 0; replica < node.replicas; replica += 1) {
      points[replica] = {
        hash: this.hash(`${key}#${replica}`),
        nodeId: node.id,
        replica,
        key,
      };
    }
    return points;
  }

  _rebuild() {
    this._points = [];
    for (const node of this._nodes.values()) {
      for (const point of this._nodePoints(node)) this._points.push(point);
    }
    this._points.sort(comparePoints);
  }

  /** @param {string | number} nodeId @param {number} [replicas] */
  addNode(nodeId, replicas = this.replicas) {
    assertNodeId(nodeId);
    assertInteger(replicas, 'replicas', 1);
    const key = nodeKey(nodeId);
    if (this._nodes.has(key)) return false;
    const node = { id: nodeId, replicas };
    const added = this._nodePoints(node).sort(comparePoints);
    const existing = this._points;
    const merged = new Array(existing.length + added.length);
    let existingIndex = 0;
    let addedIndex = 0;
    for (let index = 0; index < merged.length; index += 1) {
      if (addedIndex >= added.length || (existingIndex < existing.length
        && comparePoints(existing[existingIndex], added[addedIndex]) <= 0)) {
        merged[index] = existing[existingIndex++];
      } else {
        merged[index] = added[addedIndex++];
      }
    }
    this._nodes.set(key, node);
    this._points = merged;
    return this;
  }

  add(nodeId, replicas = this.replicas) {
    return this.addNode(nodeId, replicas);
  }

  /** @param {string | number} nodeId */
  removeNode(nodeId) {
    const key = nodeKey(nodeId);
    const removed = this._nodes.delete(key);
    if (removed) this._points = this._points.filter((point) => point.key !== key);
    return removed;
  }

  remove(nodeId) {
    return this.removeNode(nodeId);
  }

  hasNode(nodeId) {
    return this._nodes.has(nodeKey(nodeId));
  }

  clear() {
    this._nodes.clear();
    this._points = [];
  }

  /** @param {number} hash @returns {number} */
  _startIndex(hash) {
    let low = 0;
    let high = this._points.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this._points[middle].hash < hash) low = middle + 1;
      else high = middle;
    }
    return low === this._points.length ? 0 : low;
  }

  /** @param {unknown} key @returns {string | number | null} */
  getNode(key) {
    if (this._points.length === 0) return null;
    return this._points[this._startIndex(this.hash(key))].nodeId;
  }

  get(key) {
    return this.getNode(key);
  }

  /**
   * Return the first distinct physical nodes clockwise from a key's position.
   * The replication factor is capped by the number of available nodes.
   */
  getPreferenceList(key, replicationFactor = 1) {
    assertInteger(replicationFactor, 'replicationFactor', 1);
    if (this._points.length === 0) return [];
    const target = Math.min(replicationFactor, this._nodes.size);
    const startIndex = this._startIndex(this.hash(key));
    const result = [];
    const seen = new Set();
    for (let offset = 0; offset < this._points.length && result.length < target; offset += 1) {
      const point = this._points[(startIndex + offset) % this._points.length];
      if (seen.has(point.key)) continue;
      seen.add(point.key);
      result.push(point.nodeId);
    }
    return result;
  }

  preferenceList(key, replicationFactor = 1) {
    return this.getPreferenceList(key, replicationFactor);
  }

  /** @param {unknown[]} keys @returns {Map<string | number, number>} */
  distribution(keys) {
    if (!Array.isArray(keys)) throw new TypeError('Keys must be an array');
    const counts = new Map(this.nodes.map((node) => [node, 0]));
    for (const key of keys) {
      const node = this.getNode(key);
      counts.set(node, (counts.get(node) ?? 0) + 1);
    }
    return counts;
  }

  /** Key counts and coefficient of variation for balance assertions. */
  getBalanceStats(keys = []) {
    const distribution = this.distribution(keys);
    const values = [...distribution.values()];
    const totalKeys = values.reduce((sum, value) => sum + value, 0);
    const mean = values.length === 0 ? 0 : totalKeys / values.length;
    const variance = values.length === 0 ? 0
      : values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    const standardDeviation = Math.sqrt(variance);
    const counts = Object.create(null);
    const byNode = [];
    for (const [nodeId, count] of distribution) {
      counts[String(nodeId)] = count;
      byNode.push({ nodeId, count });
    }
    return {
      totalKeys,
      mean,
      variance,
      standardDeviation,
      stdDev: standardDeviation,
      coefficientOfVariation: mean === 0 ? 0 : standardDeviation / mean,
      cv: mean === 0 ? 0 : standardDeviation / mean,
      min: values.length === 0 ? 0 : Math.min(...values),
      max: values.length === 0 ? 0 : Math.max(...values),
      counts,
      byNode,
    };
  }

  getStats(keys = []) {
    return this.getBalanceStats(keys);
  }

  balanceStats(keys = []) {
    return this.getBalanceStats(keys);
  }

  getVirtualNodeStats() {
    const values = [...this._nodes.values()].map((node) => node.replicas);
    const mean = values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
    const standardDeviation = values.length === 0 ? 0
      : Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
    return { virtualNodes: this._points.length, mean, standardDeviation, coefficientOfVariation: mean === 0 ? 0 : standardDeviation / mean };
  }
}

export { UINT32_RANGE };
export default ConsistentHashRing;
