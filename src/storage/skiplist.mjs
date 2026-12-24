// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';

const ENTRY_OVERHEAD = 64;
const POINTER_SIZE = 8;

/**
 * @param {unknown} value
 * @returns {value is Uint8Array}
 */
function isByteArray(value) {
  return value instanceof Uint8Array;
}

/**
 * @param {Uint8Array} left
 * @param {Uint8Array} right
 * @returns {number}
 */
function compareBytes(left, right) {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] < right[index] ? -1 : 1;
    }
  }
  return left.length - right.length;
}

/**
 * @param {unknown} left
 * @param {unknown} right
 * @returns {number}
 */
function defaultComparator(left, right) {
  const leftIsBytes = isByteArray(left);
  const rightIsBytes = isByteArray(right);
  if (leftIsBytes && rightIsBytes) {
    return compareBytes(left, right);
  }
  if (leftIsBytes !== rightIsBytes) {
    throw new TypeError('Binary keys can only be compared with other binary keys');
  }
  if (left === right) {
    return 0;
  }
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  throw new TypeError('Keys must have a well-defined ordering');
}

/**
 * Produces a shallow estimate suitable for memory thresholds. Object graphs are
 * traversed iteratively, cycles are counted once per estimate, and cycle-tracking
 * state is allocated lazily only when an object graph is encountered.
 *
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @returns {number}
 */
function estimateSize(value, seen) {
  const pending = [{ value }];
  let size = 0;
  while (pending.length > 0) {
    const task = pending.pop();
    const current = Object.hasOwn(task, 'parent') ? task.parent[task.key] : task.value;
    if (current === null || current === undefined) {
      continue;
    }
    if (typeof current === 'string') {
      size += 16 + Buffer.byteLength(current, 'utf8');
      continue;
    }
    if (typeof current !== 'object') {
      size += 8;
      continue;
    }
    seen ??= new WeakSet();
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);
    if (ArrayBuffer.isView(current) || current instanceof ArrayBuffer) {
      size += 16 + current.byteLength;
      continue;
    }

    size += 16;
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index -= 1) {
        pending.push({ parent: current, key: index });
      }
      continue;
    }
    const keys = Object.keys(current);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      pending.push({ parent: current, key: keys[index] });
      pending.push({ value: keys[index] });
    }
  }
  return size;
}

/**
 * @template K, V
 * @typedef {object} SkipNode
 * @property {K} key
 * @property {V} value
 * @property {(SkipNode<K, V> | null)[]} forward
 * @property {number} bytes
 */

/**
 * @template K, V
 * @typedef {object} SkipListOptions
 * @property {number} [maxLevel=16] Maximum number of forward levels.
 * @property {number} [probability=0.25] Probability of adding another level.
 * @property {(left: K, right: K) => number} [comparator] Three-way comparator.
 * @property {() => number} [random=Math.random] PRNG returning values in [0, 1).
 */

/**
 * A probabilistic ordered map. Iteration order is defined by the comparator.
 * Binary keys are compared lexicographically by default.
 *
 * @template K, V
 */
