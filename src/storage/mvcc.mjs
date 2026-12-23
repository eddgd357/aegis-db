import { Buffer } from 'node:buffer';

export const SNAPSHOT_ISOLATION = 'SNAPSHOT_ISOLATION';
export const SERIALIZABLE = 'SERIALIZABLE';
export const OCC = 'OCC';
export const PESSIMISTIC = 'PESSIMISTIC';

/** @param {unknown} value @param {string} name */
function assertOptions(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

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

/** @param {Buffer} key @returns {string} */
function keyId(key) {
  return key.toString('hex');
}

/** @param {unknown} value @param {string} name @returns {string | number} */
function transactionId(value, name = 'transactionId') {
  if ((typeof value !== 'string' && typeof value !== 'number') || value === '') {
    throw new TypeError(`${name} must be a non-empty string or number`);
  }
  return value;
}

/** @param {unknown} value @returns {string} */
function normalizeIsolation(value = SNAPSHOT_ISOLATION) {
  const normalized = String(value).toUpperCase().replaceAll('-', '_').replaceAll(' ', '_');
  if (normalized === 'SI' || normalized === 'SNAPSHOT') {
    return SNAPSHOT_ISOLATION;
  }
  if (normalized === SNAPSHOT_ISOLATION || normalized === SERIALIZABLE) {
    return normalized;
  }
  throw new RangeError(`Unknown isolation mode: ${value}`);
}

/** @param {unknown} value @returns {string} */
function normalizeMode(value = OCC) {
  const normalized = String(value).toUpperCase().replaceAll('-', '_').replaceAll(' ', '_');
  if (normalized === 'OPTIMISTIC' || normalized === 'OPTIMISTIC_CONCURRENCY_CONTROL') {
    return OCC;
  }
  if (normalized === '2PL' || normalized === 'PESSIMISTIC_2PL'
    || normalized === 'PESSIMISTIC_CONCURRENCY_CONTROL') {
    return PESSIMISTIC;
  }
  if (normalized === OCC || normalized === PESSIMISTIC) {
    return normalized;
  }
  throw new RangeError(`Unknown concurrency mode: ${value}`);
}

export class MVCCError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class TransactionStateError extends MVCCError {
  /** @param {string | number} id @param {string} state @param {string} operation */
  constructor(id, state, operation) {
    super(`Cannot ${operation} transaction ${id} in state ${state}`);
    this.transactionId = id;
    this.state = state;
    this.operation = operation;
  }
}

export class WriteConflictError extends MVCCError {
  /**
   * @param {string | number} id
   * @param {Uint8Array | string} key
   * @param {{ snapshotSeq?: number, conflictSeq?: number, reason?: string }} [details]
   */
  constructor(id, key, details = {}) {
    const bytes = toBytes(key, 'key');
    const reason = details.reason ?? 'a newer committed version exists';
    super(`Write conflict for transaction ${id} on key ${bytes.toString()}: ${reason}`);
    this.transactionId = id;
    this.key = bytes;
    this.snapshotSeq = details.snapshotSeq;
    this.conflictSeq = details.conflictSeq;
    this.reason = details.reason ?? 'write-conflict';
  }
}

export class DeadlockError extends MVCCError {
  /** @param {Array<string | number>} cycle @param {string | number} [victim] */
  constructor(cycle, victim) {
    if (!Array.isArray(cycle) || cycle.length < 2) {
      throw new TypeError('Deadlock cycle must contain at least two transaction entries');
    }
    const selected = victim ?? cycle[cycle.length - 2];
    super(`Deadlock detected: ${cycle.join(' -> ')}; aborting transaction ${selected}`);
    this.cycle = cycle.slice();
    this.path = this.cycle;
    this.victim = selected;
    this.transactionId = selected;
  }
}

export class LockTimeoutError extends MVCCError {
  /** @param {Uint8Array | string} key @param {string | number} id @param {number} timeout */
  constructor(key, id, timeout) {
    const bytes = toBytes(key, 'key');
    super(`Transaction ${id} timed out after ${timeout}ms waiting for lock on ${bytes.toString()}`);
    this.key = bytes;
    this.transactionId = id;
    this.timeout = timeout;
  }
}

export class Snapshot {
  /** @param {SnapshotRegistry} registry @param {number} sequence */
  constructor(registry, sequence) {
    this._registry = registry;
    this.sequence = sequence;
    this._refs = 1;
    this._released = false;
  }

  get seq() { return this.sequence; }
  get timestamp() { return this.sequence; }
  get refCount() { return this._refs; }
  get refs() { return this._refs; }
  get released() { return this._released; }

  ref() {
    if (this._refs === 0) {
      throw new Error('Cannot reference a released snapshot');
    }
    if (this._refs === Number.MAX_SAFE_INTEGER) {
      throw new RangeError('Snapshot reference count overflow');
    }
    this._refs += 1;
    this._registry._retain(this.sequence);
    return this;
  }

  unref() {
    if (this._refs === 0) {
      throw new Error('Snapshot reference count is already zero');
    }
    this._refs -= 1;
    this._registry._release(this.sequence);
    if (this._refs === 0) {
      this._released = true;
      this._registry._forget(this);
    }
    return this._refs;
  }

  release() { return this.unref(); }
}

export class SnapshotRegistry {
  /** @param {{ initialSequence?: number, sequence?: number }} [options] */
  constructor(options = {}) {
    assertOptions(options, 'SnapshotRegistry options');
    const initialSequence = options.initialSequence ?? options.sequence ?? 0;
    assertSequence(initialSequence, 'initialSequence');
    this._sequence = initialSequence;
    /** @type {Map<number, number>} */
    this._counts = new Map();
    /** @type {Set<Snapshot>} */
    this._snapshots = new Set();
  }

  get currentSequence() { return this._sequence; }
  get current() { return this._sequence; }
  get sequence() { return this._sequence; }
  get lastSequence() { return this._sequence; }
  get activeSnapshots() { return this._snapshots.size; }
  get size() { return this._snapshots.size; }

  nextSequence() {
    if (this._sequence === Number.MAX_SAFE_INTEGER) {
      throw new RangeError('Sequence number overflow');
    }
    this._sequence += 1;
    return this._sequence;
  }

  allocate() { return this.nextSequence(); }
  nextTimestamp() { return this.nextSequence(); }
  timestamp() { return this.nextSequence(); }

  /** @param {number} sequence */
  _advance(sequence) {
    assertSequence(sequence, 'sequence');
    if (sequence < this._sequence) {
      throw new RangeError('Sequence numbers cannot move backwards');
    }
    this._sequence = sequence;
  }

  /** @param {number} [sequence] @returns {Snapshot} */
  createSnapshot(sequence = this._sequence) {
    assertSequence(sequence, 'snapshot sequence');
    if (sequence > this._sequence) {
      throw new RangeError('Cannot create a snapshot above the current sequence');
    }
    const snapshot = new Snapshot(this, sequence);
    this._snapshots.add(snapshot);
    this._retain(sequence);
    return snapshot;
  }

  /** @param {number} [sequence] */
  acquire(sequence) { return this.createSnapshot(sequence); }

  /** @param {number} sequence */
  _retain(sequence) {
    const count = this._counts.get(sequence) ?? 0;
    if (count === Number.MAX_SAFE_INTEGER) {
      throw new RangeError('Snapshot reference count overflow');
    }
    this._counts.set(sequence, count + 1);
  }

  /** @param {number} sequence */
  _release(sequence) {
    const count = this._counts.get(sequence);
    if (count === undefined) {
      throw new Error('Snapshot registry count is inconsistent');
    }
    if (count === 1) {
      this._counts.delete(sequence);
    } else {
      this._counts.set(sequence, count - 1);
    }
  }

  /** @param {Snapshot} snapshot */
  _forget(snapshot) {
    this._snapshots.delete(snapshot);
  }

  /** @param {Snapshot} snapshot */
  releaseSnapshot(snapshot) {
    if (!(snapshot instanceof Snapshot) || !this._snapshots.has(snapshot)) {
      throw new TypeError('snapshot must belong to this SnapshotRegistry');
    }
    const remaining = snapshot.unref();
    if (remaining === 0) {
      this._snapshots.delete(snapshot);
    }
    return remaining;
  }

  release(snapshot) { return this.releaseSnapshot(snapshot); }

  oldestActiveSnapshot() {
    let oldest = this._sequence;
    for (const sequence of this._counts.keys()) {
      oldest = Math.min(oldest, sequence);
    }
    return oldest;
  }
}

export class WriteBatch {
  /** @param {Array<{ type: 'put' | 'delete', key: Uint8Array | string, value?: Uint8Array | string }>} [operations] */
  constructor(operations = []) {
    if (!Array.isArray(operations)) {
      throw new TypeError('WriteBatch operations must be an array');
    }
    /** @type {Array<{ type: 'put' | 'delete', key: Buffer, value: Buffer }>} */
    this._operations = [];
    /** @type {Array<{ name: string, length: number }>} */
    this._savepoints = [];
    for (const operation of operations) {
      if (operation.type === 'put') {
        this.put(operation.key, operation.value);
      } else if (operation.type === 'delete') {
        this.delete(operation.key);
      } else {
        throw new RangeError(`Unknown write operation: ${operation.type}`);
      }
    }
  }

  get length() { return this._operations.length; }
  get size() { return this._operations.length; }

  /** @param {Uint8Array | string} key @param {Uint8Array | string} value */
  put(key, value) {
    this._operations.push({
      type: 'put',
      key: toBytes(key, 'key'),
      value: toBytes(value, 'value'),
    });
    return this;
  }

  /** @param {Uint8Array | string} key */
  delete(key) {
    this._operations.push({
      type: 'delete',
      key: toBytes(key, 'key'),
      value: Buffer.alloc(0),
    });
    return this;
  }

  /** @param {Uint8Array | string} key */
  latest(key) {
    const bytes = toBytes(key, 'key');
    for (let index = this._operations.length - 1; index >= 0; index -= 1) {
      const operation = this._operations[index];
      if (operation.key.equals(bytes)) {
        return { ...operation, key: Buffer.from(operation.key), value: Buffer.from(operation.value) };
      }
    }
    return null;
  }

  /** @param {Uint8Array | string} key */
  get(key) {
    const operation = this.latest(key);
    return operation === null || operation.type === 'delete' ? null : operation.value;
  }

  get operations() {
    return this._operations.map((operation) => ({
      ...operation,
      key: Buffer.from(operation.key),
      value: Buffer.from(operation.value),
    }));
  }

  entries() { return this.operations; }

  /** Returns the final operation for each key, in deterministic key order. */
  finalOperations() {
    const final = new Map();
    for (const operation of this._operations) {
      final.set(keyId(operation.key), operation);
    }
    return [...final.values()]
      .sort((left, right) => left.key.compare(right.key))
      .map((operation) => ({
        ...operation,
        key: Buffer.from(operation.key),
        value: Buffer.from(operation.value),
      }));
  }

  /** @param {string} name */
  savepoint(name) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('Savepoint name must be a non-empty string');
    }
    this._savepoints.push({ name, length: this._operations.length });
    return this;
  }

  /** @param {string} name */
  rollbackTo(name) {
    const index = this._savepoints.map((entry) => entry.name).lastIndexOf(name);
    if (index < 0) {
      throw new RangeError(`Unknown savepoint: ${name}`);
    }
    const savepoint = this._savepoints[index];
    this._operations.length = savepoint.length;
    this._savepoints.length = index + 1;
    return this;
  }

  rollback(name) { return this.rollbackTo(name); }

  clear() {
    this._operations.length = 0;
    this._savepoints.length = 0;
    return this;
  }
}

