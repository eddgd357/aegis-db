// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const PUT = 'PUT';
export const DELETE = 'DELETE';
export const TX_COMMIT = 'TX_COMMIT';

const FORMAT_VERSION = 1;
let temporaryFileCounter = 0;

/** @typedef {string | number} CDCKey */
/** @typedef {'PUT' | 'DELETE' | 'TX_COMMIT'} CDCEventType */
/**
 * @typedef {object} CDCEvent
 * @property {number} lsn
 * @property {CDCEventType} type
 * @property {number} timestamp
 * @property {CDCKey} [key]
 * @property {any} [value]
 * @property {string | number} [transactionId]
 * @property {Record<string, any>} [metadata]
 */
/**
 * @typedef {object} CDCPage
 * @property {CDCEvent[]} events
 * @property {number} nextCursor
 * @property {boolean} hasMore
 */

export class CDCError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class CDCFormatError extends CDCError {}
export class CDCConflictError extends CDCError {
  /** @param {number} lsn */
  constructor(lsn) {
    super(`A different CDC event already exists at LSN ${lsn}`);
    this.lsn = lsn;
  }
}

/** @param {unknown} value @param {string} name */
function assertObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertLSN(value, name = 'lsn') {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is string | number} */
function assertKey(value, name = 'key') {
  if (typeof value === 'string') return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a string or a safe integer`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is string | number} */
function assertGroup(value, name = 'consumer group') {
  if ((typeof value !== 'string' && typeof value !== 'number') || value === '') {
    throw new TypeError(`${name} must be a non-empty string or a safe integer`);
  }
  if (typeof value === 'number') assertLSN(value, name);
}

/** @param {string | number} value @returns {string} */
function mapId(value) {
  return `${typeof value}:${String(value)}`;
}

/** @param {unknown} value @param {string} path @param {Set<object>} seen @returns {any} */
function cloneJson(value, path, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${path} must contain finite numbers`);
    return value === 0 ? 0 : value;
  }
  if (typeof value !== 'object') throw new TypeError(`${path} must be JSON-serializable`);
  if (seen.has(value)) throw new TypeError(`${path} must not contain cycles`);
  seen.add(value);
  let result;
  if (Array.isArray(value)) {
    result = value.map((entry, index) => cloneJson(entry, `${path}[${index}]`, seen));
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${path} must contain only plain objects and arrays`);
    }
    result = {};
    for (const [key, entry] of Object.entries(value)) {
      const cloned = cloneJson(entry, `${path}.${key}`, seen);
      if (key === '__proto__') {
        Object.defineProperty(result, key, {
          value: cloned, enumerable: true, configurable: true, writable: true,
        });
      } else {
        result[key] = cloned;
      }
    }
  }
  seen.delete(value);
  return result;
}

/** @param {CDCEvent} event @returns {CDCEvent} */
function cloneEvent(event) {
  return cloneJson(event, 'event');
}

/** @param {unknown} type @returns {CDCEventType} */
function normalizeType(type) {
  const normalized = String(type).toUpperCase().replaceAll('-', '_');
  if (normalized === 'COMMIT' || normalized === 'TXCOMMIT') return TX_COMMIT;
  if (normalized !== PUT && normalized !== DELETE && normalized !== TX_COMMIT) {
    throw new RangeError(`Unknown CDC event type: ${type}`);
  }
  return normalized;
}

/**
 * @param {Record<string, any>} input
 * @param {number} automaticLsn
 * @param {boolean} requireLsn
 * @returns {CDCEvent}
 */
function normalizeEvent(input, automaticLsn, requireLsn = false) {
  assertObject(input, 'CDC event');
  const lsn = input.lsn ?? input.sequence ?? (requireLsn ? undefined : automaticLsn);
  assertLSN(lsn);
  const type = normalizeType(input.type ?? input.op);
  const timestamp = input.timestamp ?? Date.now();
  assertLSN(timestamp, 'timestamp');
  /** @type {CDCEvent} */
  const event = { lsn, type, timestamp };
  if (type !== TX_COMMIT) {
    assertKey(input.key);
    event.key = input.key;
  }
  if (type === PUT) {
    if (!Object.hasOwn(input, 'value')) throw new TypeError('PUT events require a value');
    event.value = cloneJson(input.value, 'event.value');
  }
  const transactionId = input.transactionId ?? input.txId;
  if (transactionId !== undefined && transactionId !== null) {
    assertGroup(transactionId, 'transactionId');
    event.transactionId = transactionId;
  }
  if (input.metadata !== undefined) {
    assertObject(input.metadata, 'event.metadata');
    event.metadata = cloneJson(input.metadata, 'event.metadata');
  }
  return event;
}

/** @param {unknown} value @returns {string} */
function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => (
    `${JSON.stringify(key)}:${stableJson(value[key])}`
  )).join(',')}}`;
}