export class SkipList {
  /**
   * @param {SkipListOptions<K, V>} [options]
   */
  constructor(options = {}) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('SkipList options must be an object');
    }
    const {
      maxLevel = 16,
      probability = 0.25,
      comparator = defaultComparator,
      random = Math.random,
    } = options;

    if (!Number.isSafeInteger(maxLevel) || maxLevel < 1) {
      throw new RangeError('maxLevel must be a positive safe integer');
    }
    if (typeof probability !== 'number' || !Number.isFinite(probability)
      || probability <= 0 || probability >= 1) {
      throw new RangeError('probability must be a finite number between 0 and 1');
    }
    if (typeof comparator !== 'function') {
      throw new TypeError('comparator must be a function');
    }
    if (typeof random !== 'function') {
      throw new TypeError('random must be a function');
    }

    /** @type {number} */
    this._maxLevel = maxLevel;
    /** @type {number} */
    this._probability = probability;
    /** @type {(left: K, right: K) => number} */
    this._comparator = comparator;
    /** @type {() => number} */
    this._random = random;
    /** @type {number} */
    this._level = 1;
    /** @type {number} */
    this._size = 0;
    /** @type {number} */
    this._byteSize = 0;
    /** @type {(SkipNode<K, V> | null)[]} */
    this._head = new Array(maxLevel).fill(null);
    this._update = new Array(maxLevel);
    this._updateInUse = false;
  }

  /** @returns {number} Number of entries. */
  get size() {
    return this._size;
  }

  /** @returns {number} Approximate bytes retained by entries and nodes. */
  get byteSize() {
    return this._byteSize;
  }

  /**
   * @param {K} left
   * @param {K} right
   * @returns {number}
   */
  _compare(left, right) {
    const result = this._comparator(left, right);
    if (typeof result !== 'number' || Number.isNaN(result)) {
      throw new TypeError('comparator must return a numeric ordering');
    }
    return result;
  }

  /** @returns {number} A level between 1 and maxLevel. */
  _randomLevel() {
    let level = 1;
    while (level < this._maxLevel) {
      const sample = this._random();
      if (typeof sample !== 'number' || !Number.isFinite(sample)
        || sample < 0 || sample >= 1) {
        throw new RangeError('random must return a finite number in [0, 1)');
      }
      if (sample >= this._probability) {
        break;
      }
      level += 1;
    }
    return level;
  }

  /**
   * @param {K} key
   * @param {(SkipNode<K, V> | null)[]} update
   * @returns {(SkipNode<K, V> | null)[]} Predecessors at every level.
   */
  _findPredecessors(key, update) {
    let current = null;
    for (let level = this._level - 1; level >= 0; level -= 1) {
      let next = current === null ? this._head[level] : current.forward[level];
      while (next !== null && this._compare(next.key, key) < 0) {
        current = next;
        next = current.forward[level];
      }
      update[level] = current;
    }
    return update;
  }

  /**
   * @param {K} key
   * @returns {SkipNode<K, V> | undefined}
   */
  _findNode(key) {
    let current = null;
    for (let level = this._level - 1; level >= 0; level -= 1) {
      let next = current === null ? this._head[level] : current.forward[level];
      while (next !== null && this._compare(next.key, key) < 0) {
        current = next;
        next = current.forward[level];
      }
    }
    const candidate = current === null ? this._head[0] : current.forward[0];
    return candidate !== null && this._compare(candidate.key, key) === 0
      ? candidate
      : undefined;
  }

  /**
   * Inserts or overwrites an entry.
   *
   * @param {K} key
   * @param {V} value
   * @returns {SkipList<K, V>} This list, for chaining.
   */
  set(key, value) {
    const reentrant = this._updateInUse;
    const update = reentrant ? new Array(this._maxLevel) : this._update;
    if (!reentrant) this._updateInUse = true;
    try {
      this._findPredecessors(key, update);
      const predecessor = update[0];
      const candidate = predecessor === null ? this._head[0] : predecessor.forward[0];

      if (candidate !== null && this._compare(candidate.key, key) === 0) {
        const sizeDelta = estimateSize(value) - estimateSize(candidate.value);
        this._byteSize += sizeDelta;
        candidate.value = value;
        candidate.bytes += sizeDelta;
        return this;
      }

      const level = this._randomLevel();
      if (level > this._level) {
        for (let index = this._level; index < level; index += 1) update[index] = null;
        this._level = level;
      }

      const forward = new Array(level).fill(null);
      const bytes = ENTRY_OVERHEAD + level * POINTER_SIZE
        + estimateSize(key) + estimateSize(value);
      /** @type {SkipNode<K, V>} */
      const node = { key, value, forward, bytes };
      for (let index = 0; index < level; index += 1) {
        const previous = update[index];
        if (previous === null) {
          node.forward[index] = this._head[index];
          this._head[index] = node;
        } else {
          node.forward[index] = previous.forward[index];
          previous.forward[index] = node;
        }
      }
      this._size += 1;
      this._byteSize += bytes;
      return this;
    } finally {
      if (!reentrant) this._updateInUse = false;
    }
  }

  /**
   * @param {K} key
   * @returns {V | undefined} Stored value, or undefined when absent.
   */
  get(key) {
    return this._findNode(key)?.value;
  }

  /**
   * @param {K} key
   * @returns {boolean}
   */
  has(key) {
    return this._findNode(key) !== undefined;
  }

  /**
   * @param {K} key
   * @returns {boolean} Whether an entry was removed.
   */
  delete(key) {
    const reentrant = this._updateInUse;
    const update = reentrant ? new Array(this._maxLevel) : this._update;
    if (!reentrant) this._updateInUse = true;
    try {
      this._findPredecessors(key, update);
      const predecessor = update[0];
      const target = predecessor === null ? this._head[0] : predecessor.forward[0];
      if (target === null || this._compare(target.key, key) !== 0) return false;

      for (let level = 0; level < target.forward.length; level += 1) {
        const previous = update[level];
        if (previous === null) {
          if (this._head[level] === target) this._head[level] = target.forward[level];
        } else if (previous.forward[level] === target) {
          previous.forward[level] = target.forward[level];
        }
      }
      while (this._level > 1 && this._head[this._level - 1] === null) this._level -= 1;
      this._size -= 1;
      this._byteSize -= target.bytes;
      return true;
    } finally {
      if (!reentrant) this._updateInUse = false;
    }
  }

  /** Removes all entries and resets memory accounting. */
  clear() {
    this._head.fill(null);
    this._level = 1;
    this._size = 0;
    this._byteSize = 0;
  }

  /** @returns {[K, V] | undefined} First entry, or undefined when empty. */
  min() {
    const node = this._head[0];
    return node === null ? undefined : [node.key, node.value];
  }

  /** @returns {[K, V] | undefined} Last entry, or undefined when empty. */
  max() {
    let current = null;
    for (let level = this._level - 1; level >= 0; level -= 1) {
      let next = current === null ? this._head[level] : current.forward[level];
      while (next !== null) {
        current = next;
        next = current.forward[level];
      }
    }
    return current === null ? undefined : [current.key, current.value];
  }

  /**
   * Finds the first entry greater than or equal to key in comparator order.
   *
   * @param {K} key
   * @returns {[K, V] | undefined}
   */
  seek(key) {
    let current = null;
    for (let level = this._level - 1; level >= 0; level -= 1) {
      let next = current === null ? this._head[level] : current.forward[level];
      while (next !== null && this._compare(next.key, key) < 0) {
        current = next;
        next = current.forward[level];
      }
    }
    const node = current === null ? this._head[0] : current.forward[0];
    return node === null ? undefined : [node.key, node.value];
  }

  /** @param {K} key @returns {SkipNode<K, V> | null} */
  _lowerBoundNode(key) {
    let current = null;
    for (let level = this._level - 1; level >= 0; level -= 1) {
      let next = current === null ? this._head[level] : current.forward[level];
      while (next !== null && this._compare(next.key, key) < 0) {
        current = next;
        next = current.forward[level];
      }
    }
    return current === null ? this._head[0] : current.forward[0];
  }

  /**
   * Returns entries between two keys. Undefined bounds are unbounded. The
   * default interval is start-inclusive and end-exclusive.
   *
   * @param {K | undefined} startKey
   * @param {K | undefined} endKey
   * @param {{inclusiveStart?: boolean, inclusiveEnd?: boolean}} [options]
   * @returns {Generator<[K, V], void, undefined>}
   */
  range(startKey, endKey, options = {}) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('range options must be an object');
    }
    const { inclusiveStart = true, inclusiveEnd = false } = options;
    if (typeof inclusiveStart !== 'boolean' || typeof inclusiveEnd !== 'boolean') {
      throw new TypeError('range inclusivity options must be booleans');
    }

    const list = this;
    return (function* iterateRange() {
      let node;
      if (startKey === undefined) {
        node = list._head[0];
      } else {
        node = list._lowerBoundNode(startKey);
        if (node !== null && !inclusiveStart && list._compare(node.key, startKey) === 0) {
          node = node.forward[0];
        }
      }

      while (node !== null) {
        if (endKey !== undefined) {
          const comparison = list._compare(node.key, endKey);
          if (comparison > 0 || (comparison === 0 && !inclusiveEnd)) {
            break;
          }
        }
        yield [node.key, node.value];
        node = node.forward[0];
      }
    }());
  }

  /** @returns {Generator<[K, V], void, undefined>} Entries in sorted order. */
  *entries() {
    let node = this._head[0];
    while (node !== null) {
      yield [node.key, node.value];
      node = node.forward[0];
    }
  }

  /** @returns {Generator<K, void, undefined>} Keys in sorted order. */
  *keys() {
    for (const [key] of this.entries()) {
      yield key;
    }
  }

  /** @returns {Generator<V, void, undefined>} Values in key order. */
  *values() {
    for (const [, value] of this.entries()) {
      yield value;
    }
  }

  /** @returns {Generator<[K, V], void, undefined>} */
  [Symbol.iterator]() {
    return this.entries();
  }
}

export default SkipList;