export class WaitForGraph {
  /** @param {{ chooseVictim?: (cycle: Array<string | number>) => string | number }} [options] */
  constructor(options = {}) {
    assertOptions(options, 'WaitForGraph options');
    if (options.chooseVictim !== undefined && typeof options.chooseVictim !== 'function') {
      throw new TypeError('chooseVictim must be a function');
    }
    this._chooseVictim = options.chooseVictim ?? ((cycle) => cycle.reduce((youngest, id) => {
      if (typeof id === 'number' && typeof youngest === 'number') {
        return Math.max(id, youngest);
      }
      return String(id).localeCompare(String(youngest)) > 0 ? id : youngest;
    }));
    /** @type {Map<string | number, Set<string | number>>} */
    this._edges = new Map();
  }

  get size() {
    let size = 0;
    for (const holders of this._edges.values()) {
      size += holders.size;
    }
    return size;
  }

  get edges() {
    return [...this._edges].flatMap(([waiter, holders]) => (
      [...holders].map((holder) => [waiter, holder])
    ));
  }

  /** @param {string | number} waiter @param {string | number} holder */
  addWait(waiter, holder) {
    if (waiter === holder) {
      throw new DeadlockError([waiter, holder], waiter);
    }
    let holders = this._edges.get(waiter);
    if (holders === undefined) {
      holders = new Set();
      this._edges.set(waiter, holders);
    }
    if (holders.has(holder)) {
      return null;
    }
    holders.add(holder);
    const cycle = this.detectCycle(waiter);
    if (cycle !== null) {
      holders.delete(holder);
      if (holders.size === 0) {
        this._edges.delete(waiter);
      }
      const victim = this._chooseVictim(cycle.slice(0, -1));
      if (!cycle.slice(0, -1).includes(victim)) {
        throw new RangeError('Deadlock victim must be a transaction in the cycle');
      }
      throw new DeadlockError(cycle, victim);
    }
    return null;
  }

