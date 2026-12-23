import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { MemTable, MemTableManager } from './memtable.mjs';
import { VersionEdit } from './manifest.mjs';
import { VersionSet, sstableFileName } from './versionset.mjs';
import {
  SSTableBuilder,
  internalKeyUserKey,
} from './sstable.mjs';

/** @param {unknown} value @param {string} name */
function assertOptions(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {string | null} path @returns {number | null} */
function walFileNumber(path) {
  if (path === null) {
    return null;
  }
  const match = /^(\d+)\.(?:wal|log)$/i.exec(basename(path));
  if (match === null) {
    return null;
  }
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

export class FlushManager {
  /**
   * Supports either an options object or
   * new FlushManager(memTableManager, versionSet, options).
   *
   * @param {{ memTableManager?: MemTableManager, memTables?: MemTableManager,
   *   versionSet: VersionSet, directory?: string, walDirectory?: string,
   *   blockSize?: number, restartInterval?: number,
   *   compression?: boolean | 'none' | 'deflate' | 0 | 1,
   *   bloomFalsePositiveRate?: number, maxRetries?: number,
   *   retryDelayMs?: number, cleanupWal?: boolean } | MemTableManager} options
   * @param {VersionSet} [versionSet]
   * @param {object} [additionalOptions]
   */
  constructor(options, versionSet, additionalOptions = {}) {
    if (options instanceof MemTableManager) {
      options = { ...additionalOptions, memTableManager: options, versionSet };
    }
    assertOptions(options, 'FlushManager options');
    const {
      memTableManager = options.memTables ?? null,
      directory = options.versionSet?.directory,
      walDirectory = directory,
      blockSize = 4096,
      restartInterval = 16,
      compression = 'deflate',
      bloomFalsePositiveRate = 0.01,
      maxRetries = 2,
      retryDelayMs = 0,
      cleanupWal = true,
    } = options;
    if (memTableManager !== null && !(memTableManager instanceof MemTableManager)) {
      throw new TypeError('memTableManager must be a MemTableManager or null');
    }
    if (!(options.versionSet instanceof VersionSet)) {
      throw new TypeError('versionSet must be a VersionSet');
    }
    if (typeof directory !== 'string' || directory.length === 0) {
      throw new TypeError('directory must be a non-empty string');
    }
    if (typeof walDirectory !== 'string' || walDirectory.length === 0) {
      throw new TypeError('walDirectory must be a non-empty string');
    }
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
      throw new RangeError('maxRetries must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0) {
      throw new RangeError('retryDelayMs must be a non-negative safe integer');
    }
    if (typeof cleanupWal !== 'boolean') {
      throw new TypeError('cleanupWal must be a boolean');
    }

    this.memTables = memTableManager;
    this.memTableManager = memTableManager;
    this.versionSet = options.versionSet;
    this.directory = directory;
    this.walDirectory = walDirectory;
    this._builderOptions = {
      blockSize,
      restartInterval,
      compression,
      bloomFalsePositiveRate,
      internalKeys: true,
      level: 0,
    };
    this._maxRetries = maxRetries;
    this._retryDelayMs = retryDelayMs;
    this._cleanupWal = cleanupWal;
    this._inFlight = null;
    this._metrics = {
      flushesCompleted: 0,
      bytesFlushed: 0,
      lastFlushDurationMs: 0,
      failures: 0,
    };
  }

  get metrics() { return { ...this._metrics }; }
  get flushesCompleted() { return this._metrics.flushesCompleted; }
  get bytesFlushed() { return this._metrics.bytesFlushed; }
  get lastFlushDurationMs() { return this._metrics.lastFlushDurationMs; }
  get failures() { return this._metrics.failures; }
  get flushing() { return this._inFlight !== null; }

  /** @param {MemTable | null} table */
  _nextLogNumber(table) {
    const nextTable = this.memTables?.immutables.find((candidate) => candidate !== table)
      ?? this.memTables?.active;
    if (nextTable === undefined) {
      return this.versionSet.logNumber;
    }
    return walFileNumber(nextTable.walPath) ?? nextTable.id ?? this.versionSet.logNumber;
  }

  /**
   * Flushes the oldest immutable table by default. Calls made while a flush is
   * running share it; an explicit different table is queued behind it.
   *
   * @param {MemTable | null} [table]
   * @param {{ maxRetries?: number, retries?: number, retryDelayMs?: number,
   *   logNumber?: number }} [options]
   */
  flush(table = null, options = {}) {
    if (table !== null && !(table instanceof MemTable)) {
      throw new TypeError('table must be a MemTable or null');
    }
    assertOptions(options, 'flush options');
    if (this._inFlight !== null) {
      const running = this._inFlight.promise;
      if (table === null || table === this._inFlight.table) {
        return running;
      }
      return running.then(() => this.flush(table, options));
    }
    const selected = table ?? this.memTables?.nextImmutable() ?? null;
    if (selected === null) {
      return Promise.resolve(null);
    }
    if (!selected.immutable) {
      return Promise.reject(new Error('FlushManager requires an immutable MemTable'));
    }
    const promise = this._flushWithRetry(selected, options);
    this._inFlight = { table: selected, promise };
    const clear = () => {
      if (this._inFlight?.promise === promise) {
        this._inFlight = null;
      }
    };
    promise.then(clear, clear);
    return promise;
  }

  flushNext(options = {}) { return this.flush(null, options); }

  async flushAll(options = {}) {
    const results = [];
    while (this.memTables?.nextImmutable() !== null) {
      const result = await this.flush(null, options);
      if (result === null) {
        break;
      }
      results.push(result);
    }
    return results;
  }

  async _flushWithRetry(table, options) {
    const maxRetries = options.maxRetries ?? options.retries ?? this._maxRetries;
    const retryDelayMs = options.retryDelayMs ?? this._retryDelayMs;
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
      throw new RangeError('maxRetries must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0) {
      throw new RangeError('retryDelayMs must be a non-negative safe integer');
    }
    const started = performance.now();
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let result;
      try {
        result = await this._flushOnce(table, options);
      } catch (error) {
        lastError = error;
        this._metrics.failures += 1;
        this._metrics.lastFlushDurationMs = performance.now() - started;
        if (attempt < maxRetries && retryDelayMs > 0) {
          await delay(retryDelayMs);
        }
        continue;
      }
      this._metrics.flushesCompleted += 1;
      this._metrics.bytesFlushed += result.metadata?.fileSize ?? 0;
      this._metrics.lastFlushDurationMs = performance.now() - started;
      await this.versionSet.deleteObsoleteFiles();
      if (this._cleanupWal) {
        await this.cleanupObsoleteWALs();
      }
      return result;
    }
    throw lastError;
  }

  async _flushOnce(table, options) {
    await fs.mkdir(this.directory, { recursive: true });
    const fileNumber = this.versionSet.nextFileNumber;
    const filePath = join(this.directory, sstableFileName(fileNumber));
    const logNumber = Math.max(
      this.versionSet.logNumber,
      options.logNumber ?? this._nextLogNumber(table),
    );
    let metadata = null;
    let persisted = false;
    try {
      const editFields = {
        lastSequence: this.versionSet.lastSequence,
        nextFileNumber: this.versionSet.nextFileNumber,
        logNumber,
        prevLogNumber: this.versionSet.prevLogNumber,
        addFiles: [],
      };
      if (table.size > 0) {
        const builder = new SSTableBuilder(filePath, this._builderOptions);
        let minKey = null;
        let maxKey = null;
        for (const [internalKey, value] of table._internalEntries()) {
          builder.add(internalKey, value);
          const userKey = internalKeyUserKey(internalKey);
          minKey ??= userKey;
          maxKey = userKey;
        }
        metadata = await builder.finish();
        editFields.addFiles.push({
          level: 0,
          fileNumber,
          fileSize: metadata.fileSize,
          minKey,
          maxKey,
          minSeq: metadata.minSeq,
          maxSeq: metadata.maxSeq,
          entryCount: metadata.entryCount,
          tombstoneCount: metadata.tombstoneCount,
        });
        editFields.lastSequence = Math.max(editFields.lastSequence, metadata.maxSeq);
        editFields.nextFileNumber = Math.max(editFields.nextFileNumber, fileNumber + 1);
      }
      const edit = new VersionEdit(editFields);
      await this.versionSet.logAndApply(edit);
      persisted = true;
      this.memTables?.removeImmutable(table);
      return {
        fileNumber: metadata === null ? null : fileNumber,
        filePath: metadata === null ? null : filePath,
        metadata,
        edit,
      };
    } catch (error) {
      if (!persisted && metadata !== null) {
        await fs.rm(filePath, { force: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  /** @returns {Promise<string[]>} Removed WAL paths. */
  async cleanupObsoleteWALs() {
    let names;
    try {
      names = await fs.readdir(this.walDirectory);
    } catch (error) {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    const referenced = new Set([
      this.versionSet.logNumber,
      this.versionSet.prevLogNumber,
    ]);
    for (const table of [this.memTables?.active, ...(this.memTables?.immutables ?? [])]) {
      const number = table === undefined ? null : walFileNumber(table.walPath);
      if (number !== null) {
        referenced.add(number);
      }
    }
    const deleted = [];
    for (const name of names) {
      const number = walFileNumber(name);
      if (number !== null && number < this.versionSet.logNumber && !referenced.has(number)) {
        const path = join(this.walDirectory, name);
        await fs.rm(path, { force: true });
        deleted.push(path);
      }
    }
    return deleted;
  }
}

export default FlushManager;
