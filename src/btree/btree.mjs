// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';

import { BufferPool } from './buffer-pool.mjs';
import {
  NO_PAGE,
  PAGE_DATA_SIZE,
  PAGE_TYPE_INTERNAL,
  PAGE_TYPE_LEAF,
  PageFile,
  decodePage,
  encodePage,
} from './page-file.mjs';
import { assertOptions, toBytes } from '../common/utils.mjs';

const NODE_HEADER_SIZE = 16;
const SLOT_SIZE = 4;
const RECORD_HEADER_SIZE = 6;
const MAX_RECORD_SIZE = Math.floor((PAGE_DATA_SIZE - NODE_HEADER_SIZE - 2 * SLOT_SIZE) / 2);

/** @typedef {string | Uint8Array} UserKey */
/** @typedef {string | Uint8Array} UserValue */
/** @typedef {{ key: Buffer, value: Buffer }} LeafEntry */
/** @typedef {{ key: Buffer, child: number }} InternalEntry */
/** @typedef {{ pageId: number, type: number, entries: LeafEntry[] | InternalEntry[],
 *   next: number, prev: number }} BTreeNode */
/** @typedef {{ pageId: number, index: number }} PathEntry */

export class BPlusTreeError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class BPlusTreeClosedError extends BPlusTreeError {
  constructor() {
    super('BPlusTree is closed');
  }
}

export class BPlusTreeCorruptionError extends BPlusTreeError {
  /** @param {string} message */
  constructor(message) {
    super(message);
  }
}

/** @param {Uint8Array} left @param {Uint8Array} right @returns {number} */
export function compareKeys(left, right) {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) {
    throw new TypeError('Keys must be Uint8Arrays or Buffers');
  }
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] < right[index] ? -1 : 1;
    }
  }
  return left.length - right.length;
}

export const compareBinaryKeys = compareKeys;

/** @param {number} type @param {LeafEntry | InternalEntry} entry */
function recordSize(type, entry) {
  return RECORD_HEADER_SIZE + entry.key.length + (type === PAGE_TYPE_LEAF ? entry.value.length : 0);
}

/** @param {number} type @param {LeafEntry[] | InternalEntry[]} entries */
function nodeSize(type, entries) {
  let size = NODE_HEADER_SIZE + entries.length * SLOT_SIZE;
  for (const entry of entries) {
    size += recordSize(type, entry);
  }
  return size;
}

/** @param {number} type @param {LeafEntry | InternalEntry} entry @param {string} name */
function validateEntry(type, entry, name) {
  if (entry.key.length > 0xffff) {
    throw new RangeError(`${name} cannot exceed 65,535 bytes`);
  }
  if (type === PAGE_TYPE_LEAF && entry.value.length > 0xffffffff) {
    throw new RangeError(`${name} value is too large`);
  }
  if (recordSize(type, entry) > MAX_RECORD_SIZE) {
    throw new RangeError(`${name} and its value are too large for a 4 KiB B+Tree page`);
  }
}

/**
 * @param {number} pageId
 * @param {number} type
 * @param {LeafEntry[] | InternalEntry[]} entries
 * @param {{ next?: number, prev?: number }} [links]
 */
export function encodeNode(pageId, type, entries, links = {}) {
  if (type !== PAGE_TYPE_LEAF && type !== PAGE_TYPE_INTERNAL) {
    throw new RangeError('Node type must be leaf or internal');
  }
  if (entries.length > 0xffff || nodeSize(type, entries) > PAGE_DATA_SIZE) {
    throw new RangeError('B+Tree node exceeds its 4 KiB page');
  }
  const payload = Buffer.alloc(PAGE_DATA_SIZE);
  payload.writeUInt16LE(entries.length, 0);
  payload.writeUInt32LE(links.next ?? NO_PAGE, 4);
  payload.writeUInt32LE(links.prev ?? NO_PAGE, 8);
  let offset = PAGE_DATA_SIZE;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const length = recordSize(type, entry);
    offset -= length;
    payload.writeUInt16LE(entry.key.length, offset);
    if (type === PAGE_TYPE_LEAF) {
      payload.writeUInt32LE(entry.value.length, offset + 2);
      entry.key.copy(payload, offset + 6);
      entry.value.copy(payload, offset + 6 + entry.key.length);
    } else {
      payload.writeUInt32LE(entry.child, offset + 2);
      entry.key.copy(payload, offset + 6);
    }
    const slot = NODE_HEADER_SIZE + index * SLOT_SIZE;
    payload.writeUInt16LE(offset, slot);
    payload.writeUInt16LE(length, slot + 2);
  }
  payload.writeUInt16LE(offset, 12);
  return encodePage(pageId, type, payload);
}