  addEdge(waiter, holder) { return this.addWait(waiter, holder); }

  /** @param {string | number} waiter @param {string | number} holder */
  removeWait(waiter, holder) {
    const holders = this._edges.get(waiter);
    if (holders === undefined) {
      return false;
    }
    const removed = holders.delete(holder);
    if (holders.size === 0) {
      this._edges.delete(waiter);
    }
    return removed;
  }

  removeEdge(waiter, holder) { return this.removeWait(waiter, holder); }

  /** @param {string | number} id */
  removeTransaction(id) {
    this._edges.delete(id);
    for (const [waiter, holders] of this._edges) {
      holders.delete(id);
      if (holders.size === 0) {
        this._edges.delete(waiter);
      }
    }
  }

  /** @param {string | number} [start] @returns {Array<string | number> | null} */
  detectCycle(start) {
    const roots = start === undefined ? this._edges.keys() : [start];
    for (const root of roots) {
      const path = [];
      const visiting = new Map();
      const visited = new Set();
      const frames = [];
      const enter = (node) => {
        visiting.set(node, path.length);
        path.push(node);
        frames.push({ neighbors: [...this._edges.get(node) ?? []], index: 0 });
      };
      enter(root);
      while (frames.length > 0) {
        const frame = frames.at(-1);
        if (frame.index >= frame.neighbors.length) {
          const node = path.pop();
          visiting.delete(node);
          visited.add(node);
          frames.pop();
          continue;
        }
        const next = frame.neighbors[frame.index];
        frame.index += 1;
        if (visiting.has(next)) {
          return [...path.slice(visiting.get(next)), next];
        }
        if (!visited.has(next)) {
          enter(next);
        }
      }
    }
    return null;
  }
}

export class LockManager {
  /**
   * @param {{ timeout?: number, lockTimeout?: number, waitForGraph?: WaitForGraph,
   *   onDeadlock?: (id: string | number, error: DeadlockError) => void,
   *   onTimeout?: (id: string | number, error: LockTimeoutError) => void }} [options]
   */
  constructor(options = {}) {
    assertOptions(options, 'LockManager options');
    this.timeout = options.timeout ?? options.lockTimeout ?? 1000;
    this._validateTimeout(this.timeout);
    this.graph = options.waitForGraph ?? new WaitForGraph();
    if (!(this.graph instanceof WaitForGraph)) {
      throw new TypeError('waitForGraph must be a WaitForGraph');
    }
    this._onDeadlock = options.onDeadlock ?? null;
    this._onTimeout = options.onTimeout ?? null;
    /** @type {Map<string, object>} */
    this._locks = new Map();
  }

  /** @param {number} timeout */
  _validateTimeout(timeout) {
    if (typeof timeout !== 'number' || Number.isNaN(timeout) || timeout < 0) {
      throw new RangeError('Lock timeout must be a non-negative number');
    }
  }

