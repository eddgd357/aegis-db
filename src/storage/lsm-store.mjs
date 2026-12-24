// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { CompactionEngine, MergeIterator } from './compaction.mjs';
import { FlushManager } from './flush.mjs';
import { ManifestLog, VersionEdit } from './manifest.mjs';
import { MemTableManager } from './memtable.mjs';
import {
  Snapshot,
  SnapshotRegistry,
  TransactionManager,
  WriteBatch,
} from './mvcc.mjs';
import {
  DELETE,
  PUT,
  BlockCache,
  compareInternalUserKey,
  compareKeys,
  internalKeyUserKey,
  readInternalKeyTag,
} from './sstable.mjs';
import { VersionSet, sstableFileName } from './versionset.mjs';
import {
  WALReader,
  WALWriter,
  BLOCK_SIZE,
  HEADER_SIZE,
  decodeRecord,
  encodeBatch,
  encodeDelete,
  encodePut,
} from './wal.mjs';
import { assertOptions, syncDirectory, toBytes } from '../common/utils.mjs';

const DEFAULT_WRITE_BUFFER_SIZE = 4 * 1024 * 1024;
const DEFAULT_BLOCK_CACHE_SIZE = 8 * 1024 * 1024;
const DEFAULT_MAX_WAL_SIZE = 64 * 1024 * 1024;
const DEFAULT_MAX_WAL_RECORD_SIZE = 64 * 1024 * 1024;
const WAL_PATTERN = /^(\d+)\.(?:wal|log)$/i;
const TRANSACTION_WRITE = Symbol('transactionWrite');
const CDC_OUTBOX_PREFIX = Buffer.from('\0__aegis_cdc_outbox__:');

/** @param {Buffer} key @returns {boolean} */
function isCDCOutboxKey(key) {
  return key.subarray(0, CDC_OUTBOX_PREFIX.length).equals(CDC_OUTBOX_PREFIX);
}

/** @typedef {string | Uint8Array} UserKey */
/** @typedef {string | Uint8Array} UserValue */
/** @typedef {{ type: 'put', key: UserKey, value: UserValue }
 *   | { type: 'delete', key: UserKey }} StoreOperation */