/** @param {Uint8Array} raw @param {number} [expectedType] @returns {BTreeNode} */
export function decodeNode(raw, expectedType) {
  const decoded = decodePage(raw);
  const type = decoded.type;
  if ((type !== PAGE_TYPE_LEAF && type !== PAGE_TYPE_INTERNAL)
    || (expectedType !== undefined && type !== expectedType)
    || decoded.payload.length !== PAGE_DATA_SIZE) {
    throw new BPlusTreeCorruptionError(`Page ${decoded.pageId} is not a valid B+Tree node`);
  }
  const payload = decoded.payload;
  const count = payload.readUInt16LE(0);
  const dataStart = payload.readUInt16LE(12);
  const slotsEnd = NODE_HEADER_SIZE + count * SLOT_SIZE;
  if (slotsEnd > dataStart || dataStart > PAGE_DATA_SIZE) {
    throw new BPlusTreeCorruptionError(`Page ${decoded.pageId} has an invalid slot directory`);
  }
  const entries = [];
  let previousKey = null;
  for (let index = 0; index < count; index += 1) {
    const slot = NODE_HEADER_SIZE + index * SLOT_SIZE;
    const offset = payload.readUInt16LE(slot);
    const length = payload.readUInt16LE(slot + 2);
    if (offset < dataStart || length < RECORD_HEADER_SIZE || offset + length > PAGE_DATA_SIZE) {
      throw new BPlusTreeCorruptionError(`Page ${decoded.pageId} has an out-of-bounds slot`);
    }
    const keyLength = payload.readUInt16LE(offset);
    const valueLength = payload.readUInt32LE(offset + 2);
    const expectedLength = RECORD_HEADER_SIZE + keyLength
      + (type === PAGE_TYPE_LEAF ? valueLength : 0);
    if (length !== expectedLength) {
      throw new BPlusTreeCorruptionError(`Page ${decoded.pageId} has an invalid record length`);
    }
    const key = Buffer.from(payload.subarray(offset + 6, offset + 6 + keyLength));
    if (previousKey !== null && compareKeys(previousKey, key) >= 0) {
      throw new BPlusTreeCorruptionError(`Page ${decoded.pageId} keys are not strictly ordered`);
    }
    previousKey = key;
    if (type === PAGE_TYPE_LEAF) {
      entries.push({
        key,
        value: Buffer.from(payload.subarray(offset + 6 + keyLength, offset + length)),
      });
    } else {
      const child = valueLength;
      if (child < 2) {
        throw new BPlusTreeCorruptionError(`Page ${decoded.pageId} has an invalid child pointer`);
      }
      entries.push({ key, child });
    }
  }
  if (type === PAGE_TYPE_INTERNAL && count === 0) {
    throw new BPlusTreeCorruptionError(`Page ${decoded.pageId} is an empty internal node`);
  }
  return {
    pageId: decoded.pageId,
    type,
    entries,
    next: payload.readUInt32LE(4),
    prev: payload.readUInt32LE(8),
  };
}

/** @param {LeafEntry[] | InternalEntry[]} entries @param {number} type */
function splitEntries(entries, type) {
  if (entries.length < 2) {
    throw new BPlusTreeCorruptionError('Cannot split a node with fewer than two entries');
  }
  let best = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  const midpoint = entries.length / 2;
  for (let index = 1; index < entries.length; index += 1) {
    if (nodeSize(type, entries.slice(0, index)) <= PAGE_DATA_SIZE
      && nodeSize(type, entries.slice(index)) <= PAGE_DATA_SIZE) {
      const distance = Math.abs(index - midpoint);
      if (distance < bestDistance) {
        best = index;
        bestDistance = distance;
      }
    }
  }
  if (best === -1) {
    throw new RangeError('Records cannot be divided into two valid B+Tree pages');
  }
  return [entries.slice(0, best), entries.slice(best)];
}