  /**
   * @param {Uint8Array | string} key
   * @param {string | number} id
   * @param {{ timeout?: number } | number} [options]
   */
  async acquire(key, id, options = {}) {
    const bytes = toBytes(key, 'key');
    const txId = transactionId(id);
    if (typeof options === 'number') {
      options = { timeout: options };
    }
    assertOptions(options, 'lock options');
    const timeout = options.timeout ?? this.timeout;
    this._validateTimeout(timeout);
    const idKey = keyId(bytes);
    let record = this._locks.get(idKey);
    if (record === undefined) {
      record = { key: bytes, owner: null, queue: [] };
      this._locks.set(idKey, record);
    }
    if (record.owner === null) {
      record.owner = txId;
      return true;
    }
    if (record.owner === txId) {
      return true;
    }

    const request = {
      key: bytes,
      idKey,
      txId,
      owner: record.owner,
      settled: false,
      timer: null,
      resolve: null,
      reject: null,
      promise: null,
    };
    request.promise = new Promise((resolve, reject) => {
      request.resolve = resolve;
      request.reject = reject;
    });
    record.queue.push(request);
    try {
      this.graph.addWait(txId, record.owner);
    } catch (error) {
      if (!(error instanceof DeadlockError)) {
        this._removeRequest(request);
        this._cleanup(idKey);
        throw error;
      }
      if (this._onDeadlock !== null) {
        this._onDeadlock(error.victim, error);
      } else {
        this.releaseAll(error.victim, error);
      }
      return request.promise;
    }

    if (Number.isFinite(timeout)) {
      request.timer = setTimeout(() => {
        if (request.settled) {
          return;
        }
        const error = new LockTimeoutError(bytes, txId, timeout);
        if (this._onTimeout !== null) {
          this._onTimeout(txId, error);
        }
        if (!request.settled) {
          this._removeRequest(request);
          this._settle(request, false, error);
        }
        this._cleanup(idKey);
      }, timeout);
      request.timer.unref?.();
    }
    return request.promise;
  }

  lock(key, id, options) { return this.acquire(key, id, options); }

  /** @param {object} request @param {boolean} acquired @param {unknown} [value] */
  _settle(request, acquired, value) {
    if (request.settled) {
      return;
    }
    request.settled = true;
    if (request.timer !== null) {
      clearTimeout(request.timer);
      request.timer = null;
    }
    if (acquired) {
      request.resolve(value ?? true);
    } else {
      request.reject(value);
    }
  }

  /** @param {object} request */
  _removeRequest(request) {
    const record = this._locks.get(request.idKey);
    if (record !== undefined) {
      const index = record.queue.indexOf(request);
      if (index >= 0) {
        record.queue.splice(index, 1);
      }
    }
    this.graph.removeWait(request.txId, request.owner);
  }

  /** @param {string} idKey */
  _cleanup(idKey) {
    const record = this._locks.get(idKey);
    if (record !== undefined && record.owner === null && record.queue.length === 0) {
      this._locks.delete(idKey);
    }
  }

  /** @param {string} idKey @param {string | number | null} previousOwner */
  _wake(idKey, previousOwner = null) {
    const record = this._locks.get(idKey);
    if (record === undefined || record.owner !== null) {
      return;
    }
    const next = record.queue.shift();
    if (next === undefined) {
      this._locks.delete(idKey);
      return;
    }
    record.owner = next.txId;
    this.graph.removeWait(next.txId, previousOwner ?? next.owner);
    for (const waiting of record.queue) {
      this.graph.removeWait(waiting.txId, previousOwner ?? waiting.owner);
      waiting.owner = next.txId;
      this.graph.addWait(waiting.txId, next.txId);
    }
    this._settle(next, true);
  }

  /**
   * Releases one lock when both arguments are supplied, or every lock held and
   * awaited by a transaction when only its id is supplied.
   *
   * @param {Uint8Array | string | number} keyOrId
   * @param {string | number | Error} [idOrReason]
   * @param {Error} [reason]
   */
  release(keyOrId, idOrReason, reason) {
    if (idOrReason === undefined || idOrReason instanceof Error) {
      return this.releaseAll(keyOrId, idOrReason);
    }
    const bytes = toBytes(keyOrId, 'key');
    const idKey = keyId(bytes);
    const txId = transactionId(idOrReason);
    const record = this._locks.get(idKey);
    if (record === undefined || record.owner !== txId) {
      return false;
    }
    record.owner = null;
    this._wake(idKey, txId);
    return true;
  }

  /** @param {string | number} id @param {Error} [reason] */
  releaseAll(id, reason) {
    const txId = transactionId(id);
    this.graph.removeTransaction(txId);
    for (const [idKey, record] of [...this._locks]) {
      for (const request of [...record.queue]) {
        if (request.txId === txId) {
          this._removeRequest(request);
          this._settle(request, false, reason ?? new TransactionStateError(txId, 'released', 'wait for a lock'));
        }
      }
      if (record.owner === txId) {
        record.owner = null;
        this._wake(idKey, txId);
      }
      this._cleanup(idKey);
    }
  }

  /** @param {Uint8Array | string} key */
  owner(key) {
    const idKey = keyId(toBytes(key, 'key'));
    return this._locks.get(idKey)?.owner ?? null;
  }

  /** @param {Uint8Array | string} key */
  isLocked(key) { return this.owner(key) !== null; }

  /** @param {Uint8Array | string} key */
  waitingCount(key) {
    const idKey = keyId(toBytes(key, 'key'));
    return this._locks.get(idKey)?.queue.length ?? 0;
  }
}

export class Transaction {
  /** @param {TransactionManager} manager @param {number} id @param {object} options */
  constructor(manager, id, options) {
    this.manager = manager;
    this.id = id;
    this.snapshot = manager.snapshots.createSnapshot();
    this.snapshotSeq = this.snapshot.sequence;
    this.isolation = normalizeIsolation(options.isolation ?? manager.isolation);
    this.mode = normalizeMode(options.mode ?? options.concurrency ?? manager.mode);
    this.state = 'active';
    this.commitSeq = null;
    this.writeBatch = new WriteBatch();
    /** @type {Map<string, { key: Buffer, sequence: number }>} */
    this._readSet = new Map();
    /** @type {Array<object>} */
    this._rangeReads = [];
    /** @type {Set<string>} */
    this._lockKeys = new Set();
    /** @type {Map<string, number>} */
    this._lockSequences = new Map();
    this._abortError = null;
  }

