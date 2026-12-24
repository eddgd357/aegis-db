// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';

import { PAGE_SIZE, decodePage } from './page-file.mjs';

/** @typedef {{ pageId: number, data: Buffer, pinCount: number, dirty: boolean,
 *   history: number[], lastUsed: number }} BufferFrame */

export class BufferPoolError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = new.target.name;
  }
}

export class BufferPoolFullError extends BufferPoolError {
  constructor() {
    super('No buffer-pool frame is available because every page is pinned');
  }
}

export class PagePinnedError extends BufferPoolError {
  /** @param {number} pageId */
  constructor(pageId) {
    super(`Page ${pageId} is pinned`);
    this.pageId = pageId;
  }
}

export class BufferPoolClosedError extends BufferPoolError {
  constructor() {
    super('BufferPool is closed');
  }
}

export class BufferPool {
  /**
   * @param {import('./page-file.mjs').PageFile} pageFile
   * @param {number | { capacity?: number, capacityPages?: number, k?: number }} [options]
   */
  constructor(pageFile, options = {}) {
    if (pageFile === null || typeof pageFile !== 'object'
      || typeof pageFile.readPage !== 'function' || typeof pageFile.writePage !== 'function') {
      throw new TypeError('BufferPool requires a PageFile');
    }
    if (typeof options === 'number') {
      options = { capacity: options };
    }
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('BufferPool options must be an object');
    }
    this.pageFile = pageFile;
    this.capacity = options.capacity ?? options.capacityPages ?? 256;
    this.k = options.k ?? 2;
    if (!Number.isSafeInteger(this.capacity) || this.capacity < 1) {
      throw new RangeError('BufferPool capacity must be a positive safe integer');
    }
    if (!Number.isSafeInteger(this.k) || this.k < 1) {
      throw new RangeError('LRU-K history length must be a positive safe integer');
    }
    /** @type {Map<number, BufferFrame>} */
    this._frames = new Map();
    this._clock = 0;
    this._closed = false;
    this._pageTail = Promise.resolve();
    this._pagePending = 0;
    this._metrics = { hits: 0, misses: 0, evictions: 0, dirtyEvictions: 0, flushes: 0 };
  }

  get size() { return this._frames.size; }
  get closed() { return this._closed; }
  get hits() { return this._metrics.hits; }
  get misses() { return this._metrics.misses; }

  get stats() {
    let pinnedPages = 0;
    let dirtyPages = 0;
    for (const frame of this._frames.values()) {
      if (frame.pinCount > 0) pinnedPages += 1;
      if (frame.dirty) dirtyPages += 1;
    }
    const accesses = this._metrics.hits + this._metrics.misses;
    return {
      ...this._metrics,
      capacity: this.capacity,
      k: this.k,
      size: this.size,
      residentPages: this.size,
      pinnedPages,
      dirtyPages,
      hitRate: accesses === 0 ? 0 : this._metrics.hits / accesses,
    };
  }

  get metrics() { return this.stats; }
  getStats() { return this.stats; }

  _requireOpen() {
    if (this._closed) {
      throw new BufferPoolClosedError();
    }
  }

  /** @template T @param {() => Promise<T>} operation @returns {Promise<T>} */
  _enqueuePage(operation) {
    this._pagePending += 1;
    const result = this._pageTail.then(operation, operation);
    this._pageTail = result.then(() => undefined, () => undefined).then(() => {
      this._pagePending -= 1;
      if (this._pagePending > 0) return new Promise((resolve) => setImmediate(resolve));
      return undefined;
    });
    return result;
  }

  /** @param {BufferFrame} frame */
  _touch(frame) {
    this._clock += 1;
    frame.lastUsed = this._clock;
    frame.history.push(this._clock);
    if (frame.history.length > this.k) {
      frame.history.shift();
    }
  }

  /** @param {number} pageId */
  async _evictOne() {
    let victim = null;
    for (const frame of this._frames.values()) {
      if (frame.pinCount !== 0) {
        continue;
      }
      if (victim === null) {
        victim = frame;
        continue;
      }
      const left = frame.history[0] ?? -1;
      const right = victim.history[0] ?? -1;
      if (left < right || (left === right && frame.lastUsed < victim.lastUsed)) {
        victim = frame;
      }
    }
    if (victim === null) {
      throw new BufferPoolFullError();
    }
    if (victim.dirty) {
      await this.pageFile.writePage(victim.pageId, victim.data);
      victim.dirty = false;
      this._metrics.flushes += 1;
      this._metrics.dirtyEvictions += 1;
    }
    this._frames.delete(victim.pageId);
    this._metrics.evictions += 1;
    return victim.pageId;
  }

  /**
   * Fetches a page and pins it by default.
   * @param {number} pageId
   * @param {boolean | { pin?: boolean }} [options]
   * @returns {Promise<Buffer>}
   */
  getPage(pageId, options = {}) {
    return this._enqueuePage(() => this._getPage(pageId, options));
  }

  /** @param {number} pageId @param {boolean | { pin?: boolean }} [options] */
  async _getPage(pageId, options = {}) {
    this._requireOpen();
    const pin = typeof options === 'boolean' ? options : (options.pin ?? true);
    if (typeof pin !== 'boolean') {
      throw new TypeError('pin must be a boolean');
    }
    let frame = this._frames.get(pageId);
    if (frame !== undefined) {
      this._metrics.hits += 1;
    } else {
      this._metrics.misses += 1;
      if (this._frames.size >= this.capacity) {
        await this._evictOne();
      }
      const data = await this.pageFile.readPage(pageId);
      this._clock += 1;
      frame = {
        pageId,
        data,
        pinCount: 0,
        dirty: false,
        history: Array(this.k).fill(this._clock),
        lastUsed: this._clock,
      };
      this._frames.set(pageId, frame);
    }
    this._touch(frame);
    if (pin) {
      frame.pinCount += 1;
    }
    return frame.data;
  }

  fetchPage(pageId, options) { return this.getPage(pageId, options); }
  pinPage(pageId) { return this.getPage(pageId, true); }
  get(pageId, options) { return this.getPage(pageId, options); }

  /**
   * Installs an encoded page in the pool.
   * @param {number} pageId
   * @param {Uint8Array} data
   * @param {{ pin?: boolean, dirty?: boolean }} [options]
   */
  putPage(pageId, data, options = {}) {
    this._requireOpen();
    if (!(data instanceof Uint8Array) || data.length !== PAGE_SIZE) {
      throw new RangeError(`A buffered page must contain exactly ${PAGE_SIZE} bytes`);
    }
    decodePage(data, pageId);
    const existing = this._frames.get(pageId);
    if (existing !== undefined) {
      existing.data = Buffer.from(data);
      existing.dirty = options.dirty ?? true;
      this._touch(existing);
      if (options.pin === true) existing.pinCount += 1;
      return existing.data;
    }
    if (this._frames.size >= this.capacity) {
      throw new BufferPoolError('Cannot synchronously install a page into a full buffer pool');
    }
    this._clock += 1;
    const frame = {
      pageId,
      data: Buffer.from(data),
      pinCount: options.pin === true ? 1 : 0,
      dirty: options.dirty ?? true,
      history: Array(this.k).fill(this._clock),
      lastUsed: this._clock,
    };
    this._frames.set(pageId, frame);
    return frame.data;
  }

  /**
   * Allocates, installs, and pins a zero-filled data page.
   * @param {(pageId: number) => Uint8Array} [initializer]
   */
  newPage(initializer) {
    return this._enqueuePage(async () => {
      this._requireOpen();
      if (this._frames.size >= this.capacity) {
        await this._evictOne();
      }
      const pageId = await this.pageFile.allocatePage();
      try {
        const data = initializer === undefined
          ? await this.pageFile.readPage(pageId)
          : initializer(pageId);
        return { pageId, data: this.putPage(pageId, data, { pin: true, dirty: true }) };
      } catch (error) {
        await this.pageFile.freePage(pageId).catch(() => undefined);
        throw error;
      }
    });
  }

  /** @param {number} pageId @param {boolean} [dirty] */
  unpinPage(pageId, dirty = false) {
    this._requireOpen();
    const frame = this._frames.get(pageId);
    if (frame === undefined) {
      throw new BufferPoolError(`Page ${pageId} is not resident`);
    }
    if (frame.pinCount < 1) {
      throw new BufferPoolError(`Page ${pageId} is not pinned`);
    }
    frame.pinCount -= 1;
    if (dirty) frame.dirty = true;
    return frame.pinCount;
  }

  unpin(pageId, dirty) { return this.unpinPage(pageId, dirty); }

  /** @param {number} pageId @param {Uint8Array} [data] */
  markDirty(pageId, data) {
    this._requireOpen();
    const frame = this._frames.get(pageId);
    if (frame === undefined) {
      throw new BufferPoolError(`Page ${pageId} is not resident`);
    }
    if (data !== undefined) {
      if (data.length !== PAGE_SIZE) {
        throw new RangeError(`A buffered page must contain exactly ${PAGE_SIZE} bytes`);
      }
      decodePage(data, pageId);
      frame.data = Buffer.from(data);
    }
    frame.dirty = true;
  }

  setDirty(pageId, data) { return this.markDirty(pageId, data); }

  /** @param {number} pageId */
  isDirty(pageId) { return this._frames.get(pageId)?.dirty ?? false; }
  /** @param {number} pageId */
  pinCount(pageId) { return this._frames.get(pageId)?.pinCount ?? 0; }

  /** @param {number} pageId */
  flushPage(pageId) {
    return this._enqueuePage(async () => {
      this._requireOpen();
      const frame = this._frames.get(pageId);
      if (frame === undefined) {
        throw new BufferPoolError(`Page ${pageId} is not resident`);
      }
      if (frame.dirty) {
        await this.pageFile.writePage(pageId, frame.data);
        frame.dirty = false;
        this._metrics.flushes += 1;
      }
    });
  }

  async flushAll() {
    this._requireOpen();
    const pageIds = [...this._frames.keys()].sort((left, right) => left - right);
    for (const pageId of pageIds) {
      await this.flushPage(pageId);
    }
    await this.pageFile.flush();
  }

  flush() { return this.flushAll(); }

  /** @param {number} pageId @param {{ flush?: boolean, force?: boolean }} [options] */
  async invalidatePage(pageId, options = {}) {
    this._requireOpen();
    const frame = this._frames.get(pageId);
    if (frame === undefined) return false;
    if (frame.pinCount > 0 && options.force !== true) {
      throw new PagePinnedError(pageId);
    }
    if (frame.dirty && options.flush === true) {
      await this.flushPage(pageId);
    }
    this._frames.delete(pageId);
    return true;
  }

  /** @param {number} pageId */
  deletePage(pageId) {
    return this._enqueuePage(async () => {
      await this.invalidatePage(pageId);
      await this.pageFile.freePage(pageId);
    });
  }

  async clear() {
    this._requireOpen();
    for (const frame of this._frames.values()) {
      if (frame.pinCount > 0) {
        throw new PagePinnedError(frame.pageId);
      }
    }
    await this.flushAll();
    this._frames.clear();
  }

  async close() {
    if (this._closed) return;
    await this.flushAll();
    for (const frame of this._frames.values()) {
      if (frame.pinCount > 0) {
        throw new PagePinnedError(frame.pageId);
      }
    }
    this._frames.clear();
    this._closed = true;
  }
}

export default BufferPool;