/** @param {CDCEvent} left @param {CDCEvent} right @returns {boolean} */
function sameOperation(left, right) {
  const leftComparable = { ...left };
  const rightComparable = { ...right };
  delete leftComparable.timestamp;
  delete rightComparable.timestamp;
  return stableJson(leftComparable) === stableJson(rightComparable);
}

/** @param {CDCEvent[]} events @param {number} lsn @returns {number} */
function insertionIndex(events, lsn) {
  let low = 0;
  let high = events.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (events[middle].lsn < lsn) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** @param {string} path @param {string} contents @param {boolean} sync */
function atomicWrite(path, contents, sync) {
  mkdirSync(dirname(path), { recursive: true });
  temporaryFileCounter += 1;
  const temporary = `${path}.${process.pid}.${temporaryFileCounter}.tmp`;
  let descriptor;
  try {
    descriptor = openSync(temporary, 'wx');
    writeFileSync(descriptor, contents, 'utf8');
    if (sync) fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, path);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporary, { force: true });
    throw error;
  }
}

export class CDCLog {
  /**
   * @param {string | { filePath?: string, path?: string, directory?: string,
   *   offsetsPath?: string, statePath?: string, syncOnWrite?: boolean,
   *   maxEntries?: number }} [options]
   */
  constructor(options = {}) {
    if (typeof options === 'string') options = { filePath: options };
    assertObject(options, 'CDCLog options');
    const filePath = options.filePath ?? options.path
      ?? (options.directory === undefined ? null : join(options.directory, 'cdc.jsonl'));
    if (filePath !== null && (typeof filePath !== 'string' || filePath.length === 0)) {
      throw new TypeError('CDC log path must be a non-empty string');
    }
    this.filePath = filePath === null ? null : resolve(filePath);
    this.path = this.filePath;
    this.offsetsPath = options.offsetsPath
      ?? (this.filePath === null ? null : `${this.filePath}.offsets.json`);
    this.statePath = options.statePath
      ?? (this.filePath === null ? null : `${this.filePath}.state.json`);
    this.syncOnWrite = options.syncOnWrite ?? false;
    if (typeof this.syncOnWrite !== 'boolean') throw new TypeError('syncOnWrite must be a boolean');
    this.maxEntries = options.maxEntries ?? Number.POSITIVE_INFINITY;
    if (this.maxEntries !== Number.POSITIVE_INFINITY
      && (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 0)) {
      throw new RangeError('maxEntries must be a non-negative safe integer or Infinity');
    }

    /** @type {CDCEvent[]} */
    this._events = [];
    /** @type {Map<number, CDCEvent>} */
    this._byLsn = new Map();
    /** @type {Set<string>} */
    this._outboxIds = new Set();
    /** @type {Map<string, { group: string | number, offset: number }>} */
    this._offsets = new Map();
    /** @type {number | null} */
    this._logFd = null;
    this._lastLSN = 0;
    this._closed = false;
    this._metrics = { appended: 0, duplicates: 0, trimmed: 0, compacted: 0 };
    if (this.filePath !== null) {
      mkdirSync(dirname(this.filePath), { recursive: true });
      this._loadState();
      this._loadEvents();
      this._loadOffsets();
    }
  }

