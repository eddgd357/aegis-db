import { Buffer } from 'node:buffer';

import { SkipList } from './skiplist.mjs';
import {
  PUT,
  DELETE,
  compareInternalKeys,
  compareInternalUserKey,
  decodeInternalKey,
  encodeInternalKey,
  internalKeyUserKey,
  readInternalKeyTag,
} from './sstable.mjs';

const DEFAULT_WRITE_BUFFER_SIZE = 4 * 1024 * 1024;

/**
 * @typedef {object} MemTableEntry
 * @property {Buffer} key User key.
 * @property {Buffer} value Value, or an empty buffer for a deletion.
 * @property {number} seq
 * @property {'put' | 'delete'} type
 */

/**
 * @typedef {object} MemTableReadResult
 * @property {true} found
 * @property {'put' | 'delete'} type
 * @property {Buffer} value
 * @property {number} seq
 */

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertSequence(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** @param {unknown} value @param {string} name @returns {Buffer} */
function toBytes(value, name) {
  if (typeof value === 'string') {
    return Buffer.from(value);
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  throw new TypeError(`${name} must be a string, Buffer, or Uint8Array`);
}

/** @param {unknown} value @param {string} name */
function assertOptions(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

export class MemTable {
  /**
   * @param {{ id?: number, walPath?: string | null, writeBufferSize?: number,
   *   maxSize?: number, maxBytes?: number, random?: () => number,
   *   onUnreferenced?: (table: MemTable) => void }} [options]
   */
  constructor(options = {}) {
    assertOptions(options, 'MemTable options');
    const {
      id = 0,
      walPath = null,
      random = Math.random,
      onUnreferenced = null,
    } = options;
    const writeBufferSize = options.writeBufferSize
      ?? options.maxSize
      ?? options.maxBytes
      ?? DEFAULT_WRITE_BUFFER_SIZE;
    if (!Number.isSafeInteger(id) || id < 0) {
      throw new RangeError('MemTable id must be a non-negative safe integer');
    }
    if (walPath !== null && (typeof walPath !== 'string' || walPath.length === 0)) {
      throw new TypeError('walPath must be null or a non-empty string');
    }
    if (!Number.isSafeInteger(writeBufferSize) || writeBufferSize < 1) {
      throw new RangeError('writeBufferSize must be a positive safe integer');
    }
    if (typeof random !== 'function') {
      throw new TypeError('random must be a function');
    }
    if (onUnreferenced !== null && typeof onUnreferenced !== 'function') {
      throw new TypeError('onUnreferenced must be a function or null');
    }

    this.id = id;
    this.walPath = walPath;
    this._writeBufferSize = writeBufferSize;
    this._onUnreferenced = onUnreferenced;
    this._list = new SkipList({ comparator: compareInternalKeys, random });
    this._immutable = false;
    this._refs = 1;
  }

  get size() { return this._list.size; }
  get immutable() { return this._immutable; }
  get refs() { return this._refs; }
  get refCount() { return this._refs; }
  get writeBufferSize() { return this._writeBufferSize; }

  _requireMutable() {
    if (this._immutable) {
      throw new Error('Cannot modify an immutable MemTable');
    }
    if (this._refs === 0) {
      throw new Error('Cannot modify an unreferenced MemTable');
    }
  }

  /**
   * @param {number} seq
   * @param {Uint8Array | string} key
   * @param {Uint8Array | string} value
   * @returns {MemTable}
   */
  put(seq, key, value) {
    this._requireMutable();
    assertSequence(seq, 'seq');
    const userKey = toBytes(key, 'key');
    const bytes = toBytes(value, 'value');
    this._list.set(encodeInternalKey(userKey, seq, PUT), bytes);
    return this;
  }

  /**
   * @param {number} seq
   * @param {Uint8Array | string} key
   * @returns {MemTable}
   */
  delete(seq, key) {
    this._requireMutable();
    assertSequence(seq, 'seq');
    const userKey = toBytes(key, 'key');
    this._list.set(encodeInternalKey(userKey, seq, DELETE), Buffer.alloc(0));
    return this;
  }

  /**
   * @param {Uint8Array | string} key
   * @param {number} [snapshotSeq=Number.MAX_SAFE_INTEGER]
   * @returns {MemTableReadResult | { found: false }}
   */
  get(key, snapshotSeq = Number.MAX_SAFE_INTEGER) {
    assertSequence(snapshotSeq, 'snapshotSeq');
    const userKey = toBytes(key, 'key');
    const query = encodeInternalKey(userKey, snapshotSeq, PUT);
    const result = this._list.seek(query);
    if (result === undefined) {
      return { found: false };
    }
    const decoded = readInternalKeyTag(result[0]);
    if (compareInternalUserKey(result[0], userKey) !== 0 || decoded.seq > snapshotSeq) {
      return { found: false };
    }
    return {
      found: true,
      type: decoded.type === PUT ? 'put' : 'delete',
      value: Buffer.from(result[1]),
      seq: decoded.seq,
    };
  }

  approximateMemoryUsage() {
    return this._list.byteSize;
  }

  shouldFlush() {
    return this._list.size > 0 && this.approximateMemoryUsage() >= this._writeBufferSize;
  }

  /**
   * Yields internal [key, value] pairs without decoding or copying. Callers
   * must treat both buffers as read-only views owned by the MemTable.
   *
   * @param {Uint8Array | string} [startKey]
   * @param {Uint8Array | string} [endKey]
   * @param {{ inclusiveStart?: boolean, inclusiveEnd?: boolean }} [options]
   * @returns {Generator<[Buffer, Buffer], void, undefined>}
   */
  *_internalEntries(startKey = undefined, endKey = undefined, options = {}) {
    const { inclusiveStart = true, inclusiveEnd = false } = options;
    const startBytes = startKey === undefined ? null : toBytes(startKey, 'startKey');
    const start = startBytes === null
      ? undefined
      : encodeInternalKey(startBytes, Number.MAX_SAFE_INTEGER, PUT);
    const end = endKey === undefined ? null : toBytes(endKey, 'endKey');
    for (const pair of this._list.range(start, undefined, { inclusiveStart: true, inclusiveEnd: true })) {
      if (startBytes !== null && !inclusiveStart && compareInternalUserKey(pair[0], startBytes) === 0) {
        continue;
      }
      if (end !== null) {
        const comparison = compareInternalUserKey(pair[0], end);
        if (comparison > 0 || (comparison === 0 && !inclusiveEnd)) break;
      }
      yield pair;
    }
  }

  /** @returns {Generator<MemTableEntry, void, undefined>} */
  *entries() {
    for (const [internalKey, value] of this._list.entries()) {
      const decoded = readInternalKeyTag(internalKey);
      yield {
        key: Buffer.from(internalKeyUserKey(internalKey)),
        value: Buffer.from(value),
        seq: decoded.seq,
        type: decoded.type === PUT ? 'put' : 'delete',
      };
    }
  }

  /**
   * Returns every internal version whose user key lies in the requested range.
   * The default interval is start-inclusive and end-exclusive.
   *
   * @param {Uint8Array | string} [startKey]
   * @param {Uint8Array | string} [endKey]
   * @param {{ inclusiveStart?: boolean, inclusiveEnd?: boolean }} [options]
   * @returns {Generator<MemTableEntry, void, undefined>}
   */
  *range(startKey, endKey, options = {}) {
    assertOptions(options, 'range options');
    const { inclusiveStart = true, inclusiveEnd = false } = options;
    if (typeof inclusiveStart !== 'boolean' || typeof inclusiveEnd !== 'boolean') {
      throw new TypeError('range inclusivity options must be booleans');
    }
    const start = startKey === undefined ? null : toBytes(startKey, 'startKey');
    const end = endKey === undefined ? null : toBytes(endKey, 'endKey');
    const seekKey = start === null
      ? null
      : encodeInternalKey(start, Number.MAX_SAFE_INTEGER, PUT);
    const iterator = seekKey === null ? this._list.entries() : this._list.range(seekKey);
    for (const [internalKey, value] of iterator) {
      const decoded = readInternalKeyTag(internalKey);
      if (start !== null) {
        const comparison = compareInternalUserKey(internalKey, start);
        if (comparison < 0 || (comparison === 0 && !inclusiveStart)) {
          continue;
        }
      }
      if (end !== null) {
        const comparison = compareInternalUserKey(internalKey, end);
        if (comparison > 0 || (comparison === 0 && !inclusiveEnd)) {
          break;
        }
      }
      yield {
        key: Buffer.from(internalKeyUserKey(internalKey)),
        value: Buffer.from(value),
        seq: decoded.seq,
        type: decoded.type === PUT ? 'put' : 'delete',
      };
    }
  }

  /** @returns {MemTable} */
  ref() {
    if (this._refs === 0) {
      throw new Error('Cannot reference an unreferenced MemTable');
    }
    if (this._refs === Number.MAX_SAFE_INTEGER) {
      throw new RangeError('MemTable reference count overflow');
    }
    this._refs += 1;
    return this;
  }

  /** @returns {number} Remaining references. */
  unref() {
    if (this._refs === 0) {
      throw new Error('MemTable reference count is already zero');
    }
    this._refs -= 1;
    if (this._refs === 0) {
      this._onUnreferenced?.(this);
    }
    return this._refs;
  }

  /** @returns {MemTable} */
  markImmutable() {
    this._immutable = true;
    return this;
  }

  [Symbol.iterator]() {
    return this.entries();
  }
}

export class MemTableManager {
  /**
   * @param {{ writeBufferSize?: number, maxSize?: number, maxBytes?: number,
   *   random?: () => number, id?: number, walPath?: string | null }} [options]
   */
  constructor(options = {}) {
    assertOptions(options, 'MemTableManager options');
    this._options = { ...options };
    this._nextId = options.id ?? 0;
    assertSequence(this._nextId, 'id');
    if (this._nextId >= Number.MAX_SAFE_INTEGER) {
      throw new RangeError('MemTable id space is exhausted');
    }
    this.active = new MemTable({ ...options, id: this._nextId });
    this._nextId += 1;
    /** @type {MemTable[]} Oldest to newest. */
    this._immutables = [];
  }

  get memTable() { return this.active; }
  get activeMemTable() { return this.active; }
  get immutables() { return this._immutables.slice(); }
  get immutableMemTables() { return this.immutables; }
  get nextId() { return this._nextId; }

  /** @param {number} seq @param {Uint8Array | string} key @param {Uint8Array | string} value */
  put(seq, key, value) {
    this.active.put(seq, key, value);
    return this;
  }

  /** @param {number} seq @param {Uint8Array | string} key */
  delete(seq, key) {
    this.active.delete(seq, key);
    return this;
  }

  /**
   * @param {Uint8Array | string} key
   * @param {number} [snapshotSeq]
   * @returns {MemTableReadResult | { found: false }}
   */
  get(key, snapshotSeq = Number.MAX_SAFE_INTEGER) {
    assertSequence(snapshotSeq, 'snapshotSeq');
    const result = this.active.get(key, snapshotSeq);
    if (result.found) {
      return result;
    }
    for (let index = this._immutables.length - 1; index >= 0; index -= 1) {
      const immutableResult = this._immutables[index].get(key, snapshotSeq);
      if (immutableResult.found) {
        return immutableResult;
      }
    }
    return { found: false };
  }

  /**
   * Freezes the active table and installs a new active table. The returned old
   * table is appended to the flush queue.
   *
   * @param {{ id?: number, walPath?: string | null } | string} [options]
   * @returns {MemTable} The newly queued immutable table.
   */
  makeImmutable(options = {}) {
    if (typeof options === 'string') {
      options = { walPath: options };
    }
    assertOptions(options, 'rotation options');
    const id = options.id ?? this._nextId;
    assertSequence(id, 'id');
    const walPath = options.walPath ?? null;
    if (id >= Number.MAX_SAFE_INTEGER) {
      throw new RangeError('MemTable id space is exhausted');
    }
    const next = new MemTable({
      ...this._options,
      id,
      walPath,
    });
    const previous = this.active.markImmutable();
    this._immutables.push(previous);
    this.active = next;
    this._nextId = Math.max(this._nextId, id + 1);
    return previous;
  }

  rotate(options = {}) { return this.makeImmutable(options); }
  rotateMemTable(options = {}) { return this.makeImmutable(options); }

  /** @param {MemTable} table @returns {MemTable} */
  addImmutable(table) {
    if (!(table instanceof MemTable)) {
      throw new TypeError('table must be a MemTable');
    }
    if (table.refCount === 0) {
      throw new Error('Cannot queue an unreferenced MemTable');
    }
    if (this._immutables.includes(table) || table === this.active) {
      throw new Error('MemTable is already managed');
    }
    this._immutables.push(table.markImmutable());
    this._nextId = Math.max(this._nextId, table.id + 1);
    return table;
  }

  /** @returns {MemTable | null} Oldest table awaiting a flush. */
  nextImmutable() {
    return this._immutables[0] ?? null;
  }

  /**
   * Removes a table after a successful flush and releases the manager's
   * reference. Other owners can retain it with ref().
   *
   * @param {MemTable | number} table
   * @returns {boolean}
   */
  removeImmutable(table) {
    const index = this._immutables.findIndex((candidate) => (
      typeof table === 'number' ? candidate.id === table : candidate === table
    ));
    if (index < 0) {
      return false;
    }
    const [removed] = this._immutables.splice(index, 1);
    removed.unref();
    return true;
  }

  approximateMemoryUsage() {
    return this.active.approximateMemoryUsage()
      + this._immutables.reduce((total, table) => total + table.approximateMemoryUsage(), 0);
  }

  shouldFlush() {
    return this.active.shouldFlush();
  }
}

export default MemTable;