  get readSet() {
    return [...this._readSet.values()].map((entry) => ({ ...entry, key: Buffer.from(entry.key) }));
  }

  get writeSet() { return this.writeBatch.finalOperations(); }
  get active() { return this.state === 'active'; }

  /** @param {string} operation @param {boolean} [allowPrepared] */
  _assertState(operation, allowPrepared = false) {
    const valid = this.state === 'active' || (allowPrepared && this.state === 'prepared');
    if (!valid) {
      if (this.state === 'aborted' && this._abortError !== null) {
        throw this._abortError;
      }
      throw new TransactionStateError(this.id, this.state, operation);
    }
  }

  /** @param {Uint8Array | string} key */
  async _lock(key) {
    if (this.mode !== PESSIMISTIC) {
      return;
    }
    const bytes = toBytes(key, 'key');
    await this.manager.locks.acquire(bytes, this.id, { timeout: this.manager.lockTimeout });
    this._assertState('acquire a lock');
    this._lockKeys.add(keyId(bytes));
    this._lockSequences.set(keyId(bytes), this.manager.snapshots.currentSequence);
  }

  /** @param {Uint8Array | string} key */
  async get(key) {
    this._assertState('read');
    const bytes = toBytes(key, 'key');
    const own = this.writeBatch.latest(bytes);
    if (own !== null) {
      return own.type === 'delete' ? null : own.value;
    }
    const result = await this.manager._readCommitted(bytes, this.snapshotSeq);
    this._assertState('read');
    this._readSet.set(keyId(bytes), { key: bytes, sequence: result.sequence });
    return result.value;
  }

  /** @param {Uint8Array | string} key */
  async getForUpdate(key) {
    this._assertState('read for update');
    const bytes = toBytes(key, 'key');
    await this._lock(bytes);
    const own = this.writeBatch.latest(bytes);
    if (own !== null) {
      return own.type === 'delete' ? null : own.value;
    }
    const result = await this.manager._readCommitted(
      bytes,
      this.manager.snapshots.currentSequence,
    );
    this._assertState('read for update');
    this._readSet.set(keyId(bytes), { key: bytes, sequence: result.sequence });
    return result.value;
  }

  /** @param {Uint8Array | string} key @param {Uint8Array | string} value */
  async put(key, value) {
    this._assertState('write');
    const bytes = toBytes(key, 'key');
    const contents = toBytes(value, 'value');
    await this._lock(bytes);
    this._assertState('write');
    this.writeBatch.put(bytes, contents);
    return this;
  }

  /** @param {Uint8Array | string} key */
  async delete(key) {
    this._assertState('write');
    const bytes = toBytes(key, 'key');
    await this._lock(bytes);
    this._assertState('write');
    this.writeBatch.delete(bytes);
    return this;
  }

  /** @param {string} name */
  savepoint(name) {
    this._assertState('create a savepoint');
    this.writeBatch.savepoint(name);
    return this;
  }

  /** @param {string} name */
  rollbackTo(name) {
    this._assertState('roll back to a savepoint');
    this.writeBatch.rollbackTo(name);
    return this;
  }

  rollbackToSavepoint(name) { return this.rollbackTo(name); }

  /**
   * @param {Uint8Array | string} [startKey]
   * @param {Uint8Array | string} [endKey]
   * @param {{ inclusiveStart?: boolean, inclusiveEnd?: boolean, limit?: number,
   *   reverse?: boolean }} [options]
   */
  async scan(startKey, endKey, options = {}) {
    this._assertState('scan');
    assertOptions(options, 'scan options');
    const start = startKey === undefined ? null : toBytes(startKey, 'startKey');
    const end = endKey === undefined ? null : toBytes(endKey, 'endKey');
    const inclusiveStart = options.inclusiveStart ?? true;
    const inclusiveEnd = options.inclusiveEnd ?? false;
    const predicate = { start, end, inclusiveStart, inclusiveEnd };
    this._rangeReads.push(predicate);
    const committed = await this.manager._scanCommitted(start, end, {
      ...options,
      snapshotSeq: this.snapshotSeq,
      limit: undefined,
      reverse: false,
    });
    this._assertState('scan');
    const merged = new Map(committed.map(([key, value]) => [keyId(key), { key, value }]));
    for (const operation of this.writeBatch.finalOperations()) {
      if (!inRange(operation.key, predicate)) {
        continue;
      }
      if (operation.type === 'delete') {
        merged.delete(keyId(operation.key));
      } else {
        merged.set(keyId(operation.key), { key: operation.key, value: operation.value });
      }
    }
    let entries = [...merged.values()].sort((left, right) => left.key.compare(right.key));
    if (options.reverse === true) {
      entries.reverse();
    }
    if (options.limit !== undefined) {
      assertLimit(options.limit);
      entries = entries.slice(0, options.limit);
    }
    return entries.map(({ key, value }) => [Buffer.from(key), Buffer.from(value)]);
  }

  range(startKey, endKey, options) { return this.scan(startKey, endKey, options); }

  async prepare() {
    this._assertState('prepare');
    this.state = 'preparing';
    try {
      await this.manager._prepareTransaction(this);
      this.state = 'prepared';
      return this;
    } catch (error) {
      if (this.state !== 'aborted') {
        this.manager._abortTransaction(this, error);
      }
      throw error;
    }
  }