  /** @param {string | object} pathOrOptions @param {object} [options] */
  static async open(pathOrOptions, options = {}) {
    if (typeof pathOrOptions === 'string') return new CDCLog({ ...options, filePath: pathOrOptions });
    return new CDCLog(pathOrOptions);
  }

  get closed() { return this._closed; }
  get size() { return this._events.length; }
  get length() { return this._events.length; }
  get lastLSN() { return this._lastLSN; }
  get currentLSN() { return this._lastLSN; }
  get nextLSN() { return this._lastLSN + 1; }
  get earliestLSN() { return this._events[0]?.lsn ?? null; }
  get metrics() { return { ...this._metrics }; }
  get entries() { return this._events.map(cloneEvent); }

  _requireOpen() {
    if (this._closed) throw new CDCError('CDCLog is closed');
  }

  _loadState() {
    if (this.statePath === null || !existsSync(this.statePath)) return;
    let state;
    try {
      state = JSON.parse(readFileSync(this.statePath, 'utf8'));
    } catch (error) {
      throw new CDCFormatError(`Invalid CDC state file: ${this.statePath}`, { cause: error });
    }
    if (state === null || typeof state !== 'object' || state.version !== FORMAT_VERSION) {
      throw new CDCFormatError('Unsupported CDC state file');
    }
    assertLSN(state.lastLSN, 'state.lastLSN');
    this._lastLSN = state.lastLSN;
  }

