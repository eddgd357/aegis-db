// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { crc32c } from '../storage/crc32.mjs';

const MAX_UINT32 = 0xffffffff;
const POSTING_MAGIC = Object.freeze([0x41, 0x47, 0x50, 0x4c]);
const POSTING_VERSION = 1;
const POSTING_HEADER_BYTES = 16;
const POSTING_CHECKSUM_BYTES = 4;
const textEncoder = new TextEncoder();

export const ARRAY_CONTAINER_LIMIT = 4096;
export const DEFAULT_MAX_REGEX_LENGTH = 256;

const BITMAP_TO_ARRAY_WORD_RATIO = 16;

/** @param {number} size @param {number} words @returns {boolean} */
function efficientBitmap(size, words) {
  return size > ARRAY_CONTAINER_LIMIT && words <= size * BITMAP_TO_ARRAY_WORD_RATIO;
}

/** @param {PostingList} list @returns {number[]} */
function setOperationIds(list) {
  return list._bitmap === null ? list._ids : list._bitmapToArray();
}

/**
 * @typedef {{ value: number, ids: Iterator<number> }} UnionHeapEntry
 * @param {UnionHeapEntry[]} heap
 * @param {UnionHeapEntry} entry
 */
function unionHeapPush(heap, entry) {
  let index = heap.length;
  heap.push(entry);
  while (index > 0) {
    const parent = (index - 1) >>> 1;
    if (heap[parent].value <= entry.value) break;
    heap[index] = heap[parent];
    index = parent;
  }
  heap[index] = entry;
}

/** @param {UnionHeapEntry[]} heap @returns {UnionHeapEntry | undefined} */
function unionHeapPop(heap) {
  if (heap.length === 0) return undefined;
  const first = heap[0];
  const last = heap.pop();
  if (heap.length === 0) return first;
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    const child = right < heap.length && heap[right].value < heap[left].value ? right : left;
    if (heap[child].value >= last.value) break;
    heap[index] = heap[child];
    index = child;
  }
  heap[index] = last;
  return first;
}

/**
 * @param {unknown} value
 * @param {string} [name='series ID']
 * @returns {number}
 */
