// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { crc32c } from '../storage/crc32.mjs';
import { syncDirectory } from '../common/utils.mjs';

export const PAGE_SIZE = 4096;
export const PAGE_HEADER_SIZE = 32;
export const PAGE_DATA_SIZE = PAGE_SIZE - PAGE_HEADER_SIZE;
export const HEADER_SIZE = PAGE_HEADER_SIZE;
export const PAGE_MAGIC = 0x50424741;
export const BTREE_FILE_MAGIC = 0x42544541;
export const PAGE_FORMAT_VERSION = 1;
export const METADATA_PAGE_COUNT = 2;
export const METADATA_PAYLOAD_SIZE = 48;
export const NO_PAGE = 0;

export const PAGE_TYPE_METADATA = 1;
export const PAGE_TYPE_FREE = 2;
export const PAGE_TYPE_LEAF = 3;
export const PAGE_TYPE_INTERNAL = 4;
export const PAGE_TYPE_DATA = 255;

const CHECKSUM_OFFSET = 16;
const MAX_PAGE_ID = 0xffffffff;

/** @typedef {{ rootPageId: number, freeHead: number, nextPageId: number,
 *   height: number, entryCount: number, generation: number }} PageFileMetadata */

export class PageFileError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class PageFileClosedError extends PageFileError {
  constructor() {
    super('PageFile is closed');
  }
}

export class PageCorruptionError extends PageFileError {
  /** @param {string} message @param {number | null} [pageId] */
  constructor(message, pageId = null) {
    super(message);
    this.pageId = pageId;
  }
}

export class PageChecksumError extends PageCorruptionError {
  /** @param {number} pageId @param {number} expected @param {number} actual */
  constructor(pageId, expected, actual) {
    super(`Page ${pageId} checksum mismatch: expected ${expected}, got ${actual}`, pageId);
    this.expected = expected;
    this.actual = actual;
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertPageId(value, name = 'pageId') {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_PAGE_ID) {
    throw new RangeError(`${name} must be an unsigned 32-bit integer`);
  }
}

/** @param {number} value @param {string} name */
function assertUint32(value, name) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_PAGE_ID) {
    throw new RangeError(`${name} must be an unsigned 32-bit integer`);
  }
}