  _loadEvents() {
    if (this.filePath === null || !existsSync(this.filePath)) return;
    const contents = readFileSync(this.filePath, 'utf8');
    const completeFinalLine = contents.endsWith('\n');
    const lines = contents.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].endsWith('\r') ? lines[index].slice(0, -1) : lines[index];
      if (line.length === 0) continue;
      let input;
      try {
        input = JSON.parse(line);
      } catch (error) {
        if (index === lines.length - 1 && !completeFinalLine) break;
        throw new CDCFormatError(`Invalid CDC event at line ${index + 1}`, { cause: error });
      }
      const event = normalizeEvent(input, 0, true);
      const existing = this._byLsn.get(event.lsn);
      if (existing !== undefined) {
        if (!sameOperation(existing, event)) throw new CDCConflictError(event.lsn);
        continue;
      }
      this._byLsn.set(event.lsn, event);
      if (typeof event.metadata?.outboxId === 'string') this._outboxIds.add(event.metadata.outboxId);
      this._events.push(event);
      this._lastLSN = Math.max(this._lastLSN, event.lsn);
    }
    this._events.sort((left, right) => left.lsn - right.lsn);
  }

  _loadOffsets() {
    if (this.offsetsPath === null || !existsSync(this.offsetsPath)) return;
    let stored;
    try {
      stored = JSON.parse(readFileSync(this.offsetsPath, 'utf8'));
    } catch (error) {
      throw new CDCFormatError(`Invalid CDC offsets file: ${this.offsetsPath}`, { cause: error });
    }
    if (stored === null || typeof stored !== 'object' || stored.version !== FORMAT_VERSION
      || !Array.isArray(stored.offsets)) {
      throw new CDCFormatError('Unsupported CDC offsets file');
    }
    for (const entry of stored.offsets) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new CDCFormatError('Invalid consumer offset entry');
      }
      assertGroup(entry[0]);
      assertLSN(entry[1], 'consumer offset');
      this._offsets.set(mapId(entry[0]), { group: entry[0], offset: entry[1] });
    }
  }

  _writeState() {
    if (this.statePath !== null) {
      atomicWrite(this.statePath, `${JSON.stringify({
        version: FORMAT_VERSION,
        lastLSN: this._lastLSN,
      })}\n`, this.syncOnWrite);
    }
  }

  _writeOffsets() {
    if (this.offsetsPath === null) return;
    const offsets = [...this._offsets.values()]
      .sort((left, right) => mapId(left.group).localeCompare(mapId(right.group)))
      .map(({ group, offset }) => [group, offset]);
    atomicWrite(this.offsetsPath, `${JSON.stringify({
      version: FORMAT_VERSION,
      offsets,
    })}\n`, this.syncOnWrite);
  }

  _ensureLogFd() {
    if (this.filePath === null) return null;
    if (this._logFd === null) this._logFd = openSync(this.filePath, 'a');
    return this._logFd;
  }

  _closeLogFd() {
    if (this._logFd === null) return;
    const fd = this._logFd;
    this._logFd = null;
    try {
      closeSync(fd);
    } catch {
    }
  }

  /** @param {string} outboxId @returns {boolean} */
  hasOutboxId(outboxId) {
    this._requireOpen();
    return typeof outboxId === 'string' && this._outboxIds.has(outboxId);
  }

  /** @param {CDCEvent[]} [events] */
  _rewriteEvents(events = this._events) {
    if (this.filePath === null) return;
    this._closeLogFd();
    const contents = events.map((event) => `${JSON.stringify(event)}\n`).join('');
    atomicWrite(this.filePath, contents, this.syncOnWrite);
  }

  /**
   * Inserts an event. Explicit LSNs may arrive out of order; an identical LSN and
   * operation is idempotent, while a conflicting operation at that LSN is rejected.
   * @param {Record<string, any>} input
   * @returns {{ event: CDCEvent, applied: boolean }}
   */
  _insert(input) {
    this._requireOpen();
    const event = normalizeEvent(input, this.nextLSN);
    const existing = this._byLsn.get(event.lsn);
    if (existing !== undefined) {
      if (!sameOperation(existing, event)) throw new CDCConflictError(event.lsn);
      this._metrics.duplicates += 1;
      return { event: cloneEvent(existing), applied: false };
    }
    const previousLastLSN = this._lastLSN;
    const previousSize = this.filePath !== null && existsSync(this.filePath)
      ? statSync(this.filePath).size
      : 0;
    const outboxId = typeof event.metadata?.outboxId === 'string' ? event.metadata.outboxId : null;
    const addedOutboxId = outboxId !== null && !this._outboxIds.has(outboxId);
    const index = insertionIndex(this._events, event.lsn);
    this._events.splice(index, 0, event);
    this._byLsn.set(event.lsn, event);
    if (addedOutboxId) this._outboxIds.add(outboxId);
    this._lastLSN = Math.max(this._lastLSN, event.lsn);
    if (this.filePath !== null) {
      try {
        const descriptor = this._ensureLogFd();
        appendFileSync(descriptor, `${JSON.stringify(event)}\n`, 'utf8');
        if (this.syncOnWrite) fsyncSync(descriptor);
        this._writeState();
      } catch (error) {
        this._closeLogFd();
        this._events.splice(index, 1);
        this._byLsn.delete(event.lsn);
        if (addedOutboxId) this._outboxIds.delete(outboxId);
        this._lastLSN = previousLastLSN;
        try {
          truncateSync(this.filePath, previousSize);
        } catch (rollbackError) {
          throw new CDCError(`CDC insertion failed and its log rollback failed: ${rollbackError.message}`, {
            cause: error,
          });
        }
        throw error;
      }
    }
    this._metrics.appended += 1;
    if (this._events.length > this.maxEntries) {
      try {
        this.trim({ maxEntries: this.maxEntries });
      } catch (error) {
        this._closeLogFd();
        this._events.splice(index, 1);
        this._byLsn.delete(event.lsn);
        if (addedOutboxId) this._outboxIds.delete(outboxId);
        this._lastLSN = previousLastLSN;
        this._metrics.appended -= 1;
        try {
          if (this.filePath !== null) truncateSync(this.filePath, previousSize);
          this._writeState();
        } catch (rollbackError) {
          throw new CDCError(`CDC retention failed and its insertion rollback failed: ${rollbackError.message}`, {
            cause: error,
          });
        }
        throw error;
      }
    }
    return { event: cloneEvent(event), applied: true };
  }

  /**
   * @param {CDCEventType | string | Record<string, any>} typeOrEvent
   * @param {CDCKey | Record<string, any>} [key]
   * @param {any} [value]
   * @param {Record<string, any>} [options]
   * @returns {CDCEvent}
   */
  append(typeOrEvent, key, value, options = {}) {
    if (typeOrEvent !== null && typeof typeOrEvent === 'object') {
      return this._insert(typeOrEvent).event;
    }
    const type = normalizeType(typeOrEvent);
    if (type === TX_COMMIT) {
      const commitOptions = key !== null && typeof key === 'object'
        ? key
        : value !== null && typeof value === 'object' ? value : options;
      return this._insert({
        ...commitOptions,
        type,
        ...(key !== null && typeof key !== 'object' && key !== undefined
          ? { transactionId: key }
          : {}),
      }).event;
    }
    return this._insert({ ...options, type, key, value }).event;
  }

  /** @param {CDCKey} key @param {any} value @param {Record<string, any>} [options] */
  put(key, value, options = {}) {
    return this.append(PUT, key, value, options);
  }

  /** @param {CDCKey} key @param {Record<string, any>} [options] */
  delete(key, options = {}) {
    return this.append(DELETE, key, undefined, options);
  }

  /** @param {string | number} transactionId @param {Record<string, any>} [options] */
  commitTransaction(transactionId, options = {}) {
    return this.append(TX_COMMIT, transactionId, options);
  }

  txCommit(transactionId, options = {}) { return this.commitTransaction(transactionId, options); }
  commitEvent(transactionId, options = {}) { return this.commitTransaction(transactionId, options); }

  /** @param {Record<string, any>} event */
  ingest(event) { return this._insert(event); }

  /**
   * Reads by LSN. afterLsn/cursor are exclusive; fromLsn is inclusive.
   * @param {number | { afterLsn?: number, fromLsn?: number, cursor?: number,
   *   toLsn?: number, limit?: number }} [options]
   * @returns {CDCEvent[]}
   */
  read(options = {}) {
    this._requireOpen();
    if (typeof options === 'number') options = { afterLsn: options };
    assertObject(options, 'read options');
    const from = options.fromLsn;
    const after = options.afterLsn ?? options.cursor ?? (from === undefined ? 0 : null);
    const to = options.toLsn ?? Number.MAX_SAFE_INTEGER;
    const limit = options.limit ?? Number.POSITIVE_INFINITY;
    if (after !== null) assertLSN(after, 'afterLsn');
    assertLSN(to, 'toLsn');
    if (from !== undefined) assertLSN(from, 'fromLsn');
    if (limit !== Number.POSITIVE_INFINITY && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new RangeError('limit must be a non-negative safe integer or Infinity');
    }
    const output = [];
    if (limit === 0) return output;
    for (const event of this._events) {
      if (event.lsn > to) break;
      if ((after !== null && event.lsn <= after) || (from !== undefined && event.lsn < from)) continue;
      output.push(cloneEvent(event));
      if (output.length === limit) break;
    }
    return output;
  }

  /**
   * Replays events inclusively from an arbitrary LSN.
   * @param {number | { fromLsn?: number, afterLsn?: number, toLsn?: number,
   *   limit?: number }} [fromLsn]
   * @param {object} [options]
   */
  replay(fromLsn = 0, options = {}) {
    if (typeof fromLsn === 'object') return this.read({ ...fromLsn, fromLsn: fromLsn.fromLsn ?? 0 });
    return this.read({ ...options, fromLsn });
  }

  /**
   * @param {number | { cursor?: number, limit?: number }} [cursor]
   * @param {number} [limit]
   * @returns {CDCPage}
   */
  paginate(cursor = 0, limit = 100) {
    if (typeof cursor === 'object') {
      limit = cursor.limit ?? 100;
      cursor = cursor.cursor ?? 0;
    }
    assertLSN(cursor, 'cursor');
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('Page limit must be a positive safe integer');
    }
    const selected = this.read({ afterLsn: cursor, limit: limit + 1 });
    const hasMore = selected.length > limit;
    const events = hasMore ? selected.slice(0, limit) : selected;
    return {
      events,
      nextCursor: events.at(-1)?.lsn ?? cursor,
      hasMore,
    };
  }

  page(cursor = 0, limit = 100) { return this.paginate(cursor, limit); }

  /**
   * Trims events before an LSN and/or to a maximum retained count. When consumer
   * preservation is requested, events after any group's committed offset remain.
   * @param {number | { beforeLsn?: number, maxEntries?: number,
   *   preserveConsumers?: boolean }} [options]
   * @param {{ preserveConsumers?: boolean }} [trimOptions]
   */
  trim(options = {}, trimOptions = {}) {
    this._requireOpen();
    if (typeof options === 'number') options = { ...trimOptions, beforeLsn: options };
    assertObject(options, 'trim options');
    const before = options.beforeLsn ?? 0;
    const maxEntries = options.maxEntries ?? Number.POSITIVE_INFINITY;
    const preserveConsumers = options.preserveConsumers ?? false;
    assertLSN(before, 'beforeLsn');
    if (maxEntries !== Number.POSITIVE_INFINITY
      && (!Number.isSafeInteger(maxEntries) || maxEntries < 0)) {
      throw new RangeError('maxEntries must be a non-negative safe integer or Infinity');
    }
    if (typeof preserveConsumers !== 'boolean') throw new TypeError('preserveConsumers must be a boolean');

    let minimumOffset = Number.MAX_SAFE_INTEGER;
    if (preserveConsumers) {
      for (const { offset } of this._offsets.values()) minimumOffset = Math.min(minimumOffset, offset);
    }
    const remove = new Set();
    for (const event of this._events) {
      if (event.lsn < before && event.lsn <= minimumOffset) remove.add(event.lsn);
    }
    const excess = Math.max(0, this._events.length - maxEntries);
    if (excess > 0) {
      let candidates = 0;
      for (const event of this._events) {
        if (event.lsn <= minimumOffset && !remove.has(event.lsn)) {
          remove.add(event.lsn);
          candidates += 1;
          if (candidates === excess) break;
        }
      }
    }
    if (remove.size === 0) return { removed: 0, remaining: this._events.length };
    const retained = this._events.filter((event) => !remove.has(event.lsn));
    this._rewriteEvents(retained);
    this._events = retained;
    for (const lsn of remove) this._byLsn.delete(lsn);
    this._outboxIds = new Set();
    for (const event of retained) {
      if (typeof event.metadata?.outboxId === 'string') this._outboxIds.add(event.metadata.outboxId);
    }
    this._metrics.trimmed += remove.size;
    return { removed: remove.size, remaining: this._events.length };
  }

  retentionTrim(options = {}, trimOptions = {}) { return this.trim(options, trimOptions); }

  /**
   * Retains only the newest PUT/DELETE for each key. Transaction markers are kept
   * by default because they carry independent commit semantics.
   * @param {{ dropDeletes?: boolean, keepTransactions?: boolean }} [options]
   */
  compact(options = {}) {
    this._requireOpen();
    assertObject(options, 'compaction options');
    const dropDeletes = options.dropDeletes ?? false;
    const keepTransactions = options.keepTransactions ?? true;
    if (typeof dropDeletes !== 'boolean' || typeof keepTransactions !== 'boolean') {
      throw new TypeError('dropDeletes and keepTransactions must be booleans');
    }
    const newest = new Map();
    for (const event of this._events) {
      if (event.type !== TX_COMMIT) newest.set(mapId(event.key), event.lsn);
    }
    const retained = this._events.filter((event) => (
      event.type === TX_COMMIT
        ? keepTransactions
        : newest.get(mapId(event.key)) === event.lsn && !(dropDeletes && event.type === DELETE)
    ));
    const removed = this._events.length - retained.length;
    if (removed === 0) return { removed: 0, remaining: retained.length };
    this._rewriteEvents(retained);
    this._events = retained;
    this._byLsn = new Map(retained.map((event) => [event.lsn, event]));
    this._outboxIds = new Set();
    for (const event of retained) {
      if (typeof event.metadata?.outboxId === 'string') this._outboxIds.add(event.metadata.outboxId);
    }
    this._metrics.compacted += removed;
    return { removed, remaining: retained.length };
  }

  compactByKey(options = {}) { return this.compact(options); }

  /** @param {string | number} group @returns {number} */
  offset(group) {
    assertGroup(group);
    return this._offsets.get(mapId(group))?.offset ?? 0;
  }

  getOffset(group) { return this.offset(group); }

  /** @param {string | number} group @param {number} lsn */
  commit(group, lsn) {
    this._requireOpen();
    assertGroup(group);
    assertLSN(lsn, 'consumer offset');
    if (lsn > this._lastLSN) throw new RangeError('Consumer offset cannot exceed the last LSN');
    const id = mapId(group);
    const previous = this._offsets.get(id);
    const current = previous?.offset ?? 0;
    if (lsn <= current) return current;
    this._offsets.set(id, { group, offset: lsn });
    try {
      this._writeOffsets();
    } catch (error) {
      if (previous === undefined) this._offsets.delete(id);
      else this._offsets.set(id, previous);
      throw error;
    }
    return lsn;
  }

  acknowledge(group, lsn) { return this.commit(group, lsn); }
  ack(group, lsn) { return this.commit(group, lsn); }

  /** @param {string | number} group @param {number} [offset] */
  resetConsumer(group, offset = 0) {
    this._requireOpen();
    assertGroup(group);
    assertLSN(offset, 'consumer offset');
    if (offset > this._lastLSN) throw new RangeError('Consumer offset cannot exceed the last LSN');
    const id = mapId(group);
    const previous = this._offsets.get(id);
    this._offsets.set(id, { group, offset });
    try {
      this._writeOffsets();
    } catch (error) {
      if (previous === undefined) this._offsets.delete(id);
      else this._offsets.set(id, previous);
      throw error;
    }
    return offset;
  }

  consumerGroups() {
    return [...this._offsets.values()]
      .sort((left, right) => mapId(left.group).localeCompare(mapId(right.group)))
      .map(({ group, offset }) => ({ group, offset }));
  }

  /** @param {string | number} group @param {object | number} [options] */
  readGroup(group, options = {}) {
    if (typeof options === 'number') options = { limit: options };
    return this.read({ ...options, afterLsn: this.offset(group), fromLsn: undefined });
  }

  poll(group, options = {}) { return this.readGroup(group, options); }

  /**
   * Processes a finite batch in LSN order and commits each event only after its
   * handler completes successfully.
   * @param {string | number} group
   * @param {(event: CDCEvent) => any} handler
   * @param {{ limit?: number, commit?: boolean }} [options]
   */
  async consume(group, handler, options = {}) {
    if (typeof handler !== 'function') throw new TypeError('consumer handler must be a function');
    const events = this.readGroup(group, { limit: options.limit ?? 100 });
    const shouldCommit = options.commit ?? true;
    if (typeof shouldCommit !== 'boolean') throw new TypeError('commit must be a boolean');
    let processed = 0;
    for (const event of events) {
      await handler(event);
      if (shouldCommit) this.commit(group, event.lsn);
      processed += 1;
    }
    return processed;
  }

  /** @param {string | number} group */
  createConsumer(group) {
    assertGroup(group);
    return new CDCConsumer(this, group);
  }

  close() {
    this._closeLogFd();
    this._closed = true;
  }
}

export class CDCConsumer {
  /** @param {CDCLog} log @param {string | number} group */
  constructor(log, group) {
    if (!(log instanceof CDCLog)) throw new TypeError('log must be a CDCLog');
    assertGroup(group);
    this.log = log;
    this.group = group;
  }

  get offset() { return this.log.offset(this.group); }
  read(options = {}) { return this.log.readGroup(this.group, options); }
  poll(options = {}) { return this.read(options); }
  commit(lsn) { return this.log.commit(this.group, lsn); }
  ack(lsn) { return this.commit(lsn); }
  consume(handler, options = {}) { return this.log.consume(this.group, handler, options); }
}

export const ChangeDataCaptureLog = CDCLog;
export const CDC = CDCLog;
export default CDCLog;