function validateSeriesId(value, name = 'series ID') {
  if (!Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new RangeError(`${name} must be an unsigned 32-bit integer`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {asserts value is Uint8Array}
 */
function assertBytes(value, name) {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError(`${name} must be a Uint8Array or Buffer`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is PostingList} */
function assertPostingList(value, name) {
  if (!(value instanceof PostingList)) {
    throw new TypeError(`${name} must be a PostingList`);
  }
}

/** @param {number} value @returns {number} */
function varintLength(value) {
  let length = 1;
  while (value >= 128) {
    value = Math.floor(value / 128);
    length += 1;
  }
  return length;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} value
 * @returns {number}
 */
function writeVarint(bytes, offset, value) {
  do {
    const byte = value % 128;
    value = Math.floor(value / 128);
    bytes[offset] = byte | (value === 0 ? 0 : 0x80);
    offset += 1;
  } while (value !== 0);
  return offset;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} end
 * @returns {{ value: number, offset: number }}
 */
function decodeVarint(bytes, offset, end) {
  let value = 0;
  let multiplier = 1;
  const start = offset;
  while (offset < end && offset - start < 5) {
    const byte = bytes[offset];
    offset += 1;
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      if (offset - start > 1 && (byte & 0x7f) === 0) {
        throw new RangeError('non-canonical varint in posting list');
      }
      if (value > MAX_UINT32) {
        throw new RangeError('posting list varint exceeds uint32');
      }
      return { value, offset };
    }
    multiplier *= 128;
  }
  if (offset - start >= 5) {
    throw new RangeError('posting list varint exceeds five bytes');
  }
  throw new RangeError('truncated varint in posting list');
}

/** @param {number[]} ids @returns {PostingList} */
function fromSortedIds(ids) {
  const result = new PostingList();
  result._ids = ids;
  result._size = ids.length;
  if (ids.length > ARRAY_CONTAINER_LIMIT) {
    result._convertToBitmap();
  }
  return result;
}

/** @param {Uint32Array} bitmap @param {number} size @returns {PostingList} */
function fromBitmap(bitmap, size) {
  let length = bitmap.length;
  while (length > 0 && bitmap[length - 1] === 0) length -= 1;
  const result = new PostingList();
  result._bitmap = length === bitmap.length ? bitmap : bitmap.slice(0, length);
  result._size = size;
  if (!efficientBitmap(size, result._bitmap.length)) result.compact();
  return result;
}

/** @param {number} value @returns {number} */
function populationCount(value) {
  let word = value >>> 0;
  word = (word - ((word >>> 1) & 0x55555555)) >>> 0;
  word = ((word & 0x33333333) + ((word >>> 2) & 0x33333333)) >>> 0;
  word = (word + (word >>> 4)) & 0x0f0f0f0f;
  return Math.imul(word, 0x01010101) >>> 24;
}

/** @param {Uint32Array} bitmap @param {number} id @returns {boolean} */
function bitmapHas(bitmap, id) {
  const word = bitmap[id >>> 5];
  return word !== undefined && (word & (1 << (id & 31))) !== 0;
}

/** @param {PostingList} left @param {PostingList} right @returns {PostingList | null} */
function bitmapSetOperation(left, right, operation) {
  if (left._bitmap === null && right._bitmap === null) return null;
  if (left._bitmap !== null && right._bitmap !== null) {
    const a = left._bitmap;
    const b = right._bitmap;
    const length = operation === 'union'
      ? Math.max(a.length, b.length)
      : operation === 'difference' ? a.length : Math.min(a.length, b.length);
    const bitmap = new Uint32Array(length);
    let size = 0;
    for (let index = 0; index < length; index += 1) {
      const aWord = a[index] ?? 0;
      const bWord = b[index] ?? 0;
      const word = operation === 'union'
        ? aWord | bWord
        : operation === 'difference' ? aWord & ~bWord : aWord & bWord;
      bitmap[index] = word;
      size += populationCount(word);
    }
    return fromBitmap(bitmap, size);
  }

  const arrayList = left._bitmap === null ? left : right;
  const bitmapList = left._bitmap === null ? right : left;
  const ids = arrayList._ids;
  const source = bitmapList._bitmap;
  if (operation === 'intersect') {
    return fromSortedIds(ids.filter((id) => bitmapHas(source, id)));
  }
  if (operation === 'difference' && left._bitmap === null) {
    return fromSortedIds(ids.filter((id) => !bitmapHas(source, id)));
  }

  const bitmapLength = operation === 'union' && ids.length > 0
    ? Math.max(source.length, (ids[ids.length - 1] >>> 5) + 1)
    : source.length;
  if (operation === 'union' && !efficientBitmap(left._size + right._size, bitmapLength)) return null;
  const bitmap = new Uint32Array(bitmapLength);
  bitmap.set(source);
  let size = bitmapList._size;
  if (operation === 'union') {
    for (const id of ids) {
      const wordIndex = id >>> 5;
      const mask = 1 << (id & 31);
      if ((bitmap[wordIndex] & mask) === 0) {
        bitmap[wordIndex] |= mask;
        size += 1;
      }
    }
  } else {
    for (const id of ids) {
      const wordIndex = id >>> 5;
      const mask = 1 << (id & 31);
      if ((bitmap[wordIndex] & mask) !== 0) {
        bitmap[wordIndex] &= ~mask;
        size -= 1;
      }
    }
  }
  return fromBitmap(bitmap, size);
}

export class PostingList {
  /** @param {Iterable<number>} [ids=[]] */
  constructor(ids = []) {
    if (ids == null || typeof ids[Symbol.iterator] !== 'function') {
      throw new TypeError('posting list IDs must be iterable');
    }

    /** @type {number[]} */
    this._ids = [];
    /** @type {Uint32Array | null} */
    this._bitmap = null;
    this._size = 0;

    for (const id of ids) {
      this._ids.push(validateSeriesId(id));
    }
    this._ids.sort((left, right) => left - right);
    let write = 0;
    for (let read = 0; read < this._ids.length; read += 1) {
      if (read === 0 || this._ids[read] !== this._ids[read - 1]) {
        this._ids[write] = this._ids[read];
        write += 1;
      }
    }
    this._ids.length = write;
    this._size = write;
    if (write > ARRAY_CONTAINER_LIMIT) {
      this._convertToBitmap();
    }
  }

  /** @returns {number} */
  get size() {
    return this._size;
  }

  /** @returns {'array' | 'bitmap'} */
  get containerType() {
    return this._bitmap === null ? 'array' : 'bitmap';
  }

  /** @returns {'array' | 'bitmap'} */
  get container() {
    return this.containerType;
  }

  /** @returns {boolean} */
  get isBitmap() {
    return this._bitmap !== null;
  }

  /** @returns {void} */
  _convertToBitmap() {
    if (this._bitmap !== null) return;
    const maximum = this._ids.length === 0 ? 0 : this._ids[this._ids.length - 1];
    const words = this._ids.length === 0 ? 0 : (maximum >>> 5) + 1;
    if (!efficientBitmap(this._size, words)) return;
    const bitmap = new Uint32Array(words);
    for (const id of this._ids) {
      bitmap[id >>> 5] |= 1 << (id & 31);
    }
    this._bitmap = bitmap;
    this._ids = [];
  }

  /** @param {number} id @returns {PostingList} */
  add(id) {
    validateSeriesId(id);
    if (this._bitmap !== null) {
      const wordIndex = id >>> 5;
      if (wordIndex >= this._bitmap.length
        && !efficientBitmap(this._size + 1, wordIndex + 1)) {
        this._ids = this._bitmapToArray();
        this._bitmap = null;
      } else {
        if (wordIndex >= this._bitmap.length) {
          const expanded = new Uint32Array(wordIndex + 1);
          expanded.set(this._bitmap);
          this._bitmap = expanded;
        }
        const mask = 1 << (id & 31);
        if ((this._bitmap[wordIndex] & mask) === 0) {
          this._bitmap[wordIndex] |= mask;
          this._size += 1;
        }
        return this;
      }
    }

    let low = 0;
    let high = this._ids.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this._ids[middle] < id) low = middle + 1;
      else high = middle;
    }
    if (this._ids[low] === id) return this;
    this._ids.splice(low, 0, id);
    this._size += 1;
    if (this._size > ARRAY_CONTAINER_LIMIT) {
      this._convertToBitmap();
    }
    return this;
  }

  /** @param {number} id @returns {boolean} */
  has(id) {
    validateSeriesId(id);
    if (this._bitmap !== null) {
      const word = this._bitmap[id >>> 5];
      return word !== undefined && (word & (1 << (id & 31))) !== 0;
    }
    let low = 0;
    let high = this._ids.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this._ids[middle] < id) low = middle + 1;
      else high = middle;
    }
    return this._ids[low] === id;
  }

  /** @param {number} id @returns {boolean} */
  remove(id) {
    validateSeriesId(id);
    if (this._bitmap !== null) {
      const wordIndex = id >>> 5;
      const mask = 1 << (id & 31);
      if ((this._bitmap[wordIndex] & mask) === 0) return false;
      this._bitmap[wordIndex] &= ~mask;
      this._size -= 1;
      if (!efficientBitmap(this._size, this._bitmap.length)) {
        const ids = this._bitmapToArray();
        this._bitmap = null;
        this._ids = ids;
      }
      return true;
    }

    let low = 0;
    let high = this._ids.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this._ids[middle] < id) low = middle + 1;
      else high = middle;
    }
    if (this._ids[low] !== id) return false;
    this._ids.splice(low, 1);
    this._size -= 1;
    return true;
  }

  /** @param {number} id @returns {boolean} */
  delete(id) {
    return this.remove(id);
  }

  /** @returns {PostingList} */
  compact() {
    if (this._bitmap !== null && !efficientBitmap(this._size, this._bitmap.length)) {
      const ids = this._bitmapToArray();
      this._bitmap = null;
      this._ids = ids;
    }
    return this;
  }

  /** @returns {Generator<number, void, undefined>} */
  *_sortedIds() {
    if (this._bitmap === null) {
      yield* this._ids;
      return;
    }
    for (let wordIndex = 0; wordIndex < this._bitmap.length; wordIndex += 1) {
      let word = this._bitmap[wordIndex];
      while (word !== 0) {
        const lowest = word & -word;
        const bit = 31 - Math.clz32(lowest);
        yield wordIndex * 32 + bit;
        word = (word ^ lowest) >>> 0;
      }
    }
  }

  /** @returns {number[]} */
  _bitmapToArray() {
    return [...this._sortedIds()];
  }

  /** @returns {number[]} */
  toArray() {
    return this._bitmap === null ? this._ids.slice() : this._bitmapToArray();
  }

  /** @returns {Iterator<number>} */
  [Symbol.iterator]() {
    return this.toArray()[Symbol.iterator]();
  }

  /**
   * @param {PostingList} left
   * @param {PostingList} right
   * @returns {PostingList}
   */
  static intersect(left, right) {
    assertPostingList(left, 'left posting list');
    assertPostingList(right, 'right posting list');
    const optimized = bitmapSetOperation(left, right, 'intersect');
    if (optimized !== null) return optimized;
    const a = setOperationIds(left);
    const b = setOperationIds(right);
    const result = [];
    let aIndex = 0;
    let bIndex = 0;
    while (aIndex < a.length && bIndex < b.length) {
      if (a[aIndex] === b[bIndex]) {
        result.push(a[aIndex]);
        aIndex += 1;
        bIndex += 1;
      } else if (a[aIndex] < b[bIndex]) {
        aIndex += 1;
      } else {
        bIndex += 1;
      }
    }
    return fromSortedIds(result);
  }

  /**
   * @param {PostingList} left
   * @param {PostingList} right
   * @returns {PostingList}
   */
  static union(left, right) {
    assertPostingList(left, 'left posting list');
    assertPostingList(right, 'right posting list');
    const optimized = bitmapSetOperation(left, right, 'union');
    if (optimized !== null) return optimized;
    const a = setOperationIds(left);
    const b = setOperationIds(right);
    const result = [];
    let aIndex = 0;
    let bIndex = 0;
    while (aIndex < a.length || bIndex < b.length) {
      if (aIndex >= a.length) {
        result.push(b[bIndex]);
        bIndex += 1;
      } else if (bIndex >= b.length) {
        result.push(a[aIndex]);
        aIndex += 1;
      } else if (a[aIndex] < b[bIndex]) {
        result.push(a[aIndex]);
        aIndex += 1;
      } else if (b[bIndex] < a[aIndex]) {
        result.push(b[bIndex]);
        bIndex += 1;
      } else {
        result.push(a[aIndex]);
        aIndex += 1;
        bIndex += 1;
      }
    }
    return fromSortedIds(result);
  }

  /**
   * @param {PostingList} left
   * @param {PostingList} right
   * @returns {PostingList}
   */
  static difference(left, right) {
    assertPostingList(left, 'left posting list');
    assertPostingList(right, 'right posting list');
    const optimized = bitmapSetOperation(left, right, 'difference');
    if (optimized !== null) return optimized;
    const a = setOperationIds(left);
    const b = setOperationIds(right);
    const result = [];
    let aIndex = 0;
    let bIndex = 0;
    while (aIndex < a.length) {
      while (bIndex < b.length && b[bIndex] < a[aIndex]) bIndex += 1;
      if (bIndex >= b.length || a[aIndex] !== b[bIndex]) {
        result.push(a[aIndex]);
      }
      aIndex += 1;
    }
    return fromSortedIds(result);
  }

  /** @param {Iterable<PostingList>} lists @returns {PostingList} */
  static unionAll(lists) {
    if (lists == null || typeof lists[Symbol.iterator] !== 'function') {
      throw new TypeError('posting lists must be iterable');
    }
    const sources = [];
    for (const list of lists) {
      assertPostingList(list, 'posting list');
      sources.push(list);
    }
    if (sources.length === 0) return fromSortedIds([]);
    if (sources.length === 1) return fromSortedIds(sources[0].toArray());
    if (sources.length === 2) return PostingList.union(sources[0], sources[1]);

    const heap = [];
    for (const source of sources) {
      const ids = source._sortedIds();
      const first = ids.next();
      if (!first.done) unionHeapPush(heap, { value: first.value, ids });
    }
    const unique = [];
    let previous = -1;
    while (heap.length > 0) {
      const entry = unionHeapPop(heap);
      if (entry.value !== previous) {
        unique.push(entry.value);
        previous = entry.value;
      }
      const next = entry.ids.next();
      if (!next.done) {
        entry.value = next.value;
        unionHeapPush(heap, entry);
      }
    }
    return fromSortedIds(unique);
  }

  /** @param {PostingList} other @returns {PostingList} */
  intersect(other) {
    return PostingList.intersect(this, other);
  }

  /** @param {PostingList} other @returns {PostingList} */
  union(other) {
    return PostingList.union(this, other);
  }

  /** @param {PostingList} other @returns {PostingList} */
  difference(other) {
    return PostingList.difference(this, other);
  }

  /** @returns {Uint8Array} */
  serialize() {
    let payloadLength = 0;
    let previous = 0;
    let first = true;
    for (const id of this._sortedIds()) {
      const delta = first ? id : id - previous;
      payloadLength += varintLength(delta);
      previous = id;
      first = false;
    }

    const bytes = new Uint8Array(POSTING_HEADER_BYTES + payloadLength + POSTING_CHECKSUM_BYTES);
    bytes.set(POSTING_MAGIC, 0);
    bytes[4] = POSTING_VERSION;
    bytes[5] = this.containerType === 'bitmap' ? 1 : 0;
    const view = new DataView(bytes.buffer);
    view.setUint32(8, this._size, false);
    view.setUint32(12, payloadLength, false);
    let offset = POSTING_HEADER_BYTES;
    previous = 0;
    first = true;
    for (const id of this._sortedIds()) {
      const delta = first ? id : id - previous;
      offset = writeVarint(bytes, offset, delta);
      previous = id;
      first = false;
    }
    view.setUint32(bytes.length - 4, crc32c(bytes.subarray(0, -4)), false);
    return bytes;
  }

  /** @returns {Uint8Array} */
  toBuffer() {
    return this.serialize();
  }

  /** @param {Uint8Array} bytes @returns {PostingList} */
  static deserialize(bytes) {
    assertBytes(bytes, 'serialized posting list');
    if (bytes.length < POSTING_HEADER_BYTES + POSTING_CHECKSUM_BYTES) {
      throw new RangeError('truncated posting list header');
    }
    for (let index = 0; index < POSTING_MAGIC.length; index += 1) {
      if (bytes[index] !== POSTING_MAGIC[index]) {
        throw new RangeError('invalid posting list magic');
      }
    }
    if (bytes[4] !== POSTING_VERSION) {
      throw new RangeError(`unsupported posting list version: ${bytes[4]}`);
    }
    if (bytes[5] > 1 || bytes[6] !== 0 || bytes[7] !== 0) {
      throw new RangeError('invalid posting list flags');
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(8, false);
    const payloadLength = view.getUint32(12, false);
    const expectedLength = POSTING_HEADER_BYTES + payloadLength + POSTING_CHECKSUM_BYTES;
    if (bytes.length !== expectedLength) {
      throw new RangeError('posting list length mismatch');
    }
    const checksumOffset = bytes.length - POSTING_CHECKSUM_BYTES;
    const expectedChecksum = view.getUint32(checksumOffset, false);
    const actualChecksum = crc32c(bytes.subarray(0, checksumOffset));
    if (actualChecksum !== expectedChecksum) {
      throw new RangeError(`posting list checksum mismatch: expected ${expectedChecksum}, got ${actualChecksum}`);
    }

    const ids = [];
    let previous = 0;
    let offset = POSTING_HEADER_BYTES;
    const payloadEnd = POSTING_HEADER_BYTES + payloadLength;
    for (let index = 0; index < count; index += 1) {
      const decoded = decodeVarint(bytes, offset, payloadEnd);
      offset = decoded.offset;
      if (index > 0 && decoded.value === 0) {
        throw new RangeError('posting list IDs are not strictly increasing');
      }
      const id = index === 0 ? decoded.value : previous + decoded.value;
      if (id > MAX_UINT32) {
        throw new RangeError('posting list ID exceeds uint32');
      }
      ids.push(id);
      previous = id;
    }
    if (offset !== payloadEnd) {
      throw new RangeError('trailing bytes in posting list payload');
    }
    return fromSortedIds(ids);
  }

  /** @param {Uint8Array} bytes @returns {PostingList} */
  static fromBuffer(bytes) {
    return PostingList.deserialize(bytes);
  }
}