/** @param {LeafEntry[] | InternalEntry[]} entries @param {Buffer} key */
function lowerBound(entries, key) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareKeys(entries[middle].key, key) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** @param {InternalEntry[]} entries @param {Buffer} key */
function childIndex(entries, key) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareKeys(entries[middle].key, key) <= 0) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low - 1);
}

/** @param {Uint8Array} prefix */
function prefixSuccessor(prefix) {
  const result = Buffer.from(prefix);
  for (let index = result.length - 1; index >= 0; index -= 1) {
    if (result[index] < 0xff) {
      result[index] += 1;
      return result.subarray(0, index + 1);
    }
  }
  return null;
}

export class BPlusTree {
  /**
   * @param {string} path
   * @param {{ syncOnWrite?: boolean, bufferCapacity?: number, poolCapacity?: number,
   *   capacity?: number, lruK?: number }} [options]
   */
  constructor(path, options = {}) {
    if (typeof path !== 'string' || path.length === 0) {
      throw new TypeError('BPlusTree path must be a non-empty string');
    }
    assertOptions(options, 'BPlusTree options');
    this.path = path;
    this.options = { ...options };
    this.syncOnWrite = options.syncOnWrite ?? false;
    if (typeof this.syncOnWrite !== 'boolean') {
      throw new TypeError('syncOnWrite must be a boolean');
    }
    this.pageFile = null;
    this.pool = null;
    this._rootPageId = NO_PAGE;
    this._height = 0;
    this._entryCount = 0;
    this._tail = Promise.resolve();
    this._closePromise = null;
    this._opened = false;
  }

  /** @param {string} path @param {object} [options] @returns {Promise<BPlusTree>} */
  static async open(path, options = {}) {
    const tree = new BPlusTree(path, options);
    await tree.open();
    return tree;
  }

  get rootPageId() { return this._rootPageId; }
  get height() { return this._height; }
  get size() { return this._entryCount; }
  get count() { return this._entryCount; }
  get closed() { return this._closePromise !== null || (!this._opened && this.pageFile !== null); }

  async open() {
    if (this._opened) return this;
    this.pageFile = await PageFile.open(this.path, { syncOnWrite: this.syncOnWrite });
    try {
      this.pool = new BufferPool(this.pageFile, {
        capacity: this.options.bufferCapacity ?? this.options.poolCapacity ?? this.options.capacity ?? 256,
        k: this.options.lruK ?? 2,
      });
      const metadata = this.pageFile.metadata;
      this._rootPageId = metadata.rootPageId;
      this._height = metadata.height;
      this._entryCount = metadata.entryCount;
      if (this._rootPageId === NO_PAGE) {
        const { pageId } = await this.pool.newPage((id) => encodeNode(id, PAGE_TYPE_LEAF, []));
        this.pool.unpinPage(pageId, true);
        this._rootPageId = pageId;
        this._height = 1;
        this._entryCount = 0;
        await this._commit();
      } else {
        if (this._height < 1) {
          throw new BPlusTreeCorruptionError('A non-empty root must have a non-zero height');
        }
        await this._readNode(this._rootPageId);
      }
      this._opened = true;
      return this;
    } catch (error) {
      await this.pageFile.close().catch(() => undefined);
      this.pool = null;
      throw error;
    }
  }

  _requireOpen() {
    if (!this._opened || this._closePromise !== null) {
      throw new BPlusTreeClosedError();
    }
  }