/** @typedef {[Buffer, Buffer]} StoreEntry */

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertSequence(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** @param {number} number @returns {string} */
export function walFileName(number) {
  assertSequence(number, 'WAL file number');
  return `${String(number).padStart(6, '0')}.wal`;
}

/** @param {string | null} path @returns {number | null} */
function walNumber(path) {
  if (path === null) {
    return null;
  }
  const match = WAL_PATTERN.exec(basename(path));
  if (match === null) {
    return null;
  }
  const number = Number(match[1]);
  return Number.isSafeInteger(number) ? number : null;
}

/** @param {Uint8Array} prefix @returns {Buffer | null} */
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

export class LSMStoreError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class StoreClosedError extends LSMStoreError {
  constructor() {
    super('LSMStore is closed or closing');
  }
}

export class DirectoryLockError extends LSMStoreError {
  /** @param {string} directory @param {number | null} [pid] */
  constructor(directory, pid = null) {
    super(`Directory is locked${pid === null ? '' : ` by process ${pid}`}: ${directory}`);
    this.directory = directory;
    this.pid = pid;
  }
}

export class LSMStore {
  /** @type {Map<string, LSMStore>} */
  static _processLocks = new Map();

  /**
   * @param {string} dir
   * @param {object} [options]
   */
  constructor(dir, options = {}) {
    if (typeof dir !== 'string' || dir.length === 0) {
      throw new TypeError('LSMStore directory must be a non-empty string');
    }
    assertOptions(options, 'LSMStore options');
    this.dir = resolve(dir);
    this.options = { ...options };
    this.syncOnWrite = options.syncOnWrite ?? false;
    if (typeof this.syncOnWrite !== 'boolean') {
      throw new TypeError('syncOnWrite must be a boolean');
    }
    this.groupCommit = options.groupCommit ?? true;
    if (typeof this.groupCommit !== 'boolean') {
      throw new TypeError('groupCommit must be a boolean');
    }
    this.groupCommitMaxBatch = options.groupCommitMaxBatch ?? 256;
    if (!Number.isSafeInteger(this.groupCommitMaxBatch) || this.groupCommitMaxBatch < 1) {
      throw new RangeError('groupCommitMaxBatch must be a positive safe integer');
    }
    this.writeBufferSize = options.writeBufferSize
      ?? options.maxMemTableSize
      ?? DEFAULT_WRITE_BUFFER_SIZE;
    if (!Number.isSafeInteger(this.writeBufferSize) || this.writeBufferSize < 1) {
      throw new RangeError('writeBufferSize must be a positive safe integer');
    }
    this.maxWalSize = options.maxWalSize
      ?? options.maxWalFileSize
      ?? DEFAULT_MAX_WAL_SIZE;
    if (typeof this.maxWalSize !== 'number'
      || (this.maxWalSize !== Number.POSITIVE_INFINITY
        && (!Number.isSafeInteger(this.maxWalSize) || this.maxWalSize < 1))) {
      throw new RangeError('maxWalSize must be a positive safe integer or Infinity');
    }
    this.maxWalRecordSize = options.maxWalRecordSize ?? DEFAULT_MAX_WAL_RECORD_SIZE;
    if (this.maxWalRecordSize !== Number.POSITIVE_INFINITY
      && (!Number.isSafeInteger(this.maxWalRecordSize) || this.maxWalRecordSize < 1)) {
      throw new RangeError('maxWalRecordSize must be a positive safe integer or Infinity');
    }
    const framedRecordSize = this.maxWalRecordSize === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : this.maxWalRecordSize
        + Math.ceil(this.maxWalRecordSize / (BLOCK_SIZE - HEADER_SIZE)) * HEADER_SIZE
        + BLOCK_SIZE;
    const defaultReadLimit = this.maxWalSize === Number.POSITIVE_INFINITY
      || framedRecordSize === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Math.max(256 * 1024 * 1024, Math.min(
        Number.MAX_SAFE_INTEGER,
        this.maxWalSize + framedRecordSize,
      ));
    this.maxWalReadFileSize = options.maxWalReadFileSize ?? defaultReadLimit;
    if (this.maxWalReadFileSize !== Number.POSITIVE_INFINITY
      && (!Number.isSafeInteger(this.maxWalReadFileSize) || this.maxWalReadFileSize < 1)) {
      throw new RangeError('maxWalReadFileSize must be a positive safe integer or Infinity');
    }
    const cacheSize = options.blockCacheSize
      ?? options.cacheSize
      ?? DEFAULT_BLOCK_CACHE_SIZE;
    assertSequence(cacheSize, 'blockCacheSize');
    this.closeFlush = options.closeFlush ?? options.flushOnClose ?? true;
    if (typeof this.closeFlush !== 'boolean') {
      throw new TypeError('closeFlush must be a boolean');
    }
    this.backgroundFlushIntervalMs = options.backgroundFlushIntervalMs
      ?? options.flushIntervalMs
      ?? (options.backgroundFlush === false || options.autoFlush === false ? 0 : 100);
    this.backgroundCompactionIntervalMs = options.backgroundCompactionIntervalMs
      ?? options.compactionIntervalMs
      ?? (options.backgroundCompaction === false || options.autoCompaction === false ? 0 : 200);
    for (const [name, value] of [
      ['backgroundFlushIntervalMs', this.backgroundFlushIntervalMs],
      ['backgroundCompactionIntervalMs', this.backgroundCompactionIntervalMs],
    ]) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`${name} must be a non-negative safe integer`);
      }
    }

    this.blockCache = new BlockCache(cacheSize);
    /** @type {ManifestLog | null} */
    this.manifest = null;
    /** @type {VersionSet | null} */
    this.versions = null;
    /** @type {MemTableManager | null} */
    this.memTables = null;
    /** @type {WALWriter | null} */
    this.wal = null;
    /** @type {FlushManager | null} */
    this.flushManager = null;
    /** @type {CompactionEngine | null} */
    this.compaction = null;
    /** @type {SnapshotRegistry | null} */
    this.snapshots = null;
    /** @type {TransactionManager | null} */
    this.transactions = null;

    this._opened = false;
    this._opening = true;
    this._closing = false;
    this._closed = false;
    this._closePromise = null;
    this._lockHandle = null;
    this._lockToken = randomUUID();
    this._lockReleaseFailed = false;
    this._writeTail = Promise.resolve();
    this._groupCommitQueue = [];
    this._groupCommitScheduled = false;
    this._backgroundFlushTimer = null;
    this._backgroundCompactionTimer = null;
    this._backgroundRunning = false;
    this._backgroundError = null;
    this._lastSequence = 0;
    this._snapshots = new Set();
    this._walDiagnostics = [];
    this._metrics = {
      puts: 0,
      deletes: 0,
      batches: 0,
      operations: 0,
      walBytesWritten: 0,
      walFsyncs: 0,
      groupCommits: 0,
      groupCommitBatchedOps: 0,
      recoveredRecords: 0,
      recoveredWalSegments: 0,
      writeFailures: 0,
    };
  }

  get closed() { return this._closed; }
  get lastSequence() { return this._lastSequence; }
  get currentSequence() { return this._lastSequence; }

  /** @param {string} dir @param {object} [options] @returns {Promise<LSMStore>} */
  static async open(dir, options = {}) {
    const store = new LSMStore(dir, options);
    if (!LSMStore._processLocks.has(store.dir)) {
      LSMStore._processLocks.set(store.dir, store);
    }
    try {
      await store._acquireDirectoryLock();
      await store._open();
      store._opened = true;
      store._opening = false;
      LSMStore._processLocks.set(store.dir, store);
      store._startBackgroundSchedulers();
      return store;
    } catch (error) {
      await store._releaseResources().catch(() => undefined);
      await store._releaseDirectoryLock().catch(() => undefined);
      if (LSMStore._processLocks.get(store.dir) === store) {
        LSMStore._processLocks.delete(store.dir);
      }
      throw error;
    }
  }

  async _acquireDirectoryLock() {
    await fs.mkdir(this.dir, { recursive: true });
    const lockPath = join(this.dir, 'LOCK');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await fs.open(lockPath, 'wx');
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, token: this._lockToken }));
          await handle.sync();
          this._lockHandle = handle;
          return;
        } catch (error) {
          await handle.close().catch(() => undefined);
          await fs.rm(lockPath, { force: true }).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        if (error.code !== 'EEXIST' || attempt > 0) {
          if (error.code === 'EEXIST') {
            throw new DirectoryLockError(this.dir);
          }
          throw error;
        }
      }

      let owner = null;
      try {
        owner = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      } catch {
        owner = null;
      }
      let reclaim = false;
      if (owner?.pid === process.pid) {
        const existing = LSMStore._processLocks.get(this.dir);
        if (existing === undefined || (existing._closed && !existing._lockReleaseFailed)) {
          reclaim = true;
        } else if (existing !== this && await existing._canRecoverAfterCrash()) {
          await existing._abortForRecovery();
          reclaim = true;
        }
      } else if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
        try {
          process.kill(owner.pid, 0);
        } catch (error) {
          reclaim = error.code === 'ESRCH';
        }
      }
      if (!reclaim) {
        throw new DirectoryLockError(this.dir, Number.isSafeInteger(owner?.pid) ? owner.pid : null);
      }
      await fs.rm(lockPath, { force: true });
    }
    throw new DirectoryLockError(this.dir);
  }

  async _releaseDirectoryLock() {
    const handle = this._lockHandle;
    if (handle !== null) {
      try {
        await handle.close();
      } catch (error) {
        this._lockReleaseFailed = true;
        throw error;
      }
      this._lockHandle = null;
    }
    this._lockReleaseFailed = false;
    const lockPath = join(this.dir, 'LOCK');
    try {
      const owner = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      if (owner.token === this._lockToken) {
        await fs.rm(lockPath, { force: true });
        await syncDirectory(this.dir);
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && error instanceof SyntaxError) {
        await fs.rm(lockPath, { force: true }).catch(() => undefined);
      } else if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
        throw error;
      }
    }
  }

  _walReader(path) {
    return new WALReader(path, {
      maxFileSize: this.maxWalReadFileSize,
      maxRecordSize: this.maxWalRecordSize,
    });
  }

  async _canRecoverAfterCrash() {
    if (this._lockReleaseFailed) return false;
    if (this._closed || this._closing || this.wal?.closed) {
      return true;
    }
    if (this.wal !== null) {
      try {
        const stat = await fs.stat(this.wal.path);
        if (stat.size !== this.wal.size) {
          return true;
        }
      } catch (error) {
        if (error.code === 'ENOENT') {
          return true;
        }
        throw error;
      }
      const result = await this._walReader(this.wal.path).readAll();
      if (result.diagnostics.reason !== null) {
        return true;
      }
    }
    return false;
  }

  async _abortForRecovery() {
    this._closing = true;
    this._stopBackgroundSchedulers();
    await this._releaseResources().catch(() => undefined);
    this._closed = true;
    await this._releaseDirectoryLock().catch(() => undefined);
    if (LSMStore._processLocks.get(this.dir) === this) {
      LSMStore._processLocks.delete(this.dir);
    }
  }

  async _open() {
    this.versions = await VersionSet.open(this.dir, { syncOnWrite: this.syncOnWrite });
    this.manifest = this.versions.manifest;
    const names = await fs.readdir(this.dir);
    const segments = names.map((name) => ({ name, number: walNumber(name) }))
      .filter((segment) => segment.number !== null)
      .sort((left, right) => left.number - right.number);
    const recoverable = segments;
    let persistedSequence = 0;
    for (const files of this.versions.current.levels) {
      for (const file of files) {
        persistedSequence = Math.max(persistedSequence, file.maxSeq);
      }
    }
    const highestObserved = segments.at(-1)?.number ?? 0;
    const activeNumber = recoverable.at(-1)?.number ?? Math.max(
      1,
      this.versions.nextFileNumber,
      this.versions.logNumber,
      highestObserved + 1,
    );
    const firstNumber = recoverable[0]?.number ?? activeNumber;
    this.memTables = new MemTableManager({
      id: firstNumber,
      walPath: join(this.dir, recoverable[0]?.name ?? walFileName(activeNumber)),
      writeBufferSize: this.writeBufferSize,
      random: this.options.random,
    });

    let maximumSequence = this.versions.lastSequence;
    for (let index = 0; index < recoverable.length; index += 1) {
      const segment = recoverable[index];
      if (index > 0) {
        this.memTables.makeImmutable({
          id: segment.number,
          walPath: join(this.dir, segment.name),
        });
      }
      const path = join(this.dir, segment.name);
      const reader = this._walReader(path);
      const records = await reader.readAll();
      this._walDiagnostics.push({ path, ...records.diagnostics });
      if (records.diagnostics.reason !== null) {
        await reader.truncateToValid();
      }
      for (const payload of records) {
        const record = decodeRecord(payload);
        const operations = record.type === 'batch' ? record.ops : [record];
        for (const operation of operations) {
          if (record.seq <= persistedSequence) continue;
          if (operation.type === 'put') {
            this.memTables.put(record.seq, operation.key, operation.value);
          } else {
            this.memTables.delete(record.seq, operation.key);
          }
          maximumSequence = Math.max(maximumSequence, record.seq);
        }
        this._metrics.recoveredRecords += 1;
      }
      this._metrics.recoveredWalSegments += 1;
    }
    this._lastSequence = maximumSequence;
    this.snapshots = new SnapshotRegistry({ initialSequence: maximumSequence });
    this.transactions = new TransactionManager(this, {
      snapshots: this.snapshots,
      isolation: this.options.isolation,
      mode: this.options.mode ?? this.options.concurrency,
      lockTimeout: this.options.lockTimeout,
    });

    const activePath = join(this.dir, recoverable.at(-1)?.name ?? walFileName(activeNumber));
    await this.versions.logAndApply(new VersionEdit({
      lastSequence: maximumSequence,
      nextFileNumber: Math.max(this.versions.nextFileNumber, activeNumber + 1),
      logNumber: activeNumber,
      prevLogNumber: this.versions.prevLogNumber,
    }));
    this.wal = new WALWriter(activePath, {
      syncOnWrite: this.syncOnWrite,
      maxFileSize: this.maxWalSize,
      maxRecordSize: this.maxWalRecordSize,
    });
    await this.wal.open();

    const tableOptions = {
      blockSize: this.options.blockSize,
      restartInterval: this.options.restartInterval,
      compression: this.options.compression,
      bloomFalsePositiveRate: this.options.bloomFalsePositiveRate,
    };
    for (const key of Object.keys(tableOptions)) {
      if (tableOptions[key] === undefined) {
        delete tableOptions[key];
      }
    }
    this.flushManager = new FlushManager({
      memTableManager: this.memTables,
      versionSet: this.versions,
      directory: this.dir,
      walDirectory: this.dir,
      cleanupWal: true,
      maxRetries: this.options.flushRetries,
      retryDelayMs: this.options.flushRetryDelayMs,
      ...tableOptions,
    });
    this.compaction = new CompactionEngine({
      versionSet: this.versions,
      flushManager: this.flushManager,
      snapshotRegistry: this.snapshots,
      blockCache: this.blockCache,
      numLevels: this.options.numLevels,
      l0FileTrigger: this.options.l0FileTrigger,
      l1MaxBytes: this.options.l1MaxBytes,
      levelMultiplier: this.options.levelMultiplier,
      targetFileSizeBase: this.options.targetFileSizeBase,
      maxCompactionBytes: this.options.maxCompactionBytes,
      maxGrandparentOverlapBytes: this.options.maxGrandparentOverlapBytes,
      verifyChecksums: this.options.verifyChecksums,
      ...tableOptions,
    });
    await this.flushManager.cleanupObsoleteWALs();
    await this.versions.deleteObsoleteFiles();
  }

  _startBackgroundSchedulers() {
    if (this.backgroundFlushIntervalMs > 0) {
      this._backgroundFlushTimer = setInterval(() => {
        this._runBackgroundFlush();
      }, this.backgroundFlushIntervalMs);
      this._backgroundFlushTimer.unref();
    }
    if (this.backgroundCompactionIntervalMs > 0) {
      this._backgroundCompactionTimer = setInterval(() => {
        this._runBackgroundCompaction();
      }, this.backgroundCompactionIntervalMs);
      this._backgroundCompactionTimer.unref();
    }
  }

  _stopBackgroundSchedulers() {
    clearInterval(this._backgroundFlushTimer);
    clearInterval(this._backgroundCompactionTimer);
    this._backgroundFlushTimer = null;
    this._backgroundCompactionTimer = null;
  }

  async _runBackgroundFlush() {
    if (this._backgroundRunning || this._closing || this._closed) {
      return;
    }
    this._backgroundRunning = true;
    try {
      if (this.memTables.nextImmutable() !== null || this.memTables.shouldFlush()) {
        await this.flush();
      }
    } catch (error) {
      this._backgroundError = error;
    } finally {
      this._backgroundRunning = false;
    }
  }

  async _runBackgroundCompaction() {
    if (this._backgroundRunning || this._closing || this._closed) {
      return;
    }
    this._backgroundRunning = true;
    try {
      if (this.compaction.pickCompaction() !== null) {
        await this.compact();
      }
    } catch (error) {
      this._backgroundError = error;
    } finally {
      this._backgroundRunning = false;
    }
  }

  _requireOpen() {
    if (!this._opened || this._closing || this._closed) {
      throw new StoreClosedError();
    }
  }

  /** @template T @param {() => Promise<T>} operation @param {boolean} [allowClosing] */
  _enqueueWrite(operation, allowClosing = false) {
    if (!allowClosing) {
      this._requireOpen();
    }
    const result = this._writeTail.then(operation, operation);
    this._writeTail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** @param {object | number} options @returns {number} */
  _snapshotSequence(options) {
    if (typeof options === 'number') {
      assertSequence(options, 'snapshotSeq');
      return options;
    }
    assertOptions(options, 'read options');
    let sequence = options.snapshotSeq;
    if (sequence === undefined && typeof options.snapshot === 'number') {
      sequence = options.snapshot;
    } else if (sequence === undefined && options.snapshot instanceof Snapshot) {
      if (options.snapshot.released) {
        throw new Error('Cannot read using a released snapshot');
      }
      sequence = options.snapshot.sequence;
    }
    sequence ??= this._lastSequence;
    assertSequence(sequence, 'snapshotSeq');
    return sequence;
  }

  /** @param {UserKey} key @param {object | number} [options] @param {boolean} [allowInternal] */
  async _getEntry(key, options = {}, allowInternal = false) {
    this._requireOpen();
    const userKey = toBytes(key, 'key');
    if (!allowInternal && isCDCOutboxKey(userKey)) return null;
    const snapshotSeq = this._snapshotSequence(options);
    const memory = this.memTables.get(userKey, snapshotSeq);
    if (memory.found) {
      return {
        key: userKey,
        value: memory.value,
        seq: memory.seq,
        type: memory.type,
      };
    }
    const version = this.versions.acquire();
    try {
      for (let level = 0; level < version.levels.length; level += 1) {
        const candidates = version.getOverlappingFiles(level, userKey, userKey);
        for (const file of candidates) {
          const reader = await version.reader(file, this.blockCache);
          const entry = await reader.getEntry(userKey, { snapshotSeq });
          if (entry !== null) {
            return {
              key: userKey,
              value: entry.value,
              seq: entry.seq,
              type: entry.type === DELETE ? 'delete' : 'put',
            };
          }
        }
      }
      return null;
    } finally {
      version.unref();
    }
  }

  /** @param {UserKey} key @param {object | number} [options] */
  _getEntryInternal(key, options = {}) {
    return this._getEntry(key, options, true);
  }

  /** @param {UserKey} key @param {object | number} [options] */
  getEntry(key, options = {}) {
    return this._getEntry(key, options, false);
  }

  /** @param {UserKey} key @param {object | number} [options] @returns {Promise<Buffer | null>} */
  async get(key, options = {}) {
    const entry = await this.getEntry(key, options);
    if (entry === null || entry.type === 'delete') {
      return null;
    }
    return entry.value;
  }

  /** @param {UserKey} key @param {object | number} [options] */
  async has(key, options = {}) {
    return (await this.get(key, options)) !== null;
  }

  /** @param {UserKey} key @param {UserValue} value @param {object} [options] */
  put(key, value, options = {}) {
    return this.writeBatch([{ type: 'put', key, value }], options);
  }

  /** @param {UserKey} key @param {object} [options] */
  delete(key, options = {}) {
    return this.writeBatch([{ type: 'delete', key }], options);
  }

  /**
   * Atomically persists and publishes one batch at a single MVCC sequence.
   * @param {WriteBatch | StoreOperation[]} operations
   * @param {object} [options]
   * @returns {Promise<number>} Commit sequence.
   */
  writeBatch(operations, options = {}) {
    return this._writeBatch(operations, options, options?.[TRANSACTION_WRITE] === true);
  }

  /** @param {WriteBatch | StoreOperation[]} operations @param {object} [options] */
  _writeTransactionBatch(operations, options = {}) {
    return this.writeBatch(operations, { ...options, [TRANSACTION_WRITE]: true });
  }

  /** @param {WriteBatch | StoreOperation[]} operations @param {object} options @param {boolean} allowClosing */
  _writeBatch(operations, options, allowClosing) {
    assertOptions(options, 'writeBatch options');
    const batch = operations instanceof WriteBatch ? operations : new WriteBatch(operations);
    const final = batch.finalOperations();
    const requestedSequence = options.seq ?? options.sequence;
    if (requestedSequence !== undefined) {
      assertSequence(requestedSequence, 'seq');
    }
    if (this.groupCommit && this.syncOnWrite && !allowClosing && requestedSequence === undefined && final.length > 0) {
      this._requireOpen();
      return new Promise((resolve, reject) => {
        this._groupCommitQueue.push({ final, options, resolve, reject });
        if (!this._groupCommitScheduled) {
          this._groupCommitScheduled = true;
          this._enqueueWrite(() => this._flushGroupCommit(), true).catch(() => undefined);
        }
      });
    }
    return this._enqueueWrite(async () => {
      if (final.length === 0) {
        return this._lastSequence;
      }
      if (requestedSequence !== undefined && requestedSequence <= this._lastSequence) {
        throw new RangeError('Batch sequence must be greater than the current sequence');
      }
      const sequence = requestedSequence ?? this._lastSequence + 1;
      assertSequence(sequence, 'commit sequence');
      const payload = final.length === 1
        ? final[0].type === 'put'
          ? encodePut(sequence, final[0].key, final[0].value)
          : encodeDelete(sequence, final[0].key)
        : encodeBatch(sequence, final);
      try {
        const result = await this.wal.append(payload);
        for (const operation of final) {
          if (operation.type === 'put') {
            this.memTables.put(sequence, operation.key, operation.value);
            this._metrics.puts += 1;
          } else {
            this.memTables.delete(sequence, operation.key);
            this._metrics.deletes += 1;
          }
        }
        this._lastSequence = sequence;
        this._metrics.batches += 1;
        this._metrics.operations += final.length;
        this._metrics.walBytesWritten += result.bytesWritten;
        if (this.syncOnWrite) this._metrics.walFsyncs += 1;
        if (options.transactionId === undefined || options.transactionId === null) {
          this.transactions._publish(final.filter((operation) => !isCDCOutboxKey(operation.key)), sequence);
        }
        if (this.memTables.shouldFlush() || this.wal.shouldRotate) {
          try {
            await this._rotateActive();
          } catch (error) {
            this._backgroundError = error;
          }
        }
        return sequence;
      } catch (error) {
        this._metrics.writeFailures += 1;
        throw error;
      }
    }, allowClosing);
  }

  async _flushGroupCommit() {
    this._groupCommitScheduled = false;
    const group = this._groupCommitQueue.splice(0, this.groupCommitMaxBatch);
    if (this._groupCommitQueue.length > 0 && !this._groupCommitScheduled) {
      this._groupCommitScheduled = true;
      this._enqueueWrite(() => this._flushGroupCommit(), true).catch(() => undefined);
    }
    if (group.length === 0) return;

    const baseSequence = this._lastSequence;
    const payloads = [];
    const sequences = [];
    try {
      for (let index = 0; index < group.length; index += 1) {
        const sequence = baseSequence + index + 1;
        assertSequence(sequence, 'commit sequence');
        sequences.push(sequence);
        const final = group[index].final;
        payloads.push(final.length === 1
          ? final[0].type === 'put'
            ? encodePut(sequence, final[0].key, final[0].value)
            : encodeDelete(sequence, final[0].key)
          : encodeBatch(sequence, final));
      }
      const results = group.length === 1
        ? [await this.wal.append(payloads[0])]
        : await this.wal.appendBatch(payloads);

      let totalBytes = 0;
      for (let index = 0; index < group.length; index += 1) {
        const item = group[index];
        const sequence = sequences[index];
        for (const operation of item.final) {
          if (operation.type === 'put') {
            this.memTables.put(sequence, operation.key, operation.value);
            this._metrics.puts += 1;
          } else {
            this.memTables.delete(sequence, operation.key);
            this._metrics.deletes += 1;
          }
        }
        this._lastSequence = sequence;
        this._metrics.batches += 1;
        this._metrics.operations += item.final.length;
        totalBytes += results[index].bytesWritten;
        if (item.options.transactionId === undefined || item.options.transactionId === null) {
          this.transactions._publish(item.final.filter((operation) => !isCDCOutboxKey(operation.key)), sequence);
        }
      }
      this._metrics.walBytesWritten += totalBytes;
      this._metrics.walFsyncs += 1;
      if (group.length >= 2) {
        this._metrics.groupCommits += 1;
        this._metrics.groupCommitBatchedOps += group.length;
      }
      if (this.memTables.shouldFlush() || this.wal.shouldRotate) {
        try {
          await this._rotateActive();
        } catch (error) {
          this._backgroundError = error;
        }
      }
      for (let index = 0; index < group.length; index += 1) {
        group[index].resolve(sequences[index]);
      }
    } catch (error) {
      this._metrics.writeFailures += group.length;
      for (const item of group) {
        item.reject(error);
      }
    }
  }

  async _rotateActive() {
    if (this.memTables.active.size === 0 && !this.wal.shouldRotate) {
      return null;
    }
    const previousNumber = walNumber(this.wal.path) ?? this.memTables.active.id;
    const nextNumber = this.versions.nextFileNumber;
    const nextPath = join(this.dir, walFileName(nextNumber));
    await this.versions.logAndApply(new VersionEdit({
      lastSequence: this._lastSequence,
      nextFileNumber: nextNumber + 1,
    }));
    await this.wal.rotate(nextPath);
    const immutable = this.memTables.makeImmutable({ id: nextNumber, walPath: nextPath });
    await this.versions.logAndApply(new VersionEdit({
      lastSequence: this._lastSequence,
      nextFileNumber: nextNumber + 1,
      logNumber: nextNumber,
      prevLogNumber: previousNumber,
    }));
    return immutable;
  }

  async _flushUnlocked() {
    if (this.memTables.active.size > 0) {
      await this._rotateActive();
    }
    return this.flushManager.flushAll();
  }

  /** Flushes the active table and every queued immutable table to L0. */
  flush() {
    return this._enqueueWrite(() => this._flushUnlocked());
  }

  /** @param {{ full?: boolean, oldestSnapshotSeq?: number, maxCompactions?: number }} [options] */
  compact(options = {}) {
    assertOptions(options, 'compact options');
    return this._enqueueWrite(async () => {
      await this._flushUnlocked();
      return this.compaction.compact(options);
    });
  }

  /**
   * Merges memory and every SSTable level at a stable sequence and Version.
   * @param {UserKey} [startKey]
   * @param {UserKey} [endKey]
   * @param {{ snapshotSeq?: number, snapshot?: number | Snapshot,
   *   inclusiveStart?: boolean, inclusiveEnd?: boolean, limit?: number,
   *   reverse?: boolean, prefix?: UserKey }} [options]
   * @returns {AsyncGenerator<StoreEntry, void, undefined>}
   */
  scan(startKey, endKey, options = {}) {
    return this._scan(startKey, endKey, options, false);
  }

  _scanInternal(startKey, endKey, options = {}) {
    return this._scan(startKey, endKey, options, true);
  }

  async *_scan(startKey, endKey, options = {}, includeInternal = false) {
    this._requireOpen();
    if (typeof options === 'number') {
      options = { snapshotSeq: options };
    }
    assertOptions(options, 'scan options');
    const snapshotSeq = this._snapshotSequence(options);
    const inclusiveStart = options.inclusiveStart ?? true;
    const inclusiveEnd = options.inclusiveEnd ?? false;
    const reverse = options.reverse ?? false;
    if (typeof inclusiveStart !== 'boolean' || typeof inclusiveEnd !== 'boolean'
      || typeof reverse !== 'boolean') {
      throw new TypeError('Scan inclusivity and reverse options must be booleans');
    }
    const limit = options.limit;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new RangeError('Scan limit must be a non-negative safe integer');
    }
    if (limit === 0) {
      return;
    }
    let prefix = null;
    if (options.prefix !== undefined) {
      if (startKey !== undefined || endKey !== undefined) {
        throw new TypeError('prefix cannot be combined with explicit scan boundaries');
      }
      prefix = toBytes(options.prefix, 'prefix');
      startKey = prefix;
      endKey = prefixSuccessor(prefix) ?? undefined;
    }
    const start = startKey === undefined ? null : toBytes(startKey, 'startKey');
    const end = endKey === undefined ? null : toBytes(endKey, 'endKey');
    if (start !== null && end !== null && compareKeys(start, end) > 0) {
      return;
    }

    const version = this.versions.acquire();
    const tables = [
      this.memTables.active,
      ...this.memTables.immutables.reverse(),
    ];
    for (const table of tables) {
      table.ref();
    }
    let merge = null;
    try {
      const iterators = tables.map((table) => table._internalEntries(start ?? undefined, end ?? undefined, {
        inclusiveStart: true,
        inclusiveEnd: true,
      }));
      for (let level = 0; level < version.levels.length; level += 1) {
        const candidates = version.getFiles(level).filter((file) => (
          (start === null || compareKeys(file.maxKey, start) >= 0)
          && (end === null || compareKeys(file.minKey, end) <= 0)
        ));
        for (const file of candidates) {
          const reader = await version.reader(file, this.blockCache);
          iterators.push(reader.newIterator());
        }
      }
      merge = new MergeIterator(iterators);
      const entries = [];
      let emitted = 0;
      let currentKey = null;
      let visibleFound = false;
      for await (const [internalKey, value] of merge) {
        const decoded = readInternalKeyTag(internalKey);
        if (currentKey === null || compareInternalUserKey(internalKey, currentKey) !== 0) {
          currentKey = internalKeyUserKey(internalKey);
          visibleFound = false;
          if (end !== null) {
            const endOrder = compareKeys(currentKey, end);
            if (endOrder > 0 || (endOrder === 0 && !inclusiveEnd)) {
              break;
            }
          }
        }
        if (visibleFound || decoded.seq > snapshotSeq) {
          continue;
        }
        visibleFound = true;
        if (!includeInternal && isCDCOutboxKey(currentKey)) continue;
        const startOrder = start === null ? null : compareKeys(currentKey, start);
        const endOrder = end === null ? null : compareKeys(currentKey, end);
        const afterStart = startOrder === null || startOrder > 0 || (inclusiveStart && startOrder === 0);
        const beforeEnd = endOrder === null || endOrder < 0 || (inclusiveEnd && endOrder === 0);
        const matchesPrefix = prefix === null || currentKey.subarray(0, prefix.length).equals(prefix);
        if (afterStart && beforeEnd && matchesPrefix && decoded.type === PUT) {
          const entry = [Buffer.from(currentKey), Buffer.from(value)];
          if (reverse) {
            entries.push(entry);
          } else {
            yield entry;
            emitted += 1;
            if (emitted === limit) {
              break;
            }
          }
        }
      }
      if (reverse) {
        entries.reverse();
        const selected = limit === undefined ? entries : entries.slice(0, limit);
        for (const entry of selected) {
          yield entry;
        }
      }
    } finally {
      if (merge !== null) {
        await merge.return().catch(() => undefined);
      }
      for (const table of tables) {
        if (table.refCount > 0) {
          table.unref();
        }
      }
      version.unref();
    }
  }

  range(startKey, endKey, options) {
    return this.scan(startKey, endKey, options);
  }

  /** @param {object} [options] */
  beginTransaction(options = {}) {
    this._requireOpen();
    return this.transactions.beginTransaction(options);
  }

  begin(options = {}) {
    return this.beginTransaction(options);
  }

  createSnapshot() {
    this._requireOpen();
    const snapshot = this.transactions.createSnapshot();
    this._snapshots.add(snapshot);
    return snapshot;
  }

  /** @param {Snapshot} snapshot */
  releaseSnapshot(snapshot) {
    this._requireOpen();
    const remaining = this.transactions.releaseSnapshot(snapshot);
    if (remaining === 0) {
      this._snapshots.delete(snapshot);
    }
    return remaining;
  }

  /**
   * Creates a self-contained backup with immutable SSTables and a manifest snapshot.
   * @param {string} destDir
   */
  checkpoint(destDir) {
    if (typeof destDir !== 'string' || destDir.length === 0) {
      throw new TypeError('Checkpoint destination must be a non-empty string');
    }
    const destination = resolve(destDir);
    if (destination === this.dir) {
      throw new TypeError('Checkpoint destination must differ from the store directory');
    }
    return this._enqueueWrite(async () => {
      await this._flushUnlocked();
      await this.wal.sync();
      await this.versions.compactManifest();
      await fs.mkdir(destination, { recursive: true });
      const existing = await fs.readdir(destination);
      if (existing.length > 0) {
        throw new DirectoryLockError(`Checkpoint destination is not empty: ${destination}`);
      }
      const temporaryPaths = [];
      const copy = async (source, target, link) => {
        const temporary = join(destination, `.${basename(target)}.${randomUUID()}.tmp`);
        temporaryPaths.push(temporary);
        if (link) {
          try {
            await fs.link(source, temporary);
          } catch (error) {
            if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) {
              throw error;
            }
            await fs.copyFile(source, temporary);
          }
        } else {
          await fs.copyFile(source, temporary);
        }
        await fs.rename(temporary, target);
        temporaryPaths.pop();
      };
      const copiedFiles = [];
      try {
        for (const files of this.versions.current.levels) {
          for (const file of files) {
            const name = sstableFileName(file.fileNumber);
            await copy(join(this.dir, name), join(destination, name), true);
            copiedFiles.push(name);
          }
        }
        const manifestName = basename(this.manifest.path);
        await copy(this.manifest.path, join(destination, manifestName), false);
        copiedFiles.push(manifestName);
        await copy(join(this.dir, 'CURRENT'), join(destination, 'CURRENT'), false);
        copiedFiles.push('CURRENT');
        const checkpoint = {
          sequence: this._lastSequence,
          logNumber: this.versions.logNumber,
          nextFileNumber: this.versions.nextFileNumber,
          files: [...copiedFiles],
        };
        const checkpointPath = join(destination, 'CHECKPOINT');
        const checkpointTemporary = join(destination, `.CHECKPOINT.${randomUUID()}.tmp`);
        temporaryPaths.push(checkpointTemporary);
        const checkpointHandle = await fs.open(checkpointTemporary, 'wx');
        try {
          await checkpointHandle.writeFile(`${JSON.stringify(checkpoint, null, 2)}\n`, 'utf8');
          await checkpointHandle.sync();
        } finally {
          await checkpointHandle.close();
        }
        await fs.rename(checkpointTemporary, checkpointPath);
        temporaryPaths.pop();
        copiedFiles.push('CHECKPOINT');
        await syncDirectory(destination);
        return { directory: destination, ...checkpoint };
      } catch (error) {
        const cleanup = [
          ...temporaryPaths,
          ...copiedFiles.map((name) => join(destination, name)),
        ];
        await Promise.all(cleanup.map((path) => fs.rm(path, { force: true }).catch(() => undefined)));
        throw error;
      }
    });
  }

  /** Returns a JSON-serializable point-in-time metrics snapshot. */
  stats() {
    const memoryTables = this.memTables === null ? [] : [this.memTables.active, ...this.memTables.immutables];
    const activeBytes = this.memTables?.active.approximateMemoryUsage() ?? 0;
    const immutableBytes = this.memTables?.immutables.reduce(
      (total, table) => total + table.approximateMemoryUsage(), 0,
    ) ?? 0;
    const compactionScores = this.versions === null || !this.compaction
      ? [] : this.compaction.compactionScores(this.versions.current);
    const levels = this.versions === null ? [] : this.versions.current.levels.map((files, level) => ({
      level,
      fileCount: files.length,
      bytes: files.reduce((total, file) => total + file.fileSize, 0),
      compactionScore: compactionScores[level] ?? 0,
      files: files.map((file) => ({
        ...file,
        minKey: file.minKey.toString('base64'),
        maxKey: file.maxKey.toString('base64'),
      })),
    }));
    const flush = this.flushManager?.metrics ?? {};
    const compaction = this.compaction?.metrics ?? {};
    const mvcc = this.transactions?.metrics ?? {};
    return {
      directory: this.dir,
      closed: this._closed,
      closing: this._closing,
      lastSequence: this._lastSequence,
      nextFileNumber: this.versions?.nextFileNumber ?? 0,
      logNumber: this.versions?.logNumber ?? 0,
      memory: {
        activeBytes,
        immutableBytes,
        totalBytes: activeBytes + immutableBytes,
        activeEntries: this.memTables?.active.size ?? 0,
        immutableEntries: this.memTables?.immutables.reduce((total, table) => total + table.size, 0) ?? 0,
        immutableTables: this.memTables?.immutables.length ?? 0,
        tables: memoryTables.map((table) => ({
          id: table.id,
          entries: table.size,
          bytes: table.approximateMemoryUsage(),
          immutable: table.immutable,
          walPath: table.walPath,
        })),
      },
      wal: {
        path: this.wal?.path ?? null,
        fileNumber: walNumber(this.wal?.path ?? null),
        bytes: this.wal?.size ?? 0,
        maxFileSize: this.maxWalSize === Number.POSITIVE_INFINITY ? null : this.maxWalSize,
        syncOnWrite: this.syncOnWrite,
        recoveredSegments: this._metrics.recoveredWalSegments,
        recoveredRecords: this._metrics.recoveredRecords,
        recovery: this._walDiagnostics.map((diagnostic) => ({ ...diagnostic })),
      },
      levels,
      sstables: {
        fileCount: levels.reduce((total, level) => total + level.fileCount, 0),
        bytes: levels.reduce((total, level) => total + level.bytes, 0),
        levels,
      },
      blockCache: this.blockCache.stats,
      flush,
      compaction,
      writeAmplification: compaction.writeAmplification ?? 0,
      writes: { ...this._metrics },
      mvcc: {
        ...mvcc,
        currentSequence: this.snapshots?.currentSequence ?? this._lastSequence,
        activeSnapshots: this.snapshots?.activeSnapshots ?? 0,
        oldestActiveSnapshot: this.snapshots?.oldestActiveSnapshot() ?? this._lastSequence,
      },
      backgroundError: this._backgroundError === null ? null : String(this._backgroundError),
    };
  }

  async _releaseResources() {
    this._stopBackgroundSchedulers();
    const errors = [];
    const capture = async (operation) => {
      try {
        await operation();
      } catch (error) {
        errors.push(error);
      }
    };
    await capture(async () => this.transactions?.close());
    await capture(async () => this.wal?.close());
    await capture(async () => this.versions?.close());
    this.blockCache.clear();
    if (errors.length > 0) {
      throw errors[0];
    }
  }

  async _drainWrites() {
    const transactionsClosing = this.transactions?.close();
    await transactionsClosing;
    await this._writeTail;
  }

  async close() {
    if (this._closePromise !== null) {
      return this._closePromise;
    }
    this._closing = true;
    this._stopBackgroundSchedulers();
    const draining = this._drainWrites();
    const closing = (async () => {
      let firstError = null;
      try {
        await draining;
        if (this._opened && this.wal !== null && !this.wal.closed) {
          if (this.closeFlush) {
            await this._enqueueWrite(() => this._flushUnlocked(), true);
          } else {
            await this.wal.sync();
          }
        }
      } catch (error) {
        firstError = error;
      }
      try {
        await this._releaseResources();
      } catch (error) {
        firstError ??= error;
      }
      for (const snapshot of [...this._snapshots]) {
        try {
          if (!snapshot.released) {
            snapshot.release();
          }
        } catch (error) {
          firstError ??= error;
        }
      }
      this._snapshots.clear();
      this._closed = true;
      this._opened = false;
      try {
        await this._releaseDirectoryLock();
      } catch (error) {
        firstError ??= error;
      }
      if (this._lockHandle === null && LSMStore._processLocks.get(this.dir) === this) {
        LSMStore._processLocks.delete(this.dir);
      }
      if (firstError !== null) {
        throw firstError;
      }
    })();
    this._closePromise = closing;
    try {
      return await closing;
    } catch (error) {
      if (this._closePromise === closing) this._closePromise = null;
      throw error;
    }
  }
}

export default LSMStore;