  async commit() {
    this._assertState('commit', true);
    this.state = 'committing';
    try {
      return await this.manager._commitTransaction(this);
    } catch (error) {
      if (this.state !== 'aborted') {
        this.manager._abortTransaction(this, error);
      }
      throw error;
    }
  }

  async rollback() {
    if (this.state === 'aborted') {
      return;
    }
    this._assertState('roll back', true);
    this.manager._abortTransaction(this, null);
  }

  abort() { return this.rollback(); }
}

/** @param {number} limit */
function assertLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError('Scan limit must be a non-negative safe integer');
  }
}

/** @param {Buffer} key @param {object} range */
function inRange(key, range) {
  const afterStart = range.start === null
    || key.compare(range.start) > 0
    || (range.inclusiveStart && key.compare(range.start) === 0);
  const beforeEnd = range.end === null
    || key.compare(range.end) < 0
    || (range.inclusiveEnd && key.compare(range.end) === 0);
  return afterStart && beforeEnd;
}

/**
 * @param {{ versions: Array<{ sequence: number, type: string, value: Buffer }> }} record
 * @param {number} snapshotSeq
 */
function visibleVersion(record, snapshotSeq) {
  for (let index = record.versions.length - 1; index >= 0; index -= 1) {
    const version = record.versions[index];
    if (version.sequence <= snapshotSeq) return version;
  }
  return undefined;
}

export class TransactionManager {
  /**
   * @param {object | null} [store]
   * @param {{ isolation?: string, mode?: string, concurrency?: string,
   *   lockTimeout?: number, snapshots?: SnapshotRegistry }} [options]
   */
  constructor(store = null, options = {}) {
    if (store !== null && typeof store === 'object'
      && typeof store.get !== 'function' && typeof store.writeBatch !== 'function'
      && (store.store !== undefined || store.isolation !== undefined || store.mode !== undefined
        || store.concurrency !== undefined || store.lockTimeout !== undefined
        || store.snapshots !== undefined || Object.keys(store).length === 0)) {
      options = store;
      store = options.store ?? null;
    }
    if (store !== null && (typeof store !== 'object' || typeof store.get !== 'function')) {
      throw new TypeError('store must provide get()');
    }
    assertOptions(options, 'TransactionManager options');
    this.store = store;
    this.isolation = normalizeIsolation(options.isolation ?? SNAPSHOT_ISOLATION);
    this.mode = normalizeMode(options.mode ?? options.concurrency ?? OCC);
    this.lockTimeout = options.lockTimeout ?? 1000;
    if (typeof this.lockTimeout !== 'number' || Number.isNaN(this.lockTimeout) || this.lockTimeout < 0) {
      throw new RangeError('lockTimeout must be a non-negative number');
    }
    this.snapshots = options.snapshots ?? new SnapshotRegistry();
    if (!(this.snapshots instanceof SnapshotRegistry)) {
      throw new TypeError('snapshots must be a SnapshotRegistry');
    }
    /** @type {Map<string, { key: Buffer, versions: Array<{ sequence: number, type: string, value: Buffer | null }> }>} */
    this._versions = new Map();
    /** When backed by a store with getEntry(), store owns MVCC values; _versions tracks only conflict sequences. */
    this._storeBacked = this.store !== null && typeof this.store.getEntry === 'function';
    /** @type {Map<number, Transaction>} */
    this._transactions = new Map();
    this._nextTransactionId = 1;
    this._commitTail = Promise.resolve();
    this._closing = false;
    this._closePromise = null;
    this._metrics = {
      txStarted: 0,
      txCommitted: 0,
      txAborted: 0,
      conflicts: 0,
      deadlocksDetected: 0,
      lockTimeouts: 0,
    };
    this.locks = new LockManager({
      timeout: this.lockTimeout,
      onDeadlock: (id, error) => {
        this._metrics.deadlocksDetected += 1;
        const tx = this._transactions.get(Number(id));
        if (tx !== undefined) {
          this._abortTransaction(tx, error);
        } else {
          this.locks.releaseAll(id, error);
        }
      },
      onTimeout: (id, error) => {
        this._metrics.lockTimeouts += 1;
        const tx = this._transactions.get(Number(id));
        if (tx !== undefined) {
          this._abortTransaction(tx, error);
        } else {
          this.locks.releaseAll(id, error);
        }
      },
    });
  }

  get metrics() {
    return { ...this._metrics, activeTransactions: this._transactions.size };
  }

  getStats() { return this.metrics; }
  stats() { return this.metrics; }
  get activeTransactions() { return this._transactions.size; }

  /** @param {{ isolation?: string, mode?: string, concurrency?: string }} [options] */
  beginTransaction(options = {}) {
    assertOptions(options, 'transaction options');
    if (this._closing) throw new Error('TransactionManager is closed');
    const id = this._nextTransactionId;
    this._nextTransactionId += 1;
    const tx = new Transaction(this, id, options);
    this._transactions.set(id, tx);
    this._metrics.txStarted += 1;
    return tx;
  }

  begin(options) { return this.beginTransaction(options); }

  createSnapshot() { return this.snapshots.createSnapshot(); }

  releaseSnapshot(snapshot) {
    const remaining = this.snapshots.releaseSnapshot(snapshot);
    this._maybePruneStoreVersions();
    return remaining;
  }

  _maybePruneStoreVersions() {
    if (this._storeBacked && this._versions.size > 0
      && this.snapshots.activeSnapshots === 0 && this._transactions.size === 0) {
      this._versions.clear();
    }
  }

  oldestActiveSnapshot() { return this.snapshots.oldestActiveSnapshot(); }