/**
 * @param {unknown} labels
 * @returns {Array<readonly [string, unknown]>}
 */
function labelEntries(labels) {
  if (labels instanceof Map) return Array.from(labels.entries());
  if (labels !== null && typeof labels === 'object' && typeof labels[Symbol.iterator] === 'function') {
    return Array.from(/** @type {Iterable<readonly [string, unknown]>} */ (labels));
  }
  if (labels !== null && typeof labels === 'object') {
    return Object.entries(labels);
  }
  throw new TypeError('labels must be an object, Map, or iterable of name/value pairs');
}

/** @param {unknown} labels @returns {Record<string, string>} */
export function normalizeLabelSet(labels) {
  if (labels !== null && typeof labels === 'object'
    && !(labels instanceof Map) && typeof labels[Symbol.iterator] !== 'function') {
    const names = Object.keys(labels);
    let sorted = true;
    for (let index = 0; index < names.length; index += 1) {
      const value = labels[names[index]];
      if (typeof value !== 'string') {
        throw new TypeError('label names and values must be strings');
      }
      if (index > 0 && names[index - 1] > names[index]) sorted = false;
    }
    if (!sorted) names.sort();
    const normalized = {};
    for (const name of names) {
      Object.defineProperty(normalized, name, {
        value: labels[name],
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return normalized;
  }

  const entries = labelEntries(labels);
  const seen = new Set();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new TypeError('each label entry must be a name/value pair');
    }
    const [name, value] = entry;
    if (typeof name !== 'string' || typeof value !== 'string') {
      throw new TypeError('label names and values must be strings');
    }
    if (seen.has(name)) {
      throw new RangeError(`duplicate label name: ${name}`);
    }
    seen.add(name);
  }
  entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const normalized = {};
  for (const [name, value] of entries) {
    Object.defineProperty(normalized, name, {
      value: /** @type {string} */ (value),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return normalized;
}

export const normalizeLabels = normalizeLabelSet;

/** @param {Record<string, string>} labels @returns {string} */
function canonicalKeyFromNormalized(labels) {
  const names = Object.keys(labels);
  let sorted = true;
  for (let index = 0; index < names.length; index += 1) {
    if (typeof labels[names[index]] !== 'string') {
      throw new TypeError('label names and values must be strings');
    }
    if (index > 0 && names[index - 1] > names[index]) sorted = false;
  }
  if (!sorted) names.sort();
  let key = '';
  for (let index = 0; index < names.length; index += 1) {
    if (index > 0) key += ',';
    const name = /[\u0000-\u001f\u007f",=\\]/u.test(names[index])
      ? JSON.stringify(names[index])
      : names[index];
    key += `${name}=${JSON.stringify(labels[names[index]])}`;
  }
  return key;
}

/** @param {unknown} labels @returns {string} */
export function canonicalSeriesKey(labels) {
  if (labels !== null && typeof labels === 'object'
    && !(labels instanceof Map) && typeof labels[Symbol.iterator] !== 'function') {
    return canonicalKeyFromNormalized(/** @type {Record<string, string>} */ (labels));
  }
  return canonicalKeyFromNormalized(normalizeLabelSet(labels));
}

export const canonicalizeLabelSet = canonicalSeriesKey;
export const encodeSeriesKey = canonicalSeriesKey;

/** @param {string} value @returns {string} */
export function fnv1a(value) {
  if (typeof value !== 'string') throw new TypeError('fingerprint input must be a string');
  let hash = 0x811c9dc5;
  for (const byte of textEncoder.encode(value)) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** @param {unknown} labels @returns {string} */
export function fingerprintLabels(labels) {
  return fnv1a(canonicalSeriesKey(labels));
}

export const seriesFingerprint = fingerprintLabels;

/**
 * @typedef {'=' | '!=' | '=~' | '!~'} MatcherOperator
 * @typedef {{ label: string, operator: MatcherOperator, value: string }} LabelMatcher
 * @typedef {{ matcher: LabelMatcher, regex: RegExp | null }} CompiledMatcher
 */

/** @param {string} pattern */
function assertSafeRegex(pattern) {
  const groups = [];
  let escaped = false;
  let inClass = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (escaped) {
      if (/^[1-9]$/u.test(character) || (character === 'k' && pattern[index + 1] === '<')) {
        throw new RangeError('regular expression backreferences are not allowed');
      }
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (character === ']') inClass = false;
      continue;
    }
    if (character === '[') {
      inClass = true;
      continue;
    }
    if (character === '(') {
      groups.push({ alternation: false, quantified: false });
      continue;
    }
    if (character === ')') {
      const group = groups.pop();
      const next = pattern[index + 1];
      const repeated = next === '*' || next === '+' || next === '?' || next === '{';
      if (repeated && group !== undefined && (group.alternation || group.quantified)) {
        throw new RangeError('regular expression contains an unsafe repeated group');
      }
      if (group !== undefined && groups.length > 0) {
        const parent = groups.at(-1);
        if (group.alternation) parent.alternation = true;
        if (group.quantified) parent.quantified = true;
      }
      continue;
    }
    if (groups.length === 0) continue;
    const group = groups.at(-1);
    if (character === '|') group.alternation = true;
    if (character === '*' || character === '+' || (character === '?' && pattern[index - 1] !== '(')) {
      group.quantified = true;
    }
    if (character === '{' && /^\{\d+(?:,\d*)?\}/u.test(pattern.slice(index))) {
      group.quantified = true;
    }
  }
}

export class InvertedIndex {
  /**
   * @param {{ maxRegexLength?: number, regexCacheSize?: number }} [options={}]
   */
  constructor(options = {}) {
    const maxRegexLength = options.maxRegexLength ?? DEFAULT_MAX_REGEX_LENGTH;
    const regexCacheSize = options.regexCacheSize ?? 256;
    if (!Number.isSafeInteger(maxRegexLength) || maxRegexLength < 0) {
      throw new RangeError('maxRegexLength must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(regexCacheSize) || regexCacheSize < 0) {
      throw new RangeError('regexCacheSize must be a non-negative safe integer');
    }

    /** @type {Map<string, PostingList>} */
    this.postings = new Map();
    /** @type {Map<string, Set<string>>} */
    this.labelValuesByName = new Map();
    this.allSeries = new PostingList();
    /** @type {Map<number, Record<string, string>>} */
    this.series = new Map();
    /** @type {Map<string, number>} */
    this.seriesByKey = new Map();
    /** @type {Map<number, string>} */
    this.seriesKeys = new Map();
    /** @type {Map<string, RegExp>} */
    this.regexCache = new Map();
    this.nextSeriesId = 0;
    this.maxRegexLength = maxRegexLength;
    this.regexCacheSize = regexCacheSize;
  }

  /** @param {string} name @param {string} value @returns {string} */
  static postingKey(name, value) {
    return JSON.stringify([name, value]);
  }

  /** @param {unknown} labels @returns {number} */
  getOrCreateSeries(labels) {
    const plainObject = labels !== null && typeof labels === 'object'
      && !(labels instanceof Map) && typeof labels[Symbol.iterator] !== 'function';
    const normalized = plainObject ? null : normalizeLabelSet(labels);
    const key = canonicalKeyFromNormalized(plainObject ? labels : normalized);
    const existing = this.seriesByKey.get(key);
    if (existing !== undefined) return existing;
    const storedLabels = normalized ?? normalizeLabelSet(labels);
    if (this.nextSeriesId > MAX_UINT32) {
      throw new RangeError('no unsigned 32-bit series IDs remain');
    }

    const id = this.nextSeriesId;
    this.nextSeriesId += 1;
    this.series.set(id, storedLabels);
    this.seriesByKey.set(key, id);
    this.seriesKeys.set(id, key);
    this.allSeries.add(id);
    for (const [name, value] of Object.entries(storedLabels)) {
      const postingKey = InvertedIndex.postingKey(name, value);
      let posting = this.postings.get(postingKey);
      if (posting === undefined) {
        posting = new PostingList();
        this.postings.set(postingKey, posting);
      }
      posting.add(id);
      let values = this.labelValuesByName.get(name);
      if (values === undefined) {
        values = new Set();
        this.labelValuesByName.set(name, values);
      }
      values.add(value);
    }
    return id;
  }

  /** @param {number} id @returns {Record<string, string> | undefined} */
  getSeriesLabels(id) {
    validateSeriesId(id);
    const labels = this.series.get(id);
    return labels === undefined ? undefined : { ...labels };
  }

  /** @param {Iterable<number> | number} ids @returns {number} */
  deleteSeries(ids) {
    const requested = typeof ids === 'number' ? [ids] : ids;
    if (requested == null || typeof requested === 'string' || typeof requested[Symbol.iterator] !== 'function') {
      throw new TypeError('series IDs must be an unsigned 32-bit integer or iterable');
    }
    const unique = new Set();
    for (const id of requested) unique.add(validateSeriesId(id));

    let deleted = 0;
    for (const id of unique) {
      const labels = this.series.get(id);
      if (labels === undefined) continue;
      for (const [name, value] of Object.entries(labels)) {
        const postingKey = InvertedIndex.postingKey(name, value);
        const posting = this.postings.get(postingKey);
        posting.remove(id);
        if (posting.size === 0) {
          this.postings.delete(postingKey);
          const values = this.labelValuesByName.get(name);
          values.delete(value);
          if (values.size === 0) this.labelValuesByName.delete(name);
        }
      }
      this.allSeries.remove(id);
      this.series.delete(id);
      this.seriesByKey.delete(this.seriesKeys.get(id));
      this.seriesKeys.delete(id);
      deleted += 1;
    }
    return deleted;
  }

  /** @returns {InvertedIndex} */
  compactPostings() {
    for (const [key, posting] of this.postings) {
      if (posting.size === 0) {
        this.postings.delete(key);
      } else {
        posting.compact();
      }
    }
    this.allSeries.compact();
    return this;
  }

  /** @param {unknown} input @returns {LabelMatcher} */
  _normalizeMatcher(input) {
    if (input === null || typeof input !== 'object') {
      throw new TypeError('label matcher must be an object');
    }
    const candidate = /** @type {{ label?: unknown, name?: unknown, operator?: unknown, op?: unknown, value?: unknown }} */ (input);
    const label = candidate.label ?? candidate.name;
    const operator = candidate.operator ?? candidate.op;
    if (typeof label !== 'string' || typeof operator !== 'string' || typeof candidate.value !== 'string') {
      throw new TypeError('label matcher requires string label, operator, and value fields');
    }
    if (!['=', '!=', '=~', '!~'].includes(operator)) {
      throw new RangeError(`unsupported label matcher operator: ${operator}`);
    }
    return { label, operator: /** @type {MatcherOperator} */ (operator), value: candidate.value };
  }

  /** @param {string} pattern @returns {RegExp} */
  _compileRegex(pattern) {
    if (pattern.length > this.maxRegexLength) {
      throw new RangeError(`regular expression exceeds ${this.maxRegexLength} characters`);
    }
    assertSafeRegex(pattern);
    const cached = this.regexCache.get(pattern);
    if (cached !== undefined) {
      this.regexCache.delete(pattern);
      this.regexCache.set(pattern, cached);
      return cached;
    }
    const regex = new RegExp(`^(?:${pattern})$`, 'u');
    if (this.regexCacheSize > 0) {
      this.regexCache.set(pattern, regex);
      if (this.regexCache.size > this.regexCacheSize) {
        this.regexCache.delete(this.regexCache.keys().next().value);
      }
    }
    return regex;
  }

  /** @param {Iterable<unknown>} matchers @returns {CompiledMatcher[]} */
  _compileMatchers(matchers) {
    if (matchers == null || typeof matchers[Symbol.iterator] !== 'function') {
      throw new TypeError('label matchers must be iterable');
    }
    return Array.from(matchers, (input) => {
      const matcher = this._normalizeMatcher(input);
      return {
        matcher,
        regex: matcher.operator === '=~' || matcher.operator === '!~'
          ? this._compileRegex(matcher.value)
          : null,
      };
    });
  }

  /** @param {string} name @param {string} value @returns {PostingList} */
  _exactNonEmptyPostings(name, value) {
    return this.postings.get(InvertedIndex.postingKey(name, value)) ?? new PostingList();
  }

  /** @param {CompiledMatcher} compiled @returns {PostingList} */
  _positivePostings({ matcher, regex }) {
    const { label, value } = matcher;
    const values = this.labelValuesByName.get(label) ?? new Set();
    if (matcher.operator === '=' || matcher.operator === '!=') {
      if (value !== '') return this._exactNonEmptyPostings(label, value);
      const nonEmpty = [];
      for (const candidate of values) {
        if (candidate !== '') nonEmpty.push(this._exactNonEmptyPostings(label, candidate));
      }
      return PostingList.difference(this.allSeries, PostingList.unionAll(nonEmpty));
    }

    const matching = [];
    const all = [];
    for (const candidate of values) {
      const posting = this._exactNonEmptyPostings(label, candidate);
      all.push(posting);
      if (regex.test(candidate)) matching.push(posting);
    }
    const matchingPostings = PostingList.unionAll(matching);
    if (!regex.test('')) return matchingPostings;
    const missing = PostingList.difference(this.allSeries, PostingList.unionAll(all));
    return PostingList.union(missing, matchingPostings);
  }

  /** @param {Iterable<unknown>} [matchers=[]] @returns {number[]} */
  findSeries(matchers = []) {
    const compiled = this._compileMatchers(matchers);
    const positives = [];
    const negatives = [];
    for (let order = 0; order < compiled.length; order += 1) {
      const entry = compiled[order];
      const postings = this._positivePostings(entry);
      if (entry.matcher.operator === '=' || entry.matcher.operator === '=~') {
        positives.push({ postings, order });
      } else {
        negatives.push({ postings, order });
      }
    }
    positives.sort((left, right) => left.postings.size - right.postings.size || left.order - right.order);
    negatives.sort((left, right) => right.postings.size - left.postings.size || left.order - right.order);

    let result;
    if (positives.length === 0) {
      result = fromSortedIds(this.allSeries.toArray());
    } else {
      result = positives[0].postings;
      for (let index = 1; index < positives.length && result.size > 0; index += 1) {
        result = PostingList.intersect(result, positives[index].postings);
      }
    }
    for (const { postings } of negatives) {
      if (result.size === 0) break;
      result = PostingList.difference(result, postings);
    }
    return result.toArray();
  }

  /** @returns {string[]} */
  labelNames() {
    return Array.from(this.labelValuesByName.keys()).sort();
  }

  /** @param {string} name @param {Iterable<unknown>} [matchers=[]] @returns {string[]} */
  labelValues(name, matchers = []) {
    if (typeof name !== 'string') throw new TypeError('label name must be a string');
    const ids = this.findSeries(matchers);
    const values = new Set();
    for (const id of ids) {
      const labels = this.series.get(id);
      if (Object.hasOwn(labels, name)) values.add(labels[name]);
    }
    return Array.from(values).sort();
  }

  /** @returns {{ seriesCount: number, labelNameCount: number, labelValueCount: number, postingListCount: number, postingEntryCount: number, deletedSeriesCount: number, regexCacheSize: number }} */
  stats() {
    let labelValueCount = 0;
    for (const values of this.labelValuesByName.values()) labelValueCount += values.size;
    let postingEntryCount = 0;
    for (const posting of this.postings.values()) postingEntryCount += posting.size;
    return {
      seriesCount: this.series.size,
      labelNameCount: this.labelValuesByName.size,
      labelValueCount,
      postingListCount: this.postings.size,
      postingEntryCount,
      deletedSeriesCount: this.nextSeriesId - this.series.size,
      regexCacheSize: this.regexCache.size,
    };
  }
}