/** @param {number} value @param {string} name */
function assertSafeCount(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** @param {number} pageId @param {number} nextPageId */
function isValidPageReference(pageId, nextPageId) {
  return pageId === NO_PAGE || (pageId >= METADATA_PAGE_COUNT && pageId < nextPageId);
}

/** @param {Buffer | Uint8Array} page @returns {Buffer} */
function checksumInput(page) {
  const copy = Buffer.from(page);
  copy.writeUInt32LE(0, CHECKSUM_OFFSET);
  return copy;
}

/** @param {Buffer | Uint8Array} page @returns {number} */
export function pageChecksum(page) {
  if (!(page instanceof Uint8Array) || page.length !== PAGE_SIZE) {
    throw new RangeError(`A page must contain exactly ${PAGE_SIZE} bytes`);
  }
  return crc32c(checksumInput(page));
}

/**
 * Encodes and checksums one fixed-size page.
 * @param {number} pageId
 * @param {number} type
 * @param {Uint8Array} [payload]
 * @returns {Buffer}
 */
export function encodePage(pageId, type, payload = new Uint8Array(0)) {
  assertPageId(pageId);
  if (!Number.isInteger(type) || type < 0 || type > 0xff) {
    throw new RangeError('Page type must be an unsigned byte');
  }
  if (!(payload instanceof Uint8Array) || payload.length > PAGE_DATA_SIZE) {
    throw new RangeError(`Page payload cannot exceed ${PAGE_DATA_SIZE} bytes`);
  }
  const page = Buffer.alloc(PAGE_SIZE);
  page.writeUInt32LE(PAGE_MAGIC, 0);
  page.writeUInt8(PAGE_FORMAT_VERSION, 4);
  page.writeUInt8(type, 5);
  page.writeUInt16LE(0, 6);
  page.writeUInt32LE(pageId, 8);
  page.writeUInt32LE(payload.length, 12);
  page.set(payload, PAGE_HEADER_SIZE);
  page.writeUInt32LE(pageChecksum(page), CHECKSUM_OFFSET);
  return page;
}

/**
 * Validates page magic, version, identity, bounds, and CRC32C.
 * @param {Uint8Array} page
 * @param {number} [expectedPageId]
 * @returns {{ pageId: number, type: number, flags: number, payload: Buffer }}
 */
export function decodePage(page, expectedPageId) {
  if (!(page instanceof Uint8Array) || page.length !== PAGE_SIZE) {
    throw new PageCorruptionError(`A page must contain exactly ${PAGE_SIZE} bytes`);
  }
  const buffer = Buffer.from(page.buffer, page.byteOffset, page.byteLength);
  const pageId = buffer.readUInt32LE(8);
  if (expectedPageId !== undefined && pageId !== expectedPageId) {
    throw new PageCorruptionError(`Page identity mismatch: expected ${expectedPageId}, got ${pageId}`, expectedPageId);
  }
  if (buffer.readUInt32LE(0) !== PAGE_MAGIC) {
    throw new PageCorruptionError(`Page ${pageId} has invalid header magic`, pageId);
  }
  if (buffer.readUInt8(4) !== PAGE_FORMAT_VERSION) {
    throw new PageCorruptionError(`Page ${pageId} has unsupported format version`, pageId);
  }
  const payloadLength = buffer.readUInt32LE(12);
  if (payloadLength > PAGE_DATA_SIZE) {
    throw new PageCorruptionError(`Page ${pageId} has an invalid payload length`, pageId);
  }
  const expected = buffer.readUInt32LE(CHECKSUM_OFFSET);
  const actual = pageChecksum(buffer);
  if (actual !== expected) {
    throw new PageChecksumError(pageId, expected, actual);
  }
  return {
    pageId,
    type: buffer.readUInt8(5),
    flags: buffer.readUInt16LE(6),
    payload: buffer.subarray(PAGE_HEADER_SIZE, PAGE_HEADER_SIZE + payloadLength),
  };
}

/** @param {PageFileMetadata} metadata @param {number} pageId */
function encodeMetadataPage(metadata, pageId) {
  const payload = Buffer.alloc(METADATA_PAYLOAD_SIZE);
  payload.writeUInt32LE(BTREE_FILE_MAGIC, 0);
  payload.writeUInt32LE(PAGE_SIZE, 4);
  payload.writeUInt32LE(metadata.rootPageId, 8);
  payload.writeUInt32LE(metadata.freeHead, 12);
  payload.writeUInt32LE(metadata.nextPageId, 16);
  payload.writeUInt32LE(metadata.height, 20);
  payload.writeBigUInt64LE(BigInt(metadata.entryCount), 24);
  payload.writeBigUInt64LE(BigInt(metadata.generation), 32);
  return encodePage(pageId, PAGE_TYPE_METADATA, payload);
}

/** @param {Uint8Array} page @param {number} pageId @returns {PageFileMetadata} */
function decodeMetadataPage(page, pageId) {
  const decoded = decodePage(page, pageId);
  if (decoded.type !== PAGE_TYPE_METADATA || decoded.payload.length !== METADATA_PAYLOAD_SIZE) {
    throw new PageCorruptionError(`Page ${pageId} is not a valid metadata page`, pageId);
  }
  const payload = decoded.payload;
  if (payload.readUInt32LE(0) !== BTREE_FILE_MAGIC || payload.readUInt32LE(4) !== PAGE_SIZE) {
    throw new PageCorruptionError(`Page ${pageId} has invalid B+Tree file metadata`, pageId);
  }
  const entryCount = payload.readBigUInt64LE(24);
  const generation = payload.readBigUInt64LE(32);
  if (entryCount > BigInt(Number.MAX_SAFE_INTEGER) || generation > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PageCorruptionError(`Page ${pageId} metadata exceeds the safe-integer range`, pageId);
  }
  return {
    rootPageId: payload.readUInt32LE(8),
    freeHead: payload.readUInt32LE(12),
    nextPageId: payload.readUInt32LE(16),
    height: payload.readUInt32LE(20),
    entryCount: Number(entryCount),
    generation: Number(generation),
  };
}

export class PageFile {
  /**
   * @param {string} path
   * @param {{ syncOnWrite?: boolean }} [options]
   */
  constructor(path, options = {}) {
    if (typeof path !== 'string' || path.length === 0) {
      throw new TypeError('PageFile path must be a non-empty string');
    }
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('PageFile options must be an object');
    }
    this.path = resolve(path);
    this.syncOnWrite = options.syncOnWrite ?? false;
    if (typeof this.syncOnWrite !== 'boolean') {
      throw new TypeError('syncOnWrite must be a boolean');
    }
    this._handle = null;
    this._metadata = null;
    this._metadataDirty = false;
    this._tail = Promise.resolve();
    this._closePromise = null;
    this._metrics = { reads: 0, writes: 0, syncs: 0, allocations: 0, frees: 0 };
  }

  /** @param {string} path @param {object} [options] @returns {Promise<PageFile>} */
  static async open(path, options = {}) {
    const file = new PageFile(path, options);
    await file.open();
    return file;
  }

  get closed() { return this._handle === null; }
  get pageSize() { return PAGE_SIZE; }
  get pageCount() { return this._metadata?.nextPageId ?? 0; }
  get freeHead() { return this._metadata?.freeHead ?? NO_PAGE; }
  get nextPageId() { return this._metadata?.nextPageId ?? METADATA_PAGE_COUNT; }

  /** @returns {PageFileMetadata} */
  get metadata() {
    if (this._metadata === null) {
      throw new PageFileClosedError();
    }
    return { ...this._metadata };
  }

  get stats() { return { ...this._metrics }; }

  async open() {
    if (this._handle !== null) {
      return this;
    }
    await fs.mkdir(dirname(this.path), { recursive: true });
    let created = false;
    try {
      try {
        this._handle = await fs.open(this.path, 'wx+');
        created = true;
      } catch (error) {
        if (error.code !== 'EEXIST') {
          throw error;
        }
        this._handle = await fs.open(this.path, 'r+');
      }
      const stat = await this._handle.stat();
      if (created || stat.size === 0) {
        this._metadata = {
          rootPageId: NO_PAGE,
          freeHead: NO_PAGE,
          nextPageId: METADATA_PAGE_COUNT,
          height: 0,
          entryCount: 0,
          generation: 1,
        };
        await this._writePhysical(encodeMetadataPage(this._metadata, 0), 0);
        await this._writePhysical(encodeMetadataPage({ ...this._metadata, generation: 0 }, 1), 1);
        await this._syncUnlocked();
        await syncDirectory(dirname(this.path));
      } else {
        if (stat.size % PAGE_SIZE !== 0 || stat.size < PAGE_SIZE * METADATA_PAGE_COUNT) {
          throw new PageCorruptionError('B+Tree file size is not a whole number of 4 KiB pages');
        }
        const candidates = [];
        const errors = [];
        for (let pageId = 0; pageId < METADATA_PAGE_COUNT; pageId += 1) {
          try {
            const raw = await this._readPhysical(pageId);
            const metadata = decodeMetadataPage(raw, pageId);
            if (metadata.nextPageId < METADATA_PAGE_COUNT
              || metadata.nextPageId > stat.size / PAGE_SIZE
              || !isValidPageReference(metadata.rootPageId, metadata.nextPageId)
              || !isValidPageReference(metadata.freeHead, metadata.nextPageId)) {
              throw new PageCorruptionError(`Page ${pageId} contains out-of-bounds metadata`, pageId);
            }
            candidates.push(metadata);
          } catch (error) {
            errors.push(error);
          }
        }
        if (candidates.length === 0) {
          throw errors[0];
        }
        candidates.sort((left, right) => left.generation - right.generation);
        this._metadata = candidates.at(-1);
      }
      return this;
    } catch (error) {
      await this._handle?.close().catch(() => undefined);
      this._handle = null;
      this._metadata = null;
      throw error;
    }
  }

  _requireOpen() {
    if (this._handle === null || this._metadata === null || this._closePromise !== null) {
      throw new PageFileClosedError();
    }
  }

  /** @template T @param {() => Promise<T>} operation @returns {Promise<T>} */
  _enqueue(operation) {
    this._requireOpen();
    const result = this._tail.then(operation, operation);
    this._tail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** @param {number} pageId */
  async _readPhysical(pageId) {
    const raw = Buffer.allocUnsafe(PAGE_SIZE);
    const result = await this._handle.read(raw, 0, PAGE_SIZE, pageId * PAGE_SIZE);
    if (result.bytesRead !== PAGE_SIZE) {
      throw new PageCorruptionError(`Page ${pageId} is truncated`, pageId);
    }
    this._metrics.reads += 1;
    return raw;
  }

  /** @param {Uint8Array} page @param {number} pageId */
  async _writePhysical(page, pageId) {
    let written = 0;
    while (written < PAGE_SIZE) {
      const result = await this._handle.write(page, written, PAGE_SIZE - written, pageId * PAGE_SIZE + written);
      if (result.bytesWritten === 0) {
        throw new PageFileError(`Could not write page ${pageId}`);
      }
      written += result.bytesWritten;
    }
    this._metrics.writes += 1;
  }

  async _syncUnlocked() {
    await this._handle.sync();
    this._metrics.syncs += 1;
  }

  /** @param {number} pageId */
  _validateAllocatedPageId(pageId) {
    assertPageId(pageId);
    if (pageId < METADATA_PAGE_COUNT || pageId >= this._metadata.nextPageId) {
      throw new RangeError(`Page ${pageId} is outside the allocated page range`);
    }
  }

  /** @param {number} pageId @returns {Promise<Buffer>} */
  readPage(pageId) {
    return this._enqueue(async () => {
      this._validateAllocatedPageId(pageId);
      const raw = await this._readPhysical(pageId);
      decodePage(raw, pageId);
      return raw;
    });
  }

  /** @param {number} pageId @returns {Promise<Buffer>} */
  async readPayload(pageId) {
    return Buffer.from(decodePage(await this.readPage(pageId), pageId).payload);
  }

  /**
   * Writes a complete page, or a payload when a type is supplied.
   * @param {number} pageId
   * @param {Uint8Array} pageOrPayload
   * @param {{ type?: number, sync?: boolean }} [options]
   */
  writePage(pageId, pageOrPayload, options = {}) {
    if (!(pageOrPayload instanceof Uint8Array)) {
      throw new TypeError('Page data must be a Uint8Array or Buffer');
    }
    return this._enqueue(async () => {
      this._validateAllocatedPageId(pageId);
      let page;
      if (pageOrPayload.length === PAGE_SIZE) {
        page = Buffer.from(pageOrPayload);
        if (page.readUInt32LE(8) !== pageId) {
          throw new PageCorruptionError(`Cannot write page with a different identity to ${pageId}`, pageId);
        }
        decodePage(page, pageId);
        page.writeUInt32LE(0, CHECKSUM_OFFSET);
        page.writeUInt32LE(pageChecksum(page), CHECKSUM_OFFSET);
      } else {
        page = encodePage(pageId, options.type ?? PAGE_TYPE_DATA, pageOrPayload);
      }
      await this._writePhysical(page, pageId);
      if (options.sync === true) {
        await this._syncUnlocked();
      }
    });
  }

  /** @returns {Promise<number>} Allocated page identifier. */
  allocatePage() {
    return this._enqueue(async () => {
      const previousMetadata = { ...this._metadata };
      let pageId;
      let originalPage = null;
      let writeAttempted = false;
      try {
        if (this._metadata.freeHead !== NO_PAGE) {
          pageId = this._metadata.freeHead;
          originalPage = await this._readPhysical(pageId);
          const decoded = decodePage(originalPage, pageId);
          if (decoded.type !== PAGE_TYPE_FREE || decoded.payload.length !== 4) {
            throw new PageCorruptionError(`Page ${pageId} is not a valid free-list page`, pageId);
          }
          const freeHead = decoded.payload.readUInt32LE(0);
          if (!isValidPageReference(freeHead, this._metadata.nextPageId)) {
            throw new PageCorruptionError(`Page ${pageId} has an invalid free-list link`, pageId);
          }
          this._metadata.freeHead = freeHead;
        } else {
          if (this._metadata.nextPageId >= MAX_PAGE_ID) {
            throw new RangeError('Page identifier space is exhausted');
          }
          pageId = this._metadata.nextPageId;
          this._metadata.nextPageId += 1;
        }
        writeAttempted = true;
        await this._writePhysical(encodePage(pageId, PAGE_TYPE_DATA), pageId);
      } catch (error) {
        this._metadata = previousMetadata;
        if (originalPage !== null && writeAttempted) {
          try {
            await this._writePhysical(originalPage, pageId);
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              `Page ${pageId} allocation failed and its free-list entry could not be restored`,
              { cause: error },
            );
          }
        }
        throw error;
      }
      this._metadataDirty = true;
      this._metrics.allocations += 1;
      return pageId;
    });
  }

  allocPage() { return this.allocatePage(); }

  /** @param {number} pageId */
  freePage(pageId) {
    return this._enqueue(async () => {
      this._validateAllocatedPageId(pageId);
      const decoded = decodePage(await this._readPhysical(pageId), pageId);
      if (decoded.type === PAGE_TYPE_FREE) {
        throw new PageFileError(`Page ${pageId} is already free`);
      }
      const next = Buffer.alloc(4);
      next.writeUInt32LE(this._metadata.freeHead, 0);
      await this._writePhysical(encodePage(pageId, PAGE_TYPE_FREE, next), pageId);
      this._metadata.freeHead = pageId;
      this._metadataDirty = true;
      this._metrics.frees += 1;
    });
  }

  /** @param {Partial<PageFileMetadata>} update */
  commitMetadata(update = {}) {
    return this._enqueue(() => this._commitMetadataUnlocked(update));
  }

  /** @param {Partial<PageFileMetadata>} update */
  async _commitMetadataUnlocked(update) {
    const next = { ...this._metadata, ...update };
    for (const [name, value] of [
      ['rootPageId', next.rootPageId],
      ['freeHead', next.freeHead],
      ['nextPageId', next.nextPageId],
      ['height', next.height],
    ]) {
      assertUint32(value, name);
    }
    assertSafeCount(next.entryCount, 'entryCount');
    if (next.nextPageId < METADATA_PAGE_COUNT
      || !isValidPageReference(next.rootPageId, next.nextPageId)
      || !isValidPageReference(next.freeHead, next.nextPageId)) {
      throw new RangeError('Metadata page references are out of bounds');
    }
    next.generation = this._metadata.generation + 1;
    assertSafeCount(next.generation, 'metadata generation');
    const target = next.generation % METADATA_PAGE_COUNT;
    await this._writePhysical(encodeMetadataPage(next, target), target);
    this._metadata = next;
    this._metadataDirty = false;
    if (this.syncOnWrite) {
      await this._syncUnlocked();
    }
    return this.metadata;
  }

  updateMetadata(update = {}) { return this.commitMetadata(update); }

  /** Flushes all operating-system buffers for this file to stable storage. */
  flush() {
    return this._enqueue(() => this._syncUnlocked());
  }

  sync() { return this.flush(); }
  atomicFlush() { return this.flush(); }

  async close() {
    if (this._closePromise !== null) {
      return this._closePromise;
    }
    if (this._handle === null) {
      return;
    }
    this._closePromise = (async () => {
      await this._tail;
      if (this._metadataDirty) {
        await this._commitMetadataUnlocked({});
      }
      await this._syncUnlocked();
      await this._handle.close();
      this._handle = null;
    })();
    try {
      return await this._closePromise;
    } finally {
      if (this._handle !== null) this._closePromise = null;
    }
  }
}

export default PageFile;