  /** @template T @param {() => Promise<T>} operation @returns {Promise<T>} */
  _enqueue(operation) {
    if (this._closing) throw new Error('TransactionManager is closed');
    const result = this._commitTail.then(operation, operation);
    this._commitTail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** @param {Transaction} tx @param {Error | null} reason */
  _abortTransaction(tx, reason) {
    if (tx.state === 'aborted' || tx.state === 'committed') {
      return;
    }
    tx.state = 'aborted';
    tx._abortError = reason;
    this._transactions.delete(tx.id);
    this._metrics.txAborted += 1;
    this.locks.releaseAll(tx.id, reason ?? new TransactionStateError(tx.id, 'aborted', 'wait for a lock'));
    if (!tx.snapshot.released) {
      this.snapshots.releaseSnapshot(tx.snapshot);
    }
    this._maybePruneStoreVersions();
  }

  /** @param {Transaction} tx */
  _validateTransaction(tx) {
    const operations = tx.writeBatch.finalOperations();
    for (const operation of operations) {
      const latest = this._latestVersion(operation.key);
      const baseline = tx.mode === PESSIMISTIC
        ? tx._lockSequences.get(keyId(operation.key)) ?? tx.snapshotSeq
        : tx.snapshotSeq;
      if (latest !== null && latest.sequence > baseline) {
        this._metrics.conflicts += 1;
        throw new WriteConflictError(tx.id, operation.key, {
          snapshotSeq: tx.snapshotSeq,
          conflictSeq: latest.sequence,
          reason: 'write-write',
        });
      }
    }
    if (tx.isolation !== SERIALIZABLE) {
      return;
    }
    for (const read of tx._readSet.values()) {
      const latest = this._latestVersion(read.key);
      if (latest !== null && latest.sequence > read.sequence) {
        this._metrics.conflicts += 1;
        throw new WriteConflictError(tx.id, read.key, {
          snapshotSeq: tx.snapshotSeq,
          conflictSeq: latest.sequence,
          reason: 'read-write',
        });
      }
    }
    for (const range of tx._rangeReads) {
      for (const { key, versions } of this._versions.values()) {
        const latest = versions[versions.length - 1];
        if (inRange(key, range) && latest.sequence > tx.snapshotSeq) {
          this._metrics.conflicts += 1;
          throw new WriteConflictError(tx.id, key, {
            snapshotSeq: tx.snapshotSeq,
            conflictSeq: latest.sequence,
            reason: 'phantom-read-write',
          });
        }
      }
    }
  }

  /** @param {Transaction} tx */
  _prepareTransaction(tx) {
    return this._enqueue(async () => {
      this._validateTransaction(tx);
      if (this.store !== null && typeof this.store.prepareTransaction === 'function') {
        await this.store.prepareTransaction(tx.id, tx.writeBatch.finalOperations(), {
          snapshotSeq: tx.snapshotSeq,
          isolation: tx.isolation,
        });
      }
      return tx;
    });
  }

  /** @param {Transaction} tx */
  _commitTransaction(tx) {
    return this._enqueue(async () => {
      try {
        this._validateTransaction(tx);
        const operations = tx.writeBatch.finalOperations();
        let sequence = tx.snapshotSeq;
        if (operations.length > 0) {
          sequence = this.snapshots.currentSequence + 1;
          assertSequence(sequence, 'commit sequence');
          await this._writeCommittedBatch(operations, sequence, tx.id);
          this._publish(operations, sequence);
        }
        tx.commitSeq = sequence;
        tx.state = 'committed';
        this._transactions.delete(tx.id);
        this._metrics.txCommitted += 1;
        this.locks.releaseAll(tx.id);
        this.snapshots.releaseSnapshot(tx.snapshot);
        this._maybePruneStoreVersions();
        if (this.store !== null && typeof this.store.commitTransaction === 'function') {
          await this.store.commitTransaction(tx.id, sequence);
        }
        return sequence;
      } catch (error) {
        this._abortTransaction(tx, error);
        throw error;
      }
    });
  }

  /** @param {Array<object>} operations @param {number} sequence @param {number | null} id */
  async _writeCommittedBatch(operations, sequence, id = null) {
    if (this.store !== null) {
      if (typeof this.store.writeBatch !== 'function') {
        throw new TypeError('store must provide writeBatch() for transactions');
      }
      const writeBatch = typeof this.store._writeTransactionBatch === 'function'
        ? this.store._writeTransactionBatch.bind(this.store)
        : this.store.writeBatch.bind(this.store);
      await writeBatch(operations.map((operation) => ({
        type: operation.type,
        key: Buffer.from(operation.key),
        ...(operation.type === 'put' ? { value: Buffer.from(operation.value) } : {}),
        seq: sequence,
      })), { seq: sequence, sequence, transactionId: id });
    }
  }

  /** @param {Array<object>} operations @param {number} sequence */
  _publish(operations, sequence) {
    this.snapshots._advance(sequence);
    if (this._storeBacked) {
      if (this.snapshots.activeSnapshots === 0 && this._transactions.size === 0) {
        if (this._versions.size > 0) this._versions.clear();
        return;
      }
      for (const operation of operations) {
        const id = keyId(operation.key);
        let record = this._versions.get(id);
        if (record === undefined) {
          record = { key: Buffer.from(operation.key), versions: [{ sequence, type: operation.type, value: null }] };
          this._versions.set(id, record);
        } else {
          // Only latest sequence is needed for conflict validation; store holds historical values.
          record.versions[0].sequence = sequence;
          record.versions[0].type = operation.type;
          record.versions.length = 1;
        }
      }
      return;
    }
    for (const operation of operations) {
      const id = keyId(operation.key);
      let record = this._versions.get(id);
      if (record === undefined) {
        record = { key: Buffer.from(operation.key), versions: [] };
        this._versions.set(id, record);
      }
      record.versions.push({
        sequence,
        type: operation.type,
        value: Buffer.from(operation.value ?? Buffer.alloc(0)),
      });
    }
  }

  /** @param {Buffer} key */
  _latestVersion(key) {
    const versions = this._versions.get(keyId(key))?.versions;
    return versions === undefined || versions.length === 0 ? null : versions[versions.length - 1];
  }

  /** @param {Buffer} key @param {number} snapshotSeq */
  async _readCommitted(key, snapshotSeq) {
    if (!this._storeBacked) {
      const record = this._versions.get(keyId(key));
      const version = record === undefined ? undefined : visibleVersion(record, snapshotSeq);
      if (version !== undefined) {
        return {
          sequence: version.sequence,
          value: version.type === 'put' ? Buffer.from(version.value) : null,
        };
      }
    }
    if (this.store !== null) {
      const options = { snapshotSeq, snapshot: snapshotSeq };
      if (typeof this.store.getEntry === 'function') {
        const entry = await this.store.getEntry(key, options);
        if (entry !== null && entry !== undefined) {
          const deleted = entry.type === 'delete' || entry.type === 2;
          return {
            sequence: entry.seq ?? entry.sequence ?? 0,
            value: deleted || entry.value === null ? null : Buffer.from(entry.value),
          };
        }
      } else {
        const value = await this.store.get(key, options);
        if (value !== null && value !== undefined) {
          return { sequence: 0, value: Buffer.from(value) };
        }
      }
    }
    return { sequence: 0, value: null };
  }

  /**
   * @param {Buffer | null} start
   * @param {Buffer | null} end
   * @param {object} [options]
   */
  async _scanCommitted(start, end, options = {}) {
    const snapshotSeq = options.snapshotSeq ?? this.snapshots.currentSequence;
    const predicate = {
      start,
      end,
      inclusiveStart: options.inclusiveStart ?? true,
      inclusiveEnd: options.inclusiveEnd ?? false,
    };
    const merged = new Map();
    if (this.store !== null) {
      const scan = this.store.scan ?? this.store.range;
      if (typeof scan === 'function') {
        const results = await scan.call(this.store, start ?? undefined, end ?? undefined, {
          ...options,
          snapshotSeq,
          snapshot: snapshotSeq,
          limit: undefined,
          reverse: false,
        });
        for await (const entry of results) {
          const key = Array.isArray(entry) ? entry[0] : entry.key;
          const value = Array.isArray(entry) ? entry[1] : entry.value;
          if (value !== null && value !== undefined) {
            const bytes = toBytes(key, 'key');
            merged.set(keyId(bytes), { key: bytes, value: toBytes(value, 'value') });
          }
        }
      }
    }
    if (!this._storeBacked) {
      for (const record of this._versions.values()) {
        if (!inRange(record.key, predicate)) {
          continue;
        }
        const version = visibleVersion(record, snapshotSeq);
        if (version === undefined) {
          continue;
        }
        if (version.type === 'delete') {
          merged.delete(keyId(record.key));
        } else {
          merged.set(keyId(record.key), {
            key: Buffer.from(record.key),
            value: Buffer.from(version.value),
          });
        }
      }
    }
    let entries = [...merged.values()].sort((left, right) => left.key.compare(right.key));
    if (options.reverse === true) {
      entries.reverse();
    }
    if (options.limit !== undefined && options.limit !== null) {
      assertLimit(options.limit);
      entries = entries.slice(0, options.limit);
    }
    return entries.map(({ key, value }) => [Buffer.from(key), Buffer.from(value)]);
  }

  /** @param {Uint8Array | string} key @param {{ snapshotSeq?: number, snapshot?: number } | number} [options] */
  async get(key, options = {}) {
    if (typeof options === 'number') {
      options = { snapshotSeq: options };
    }
    assertOptions(options, 'get options');
    const snapshotSeq = options.snapshotSeq ?? options.snapshot ?? this.snapshots.currentSequence;
    assertSequence(snapshotSeq, 'snapshotSeq');
    return (await this._readCommitted(toBytes(key, 'key'), snapshotSeq)).value;
  }

  /** @param {Uint8Array | string} key @param {object} [options] */
  async has(key, options = {}) { return (await this.get(key, options)) !== null; }

  /** @param {Uint8Array | string} key @param {Uint8Array | string} value */
  put(key, value) { return this.writeBatch([{ type: 'put', key, value }]); }

  /** @param {Uint8Array | string} key */
  delete(key) { return this.writeBatch([{ type: 'delete', key }]); }

  /** @param {WriteBatch | Array<object>} operations @param {object} [options] */
  writeBatch(operations, options = {}) {
    assertOptions(options, 'writeBatch options');
    const batch = operations instanceof WriteBatch ? operations : new WriteBatch(operations);
    return this._enqueue(async () => {
      const final = batch.finalOperations();
      if (final.length === 0) {
        return this.snapshots.currentSequence;
      }
      const sequence = this.snapshots.currentSequence + 1;
      await this._writeCommittedBatch(final, sequence);
      this._publish(final, sequence);
      return sequence;
    });
  }

  scan(startKey, endKey, options = {}) {
    const start = startKey === undefined ? null : toBytes(startKey, 'startKey');
    const end = endKey === undefined ? null : toBytes(endKey, 'endKey');
    return this._scanCommitted(start, end, options);
  }

  range(startKey, endKey, options) { return this.scan(startKey, endKey, options); }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    this._closing = true;
    this._closePromise = (async () => {
      await this._commitTail;
      for (const tx of [...this._transactions.values()]) {
        this._abortTransaction(tx, null);
      }
    })();
    return this._closePromise;
  }
}

export default TransactionManager;