  /** @template T @param {() => Promise<T>} operation @returns {Promise<T>} */
  _enqueue(operation) {
    this._requireOpen();
    const result = this._tail.then(operation, operation);
    this._tail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** @param {number} pageId @param {number} [expectedType] @returns {Promise<BTreeNode>} */
  async _readNode(pageId, expectedType) {
    const raw = await this.pool.getPage(pageId);
    try {
      return decodeNode(raw, expectedType);
    } finally {
      this.pool.unpinPage(pageId);
    }
  }

  /** @param {number} pageId @param {number} type @param {LeafEntry[] | InternalEntry[]} entries
   * @param {{ next?: number, prev?: number }} [links] */
  async _writeNode(pageId, type, entries, links = {}) {
    const raw = encodeNode(pageId, type, entries, links);
    await this.pool.getPage(pageId);
    try {
      this.pool.markDirty(pageId, raw);
    } finally {
      this.pool.unpinPage(pageId);
    }
  }

  /** @param {number} type @param {LeafEntry[] | InternalEntry[]} entries
   * @param {{ next?: number, prev?: number }} [links] */
  async _allocateNode(type, entries, links = {}) {
    const { pageId } = await this.pool.newPage((id) => encodeNode(id, type, entries, links));
    this.pool.unpinPage(pageId, true);
    return pageId;
  }

  async _commit() {
    const pageIds = [...this.pool._frames.keys()].sort((left, right) => left - right);
    for (const pageId of pageIds) {
      await this.pool.flushPage(pageId);
    }
    await this.pageFile.commitMetadata({
      rootPageId: this._rootPageId,
      height: this._height,
      entryCount: this._entryCount,
    });
  }

  async _lockForRead() {
    this._requireOpen();
    const previous = this._tail;
    let release;
    this._tail = new Promise((resolve) => { release = resolve; });
    await previous;
    return release;
  }

  /** @param {Buffer} key */
  async _findLeaf(key) {
    let pageId = this._rootPageId;
    /** @type {PathEntry[]} */
    const path = [];
    let node = await this._readNode(pageId);
    while (node.type === PAGE_TYPE_INTERNAL) {
      if (path.length >= this._height) {
        throw new BPlusTreeCorruptionError('B+Tree contains a cycle or exceeds its recorded height');
      }
      const index = childIndex(node.entries, key);
      path.push({ pageId, index });
      pageId = node.entries[index].child;
      node = await this._readNode(pageId);
    }
    if (path.length + 1 !== this._height) {
      throw new BPlusTreeCorruptionError('B+Tree leaves are at inconsistent depths');
    }
    return { leafId: pageId, leaf: node, path };
  }

  /** @param {PathEntry[]} path */
  async _refreshAncestors(path) {
    for (let depth = path.length - 1; depth >= 0; depth -= 1) {
      const parent = await this._readNode(path[depth].pageId, PAGE_TYPE_INTERNAL);
      const index = path[depth].index;
      if (index >= parent.entries.length) {
        throw new BPlusTreeCorruptionError('Parent path references a missing child');
      }
      const child = await this._readNode(parent.entries[index].child);
      if (child.entries.length === 0) {
        continue;
      }
      const minimum = child.entries[0].key;
      if (compareKeys(parent.entries[index].key, minimum) !== 0) {
        parent.entries[index].key = minimum;
        await this._writeNode(parent.pageId, PAGE_TYPE_INTERNAL, parent.entries);
      }
    }
  }

  /** @param {UserKey} key @returns {Promise<Buffer | null>} */
  async get(key) {
    this._requireOpen();
    const bytes = toBytes(key, 'key');
    return this._enqueue(async () => {
      const { leaf } = await this._findLeaf(bytes);
      const index = lowerBound(leaf.entries, bytes);
      if (index === leaf.entries.length || compareKeys(leaf.entries[index].key, bytes) !== 0) {
        return null;
      }
      return Buffer.from(leaf.entries[index].value);
    });
  }

  /** @param {UserKey} key */
  async has(key) { return (await this.get(key)) !== null; }

  /**
   * Inserts or replaces a key.
   * @param {UserKey} key
   * @param {UserValue} value
   */
  put(key, value) {
    const keyBytes = toBytes(key, 'key');
    const valueBytes = toBytes(value, 'value');
    validateEntry(PAGE_TYPE_LEAF, { key: keyBytes, value: valueBytes }, 'key');
    return this._enqueue(async () => {
      const { leafId, leaf, path } = await this._findLeaf(keyBytes);
      const index = lowerBound(leaf.entries, keyBytes);
      const replacing = index < leaf.entries.length && compareKeys(leaf.entries[index].key, keyBytes) === 0;
      if (replacing) {
        leaf.entries[index].value = valueBytes;
      } else {
        leaf.entries.splice(index, 0, { key: keyBytes, value: valueBytes });
        this._entryCount += 1;
      }

      if (nodeSize(PAGE_TYPE_LEAF, leaf.entries) <= PAGE_DATA_SIZE) {
        await this._writeNode(leafId, PAGE_TYPE_LEAF, leaf.entries, leaf);
        await this._refreshAncestors(path);
        await this._commit();
        return;
      }

      const [leftEntries, rightEntries] = splitEntries(leaf.entries, PAGE_TYPE_LEAF);
      const rightId = await this._allocateNode(PAGE_TYPE_LEAF, rightEntries, {
        next: leaf.next,
        prev: leafId,
      });
      await this._writeNode(leafId, PAGE_TYPE_LEAF, leftEntries, {
        next: rightId,
        prev: leaf.prev,
      });
      if (leaf.next !== NO_PAGE) {
        const oldNext = await this._readNode(leaf.next, PAGE_TYPE_LEAF);
        await this._writeNode(oldNext.pageId, PAGE_TYPE_LEAF, oldNext.entries, {
          next: oldNext.next,
          prev: rightId,
        });
      }
      await this._insertSplit(path, leafId, leftEntries, rightId, rightEntries);
      await this._commit();
    });
  }

  set(key, value) { return this.put(key, value); }

  /**
   * Inserts a split child and recursively splits ancestors.
   * @param {PathEntry[]} path
   * @param {number} leftId
   * @param {LeafEntry[] | InternalEntry[]} leftEntries
   * @param {number} rightId
   * @param {LeafEntry[] | InternalEntry[]} rightEntries
   */
  async _insertSplit(path, leftId, leftEntries, rightId, rightEntries) {
    for (let depth = path.length - 1; depth >= 0; depth -= 1) {
      const parent = await this._readNode(path[depth].pageId, PAGE_TYPE_INTERNAL);
      const index = path[depth].index;
      if (parent.entries[index]?.child !== leftId) {
        throw new BPlusTreeCorruptionError('Split path does not reference its left child');
      }
      parent.entries[index].key = leftEntries[0].key;
      parent.entries.splice(index + 1, 0, { key: rightEntries[0].key, child: rightId });
      if (nodeSize(PAGE_TYPE_INTERNAL, parent.entries) <= PAGE_DATA_SIZE) {
        await this._writeNode(parent.pageId, PAGE_TYPE_INTERNAL, parent.entries);
        await this._refreshAncestors(path.slice(0, depth));
        return;
      }
      const [parentLeft, parentRight] = splitEntries(parent.entries, PAGE_TYPE_INTERNAL);
      await this._writeNode(parent.pageId, PAGE_TYPE_INTERNAL, parentLeft);
      const parentRightId = await this._allocateNode(PAGE_TYPE_INTERNAL, parentRight);
      leftId = parent.pageId;
      leftEntries = parentLeft;
      rightId = parentRightId;
      rightEntries = parentRight;
    }
    const newRoot = await this._allocateNode(PAGE_TYPE_INTERNAL, [
      { key: leftEntries[0].key, child: leftId },
      { key: rightEntries[0].key, child: rightId },
    ]);
    this._rootPageId = newRoot;
    this._height += 1;
  }

  /** @param {UserKey} key @returns {Promise<boolean>} */
  delete(key) {
    const keyBytes = toBytes(key, 'key');
    return this._enqueue(async () => {
      const { leafId, leaf, path } = await this._findLeaf(keyBytes);
      const index = lowerBound(leaf.entries, keyBytes);
      if (index === leaf.entries.length || compareKeys(leaf.entries[index].key, keyBytes) !== 0) {
        return false;
      }
      leaf.entries.splice(index, 1);
      this._entryCount -= 1;
      if (path.length === 0) {
        await this._writeNode(leafId, PAGE_TYPE_LEAF, leaf.entries, leaf);
      } else if (leaf.entries.length >= 2) {
        await this._writeNode(leafId, PAGE_TYPE_LEAF, leaf.entries, leaf);
        await this._refreshAncestors(path);
      } else {
        await this._rebalanceLeaf(leafId, leaf, path);
      }
      await this._commit();
      return true;
    });
  }

  remove(key) { return this.delete(key); }

  /** @param {number} leafId @param {BTreeNode} leaf @param {PathEntry[]} path */
  async _rebalanceLeaf(leafId, leaf, path) {
    const depth = path.length - 1;
    const location = path[depth];
    const parent = await this._readNode(location.pageId, PAGE_TYPE_INTERNAL);
    const leftId = location.index > 0 ? parent.entries[location.index - 1].child : NO_PAGE;
    const rightId = location.index + 1 < parent.entries.length
      ? parent.entries[location.index + 1].child : NO_PAGE;

    if (leftId !== NO_PAGE) {
      const left = await this._readNode(leftId, PAGE_TYPE_LEAF);
      const combined = [...left.entries, ...leaf.entries];
      if (nodeSize(PAGE_TYPE_LEAF, combined) <= PAGE_DATA_SIZE) {
        await this._writeNode(leftId, PAGE_TYPE_LEAF, combined, {
          next: leaf.next,
          prev: left.prev,
        });
        if (leaf.next !== NO_PAGE) {
          const next = await this._readNode(leaf.next, PAGE_TYPE_LEAF);
          await this._writeNode(next.pageId, PAGE_TYPE_LEAF, next.entries, {
            next: next.next,
            prev: leftId,
          });
        }
        await this.pool.deletePage(leafId);
        await this._removeChildAndRebalance(path, depth, location.index);
        return;
      }
      const [leftEntries, rightEntries] = splitEntries(combined, PAGE_TYPE_LEAF);
      await this._writeNode(leftId, PAGE_TYPE_LEAF, leftEntries, left);
      await this._writeNode(leafId, PAGE_TYPE_LEAF, rightEntries, leaf);
      await this._refreshAncestors(path);
      return;
    }

    if (rightId === NO_PAGE) {
      throw new BPlusTreeCorruptionError('Underfull leaf has no sibling');
    }
    const right = await this._readNode(rightId, PAGE_TYPE_LEAF);
    const combined = [...leaf.entries, ...right.entries];
    if (nodeSize(PAGE_TYPE_LEAF, combined) <= PAGE_DATA_SIZE) {
      await this._writeNode(leafId, PAGE_TYPE_LEAF, combined, {
        next: right.next,
        prev: leaf.prev,
      });
      if (right.next !== NO_PAGE) {
        const next = await this._readNode(right.next, PAGE_TYPE_LEAF);
        await this._writeNode(next.pageId, PAGE_TYPE_LEAF, next.entries, {
          next: next.next,
          prev: leafId,
        });
      }
      await this.pool.deletePage(rightId);
      await this._removeChildAndRebalance(path, depth, location.index + 1);
      return;
    }
    const [leftEntries, rightEntries] = splitEntries(combined, PAGE_TYPE_LEAF);
    await this._writeNode(leafId, PAGE_TYPE_LEAF, leftEntries, leaf);
    await this._writeNode(rightId, PAGE_TYPE_LEAF, rightEntries, right);
    parent.entries[location.index + 1].key = rightEntries[0].key;
    await this._writeNode(parent.pageId, PAGE_TYPE_INTERNAL, parent.entries);
    await this._refreshAncestors(path);
  }

  /** @param {PathEntry[]} path @param {number} depth @param {number} removeIndex */
  async _removeChildAndRebalance(path, depth, removeIndex) {
    const parentId = path[depth].pageId;
    const parent = await this._readNode(parentId, PAGE_TYPE_INTERNAL);
    parent.entries.splice(removeIndex, 1);
    if (depth === 0) {
      if (parent.entries.length === 1) {
        this._rootPageId = parent.entries[0].child;
        this._height -= 1;
        await this.pool.deletePage(parentId);
      } else {
        if (parent.entries.length === 0) {
          throw new BPlusTreeCorruptionError('Root internal node has no children');
        }
        await this._writeNode(parentId, PAGE_TYPE_INTERNAL, parent.entries);
      }
      return;
    }
    if (parent.entries.length >= 2) {
      await this._writeNode(parentId, PAGE_TYPE_INTERNAL, parent.entries);
      await this._refreshAncestors(path.slice(0, depth));
      return;
    }
    await this._rebalanceInternal(parentId, parent, path.slice(0, depth));
  }

  /** @param {number} nodeId @param {BTreeNode} node @param {PathEntry[]} path */
  async _rebalanceInternal(nodeId, node, path) {
    const depth = path.length - 1;
    const location = path[depth];
    const parent = await this._readNode(location.pageId, PAGE_TYPE_INTERNAL);
    const leftId = location.index > 0 ? parent.entries[location.index - 1].child : NO_PAGE;
    const rightId = location.index + 1 < parent.entries.length
      ? parent.entries[location.index + 1].child : NO_PAGE;

    if (leftId !== NO_PAGE) {
      const left = await this._readNode(leftId, PAGE_TYPE_INTERNAL);
      const combined = [...left.entries, ...node.entries];
      if (nodeSize(PAGE_TYPE_INTERNAL, combined) <= PAGE_DATA_SIZE) {
        await this._writeNode(leftId, PAGE_TYPE_INTERNAL, combined);
        await this.pool.deletePage(nodeId);
        await this._removeChildAndRebalance(path, depth, location.index);
        return;
      }
      const [leftEntries, rightEntries] = splitEntries(combined, PAGE_TYPE_INTERNAL);
      await this._writeNode(leftId, PAGE_TYPE_INTERNAL, leftEntries);
      await this._writeNode(nodeId, PAGE_TYPE_INTERNAL, rightEntries);
      await this._refreshAncestors(path);
      return;
    }

    if (rightId === NO_PAGE) {
      throw new BPlusTreeCorruptionError('Underfull internal node has no sibling');
    }
    const right = await this._readNode(rightId, PAGE_TYPE_INTERNAL);
    const combined = [...node.entries, ...right.entries];
    if (nodeSize(PAGE_TYPE_INTERNAL, combined) <= PAGE_DATA_SIZE) {
      await this._writeNode(nodeId, PAGE_TYPE_INTERNAL, combined);
      await this.pool.deletePage(rightId);
      await this._removeChildAndRebalance(path, depth, location.index + 1);
      return;
    }
    const [leftEntries, rightEntries] = splitEntries(combined, PAGE_TYPE_INTERNAL);
    await this._writeNode(nodeId, PAGE_TYPE_INTERNAL, leftEntries);
    await this._writeNode(rightId, PAGE_TYPE_INTERNAL, rightEntries);
    parent.entries[location.index + 1].key = rightEntries[0].key;
    await this._writeNode(parent.pageId, PAGE_TYPE_INTERNAL, parent.entries);
    await this._refreshAncestors(path);
  }

  /**
   * Scans leaves in binary key order.
   * @param {UserKey} [startKey]
   * @param {UserKey} [endKey]
   * @param {{ inclusiveStart?: boolean, inclusiveEnd?: boolean, reverse?: boolean,
   *   limit?: number, prefix?: UserKey }} [options]
   * @returns {AsyncGenerator<[Buffer, Buffer], void, undefined>}
   */
  async *scan(startKey, endKey, options = {}) {
    this._requireOpen();
    assertOptions(options, 'scan options');
    let inclusiveStart = options.inclusiveStart ?? true;
    let inclusiveEnd = options.inclusiveEnd ?? false;
    const reverse = options.reverse ?? false;
    if (typeof inclusiveStart !== 'boolean' || typeof inclusiveEnd !== 'boolean'
      || typeof reverse !== 'boolean') {
      throw new TypeError('Scan inclusivity and reverse options must be booleans');
    }
    const limit = options.limit;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new RangeError('Scan limit must be a non-negative safe integer');
    }
    if (limit === 0) return;
    if (options.prefix !== undefined) {
      if (startKey !== undefined || endKey !== undefined) {
        throw new TypeError('prefix cannot be combined with explicit scan boundaries');
      }
      const prefix = toBytes(options.prefix, 'prefix');
      startKey = prefix;
      const successor = prefixSuccessor(prefix);
      endKey = successor === null ? undefined : successor;
      inclusiveStart = true;
      inclusiveEnd = false;
    }
    const start = startKey === undefined ? null : toBytes(startKey, 'startKey');
    const end = endKey === undefined ? null : toBytes(endKey, 'endKey');
    if (start !== null && end !== null && compareKeys(start, end) > 0) return;

    const release = await this._lockForRead();
    try {
      /** @type {[Buffer, Buffer][]} */
      const collected = [];
      let emitted = 0;
      let leafId = this._rootPageId;
      let leaf = null;
      let index = 0;
      if (start !== null) {
        const found = await this._findLeaf(start);
        leafId = found.leafId;
        leaf = found.leaf;
        index = lowerBound(found.leaf.entries, start);
      } else {
        let node = await this._readNode(leafId);
        while (node.type === PAGE_TYPE_INTERNAL) {
          leafId = node.entries[0].child;
          node = await this._readNode(leafId);
        }
        leaf = node;
      }

      while (leafId !== NO_PAGE) {
        const currentLeaf = leaf ?? await this._readNode(leafId, PAGE_TYPE_LEAF);
        leaf = null;
        for (; index < currentLeaf.entries.length; index += 1) {
          const entry = currentLeaf.entries[index];
          if (end !== null && (compareKeys(entry.key, end) > 0
            || (compareKeys(entry.key, end) === 0 && !inclusiveEnd))) {
            leafId = NO_PAGE;
            break;
          }
          const afterStart = start === null || compareKeys(entry.key, start) > 0
            || (inclusiveStart && compareKeys(entry.key, start) === 0);
          if (afterStart) {
            const item = [Buffer.from(entry.key), Buffer.from(entry.value)];
            if (reverse) {
              collected.push(item);
            } else {
              yield item;
              emitted += 1;
              if (emitted === limit) return;
            }
          }
        }
        if (leafId === NO_PAGE) break;
        leafId = currentLeaf.next;
        index = 0;
      }

      if (reverse) {
        collected.reverse();
        const selected = limit === undefined ? collected : collected.slice(0, limit);
        for (const entry of selected) yield entry;
      }
    } finally {
      release();
    }
  }

  range(startKey, endKey, options) { return this.scan(startKey, endKey, options); }
  entries(startKey, endKey, options) { return this.scan(startKey, endKey, options); }

  async _flush() {
    await this.pool.flushAll();
    await this.pageFile.commitMetadata({
      rootPageId: this._rootPageId,
      height: this._height,
      entryCount: this._entryCount,
    });
    await this.pageFile.flush();
  }

  async flush() {
    return this._enqueue(() => this._flush());
  }

  /** @param {string} destination */
  async checkpoint(destination) {
    if (typeof destination !== 'string' || destination.length === 0) {
      throw new TypeError('BPlusTree checkpoint destination must be a non-empty string');
    }
    return this._enqueue(async () => {
      await this._flush();
      await fs.mkdir(dirname(destination), { recursive: true });
      await fs.copyFile(this.path, destination);
    });
  }

  stats() {
    this._requireOpen();
    return {
      path: this.pageFile.path,
      rootPageId: this._rootPageId,
      height: this._height,
      entryCount: this._entryCount,
      pageCount: this.pageFile.pageCount,
      freeHead: this.pageFile.freeHead,
      bufferPool: this.pool.stats,
      pageFile: this.pageFile.stats,
    };
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    if (!this._opened && (this.pageFile === null || this.pageFile.closed)) return;
    const closing = (async () => {
      await this._tail;
      if (!this.pool.closed) {
        await this.pool.close();
      }
      this._opened = false;
      await this.pageFile.close();
    })();
    this._closePromise = closing;
    try {
      return await closing;
    } finally {
      if (!this.pageFile.closed && this._closePromise === closing) {
        this._closePromise = null;
      }
    }
  }
}

export { BPlusTree as BTree };
export default BPlusTree;
