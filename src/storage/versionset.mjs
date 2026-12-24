// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import { ManifestLog, VersionEdit } from './manifest.mjs';
import {
  DELETE,
  PUT,
  SSTableReader,
  compareInternalKeys,
  compareKeys,
  decodeInternalKey,
} from './sstable.mjs';
import { assertOptions, toBytes } from '../common/utils.mjs';

const NUM_LEVELS = 7;

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertNonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertLevel(value, name = 'level') {
  assertNonNegativeInteger(value, name);
  if (value >= NUM_LEVELS) {
    throw new RangeError(`${name} must be between 0 and ${NUM_LEVELS - 1}`);
  }
}

/** @param {number} fileNumber @returns {string} */
export function sstableFileName(fileNumber) {
  assertNonNegativeInteger(fileNumber, 'fileNumber');
  return `${String(fileNumber).padStart(6, '0')}.sst`;
}

/** @param {object} file */
function copyFile(file) {
  const minKey = Buffer.from(file.minKey);
  const maxKey = Buffer.from(file.maxKey);
  return Object.freeze({
    level: file.level,
    fileNumber: file.fileNumber,
    fileSize: file.fileSize,
    get minKey() { return Buffer.from(minKey); },
    get maxKey() { return Buffer.from(maxKey); },
    minSeq: file.minSeq,
    maxSeq: file.maxSeq,
    entryCount: file.entryCount,
    tombstoneCount: file.tombstoneCount,
  });
}

function emptyState() {
  return {
    levels: Array.from({ length: NUM_LEVELS }, () => []),
    lastSequence: 0,
    nextFileNumber: 1,
    logNumber: 0,
    prevLogNumber: 0,
    compactPointers: new Map(),
  };
}

/** @param {ReturnType<typeof emptyState>} state */
function copyState(state) {
  return {
    levels: state.levels.map((files) => files.slice()),
    lastSequence: state.lastSequence,
    nextFileNumber: state.nextFileNumber,
    logNumber: state.logNumber,
    prevLogNumber: state.prevLogNumber,
    compactPointers: new Map(state.compactPointers),
  };
}

/**
 * Applies a delta without mutating the input state. File numbers are unique
 * within a level; replaying an already present add replaces its metadata.
 *
 * @param {ReturnType<typeof emptyState>} source
 * @param {VersionEdit} edit
 */
function applyEdit(source, edit) {
  const state = copyState(source);
  for (const { level, fileNumber } of edit.deleteFiles) {
    assertLevel(level);
    state.levels[level] = state.levels[level].filter((file) => file.fileNumber !== fileNumber);
    state.nextFileNumber = Math.max(state.nextFileNumber, fileNumber + 1);
  }
  for (const added of edit.addFiles) {
    assertLevel(added.level);
    const file = copyFile(added);
    const files = state.levels[added.level];
    const existing = files.findIndex((candidate) => candidate.fileNumber === file.fileNumber);
    if (existing >= 0) {
      files[existing] = file;
    } else {
      files.push(file);
    }
    state.lastSequence = Math.max(state.lastSequence, file.maxSeq);
    state.nextFileNumber = Math.max(state.nextFileNumber, file.fileNumber + 1);
  }
  if (edit.lastSequence !== undefined) {
    state.lastSequence = Math.max(state.lastSequence, edit.lastSequence);
  }
  if (edit.nextFileNumber !== undefined) {
    state.nextFileNumber = Math.max(state.nextFileNumber, edit.nextFileNumber);
  }
  if (edit.logNumber !== undefined) {
    state.logNumber = Math.max(state.logNumber, edit.logNumber);
  }
  if (edit.prevLogNumber !== undefined) {
    state.prevLogNumber = edit.prevLogNumber;
  }
  for (const { level, key } of edit.compactPointers) {
    assertLevel(level);
    state.compactPointers.set(level, Buffer.from(key));
  }
  for (let level = 0; level < NUM_LEVELS; level += 1) {
    state.levels[level].sort(level === 0
      ? (left, right) => right.fileNumber - left.fileNumber
      : (left, right) => compareKeys(left.minKey, right.minKey)
        || left.fileNumber - right.fileNumber);
  }
  return state;
}

export class Version {
  /**
   * @param {ReturnType<typeof emptyState>} state
   * @param {string} directory
   * @param {(version: Version) => void} [onZeroRefs]
   */
  constructor(state, directory, onZeroRefs = null) {
    this._directory = directory;
    this._levels = Object.freeze(state.levels.map((files) => Object.freeze(files.slice())));
    this.lastSequence = state.lastSequence;
    this.nextFileNumber = state.nextFileNumber;
    this.logNumber = state.logNumber;
    this.prevLogNumber = state.prevLogNumber;
    this._compactPointers = new Map(
      [...state.compactPointers].map(([level, key]) => [level, Buffer.from(key)]),
    );
    /** @type {Map<number, Promise<SSTableReader>>} */
    this._readers = new Map();
    this._refs = 0;
    this._onZeroRefs = onZeroRefs;
  }

  /**
   * Returns a shared reader for an immutable SSTable in this Version. SSTable
   * files never change in place, so metadata, indexes, and open handles can be
   * reused for the lifetime of the Version.
   *
   * @param {object} file
   * @param {import('./sstable.mjs').BlockCache | null} [blockCache]
   * @returns {Promise<SSTableReader>}
   */
  reader(file, blockCache = null) {
    let pending = this._readers.get(file.fileNumber);
    if (pending === undefined) {
      pending = SSTableReader.open(this.filePath(file), { blockCache });
      this._readers.set(file.fileNumber, pending);
      pending.then((reader) => {
        if (blockCache !== null && reader._blockCache === null) reader._blockCache = blockCache;
      }, () => {
        if (this._readers.get(file.fileNumber) === pending) this._readers.delete(file.fileNumber);
      });
    } else if (blockCache !== null) {
      pending.then((reader) => {
        if (reader._blockCache === null) reader._blockCache = blockCache;
      }, () => undefined);
    }
    return pending;
  }

  /** @returns {Promise<void>} */
  async _closeReaders() {
    if (this._readers.size === 0) return;
    const pending = [...this._readers];
    const results = await Promise.allSettled(pending.map(async ([fileNumber, opening]) => {
      let reader;
      try {
        reader = await opening;
      } catch (error) {
        if (this._readers.get(fileNumber) === opening) this._readers.delete(fileNumber);
        throw error;
      }
      await reader.close();
      if (this._readers.get(fileNumber) === opening) this._readers.delete(fileNumber);
    }));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure !== undefined) throw failure.reason;
  }

  get levels() { return this._levels; }
  get files() { return this._levels; }
  get refCount() { return this._refs; }
  get refs() { return this._refs; }

  ref() {
    if (this._refs === Number.MAX_SAFE_INTEGER) {
      throw new RangeError('Version reference count overflow');
    }
    this._refs += 1;
    return this;
  }

  unref() {
    if (this._refs === 0) {
      throw new Error('Version reference count is already zero');
    }
    this._refs -= 1;
    if (this._refs === 0) {
      this._onZeroRefs?.(this);
    }
    return this._refs;
  }

  /** @param {number} level @returns {readonly object[]} */
  getFiles(level) {
    assertLevel(level);
    return this._levels[level];
  }

  /** @param {number} level @returns {number} */
  getCompactPointer(level) {
    assertLevel(level);
    const key = this._compactPointers.get(level);
    return key === undefined ? null : Buffer.from(key);
  }

  /**
   * @param {number} level
   * @param {Uint8Array | string} minKey
   * @param {Uint8Array | string} maxKey
   * @returns {object[]}
   */
  getOverlappingFiles(level, minKey, maxKey) {
    assertLevel(level);
    const minimum = toBytes(minKey, 'minKey');
    const maximum = toBytes(maxKey, 'maxKey');
    if (compareKeys(minimum, maximum) > 0) {
      return [];
    }
    return this._levels[level].filter((file) => (
      compareKeys(file.maxKey, minimum) >= 0 && compareKeys(file.minKey, maximum) <= 0
    ));
  }

  levelSize(level) {
    assertLevel(level);
    return this._levels[level].reduce((total, file) => total + file.fileSize, 0);
  }

  totalFiles() {
    return this._levels.reduce((total, files) => total + files.length, 0);
  }

  /** @param {object} file */
  filePath(file) {
    return join(this._directory, sstableFileName(file.fileNumber));
  }

  /**
   * @param {Uint8Array | string} key
   * @param {{ snapshotSeq?: number } | number} [options]
   */
  async getEntry(key, options = {}) {
    if (typeof options === 'number') {
      options = { snapshotSeq: options };
    }
    assertOptions(options, 'get options');
    const snapshotSeq = options.snapshotSeq ?? this.lastSequence;
    assertNonNegativeInteger(snapshotSeq, 'snapshotSeq');
    const userKey = toBytes(key, 'key');
    for (let level = 0; level < NUM_LEVELS; level += 1) {
      const candidates = this.getOverlappingFiles(level, userKey, userKey);
      for (const file of candidates) {
        const reader = await this.reader(file);
        const entry = await reader.getEntry(userKey, { snapshotSeq });
        if (entry !== null) {
          return entry;
        }
      }
    }
    return null;
  }

  /** @param {Uint8Array | string} key @param {{ snapshotSeq?: number } | number} [options] */
  async get(key, options = {}) {
    const entry = await this.getEntry(key, options);
    if (entry === null || entry.type === DELETE) {
      return null;
    }
    return Buffer.from(entry.value);
  }

  /**
   * Merges table versions by internal key and returns visible live user entries.
   * The default interval is start-inclusive and end-exclusive.
   *
   * @param {Uint8Array | string} [startKey]
   * @param {Uint8Array | string} [endKey]
   * @param {{ snapshotSeq?: number, inclusiveStart?: boolean,
   *   inclusiveEnd?: boolean }} [options]
   */
  async *range(startKey, endKey, options = {}) {
    assertOptions(options, 'range options');
    const {
      snapshotSeq = this.lastSequence,
      inclusiveStart = true,
      inclusiveEnd = false,
    } = options;
    assertNonNegativeInteger(snapshotSeq, 'snapshotSeq');
    if (typeof inclusiveStart !== 'boolean' || typeof inclusiveEnd !== 'boolean') {
      throw new TypeError('range inclusivity options must be booleans');
    }
    const start = startKey === undefined ? null : toBytes(startKey, 'startKey');
    const end = endKey === undefined ? null : toBytes(endKey, 'endKey');
    if (start !== null && end !== null && compareKeys(start, end) > 0) {
      return;
    }

    const internalEntries = [];
    const seenFiles = new Set();
    for (let level = 0; level < NUM_LEVELS; level += 1) {
      const candidates = this._levels[level].filter((file) => (
        (start === null || compareKeys(file.maxKey, start) >= 0)
        && (end === null || compareKeys(file.minKey, end) <= 0)
      ));
      for (const file of candidates) {
        if (seenFiles.has(file.fileNumber)) {
          continue;
        }
        seenFiles.add(file.fileNumber);
        const reader = await this.reader(file);
        for await (const [key, value] of reader) {
          internalEntries.push({ key, value });
        }
      }
    }
    internalEntries.sort((left, right) => compareInternalKeys(left.key, right.key));

    let index = 0;
    while (index < internalEntries.length) {
      const decoded = decodeInternalKey(internalEntries[index].key);
      const userKey = decoded.userKey;
      let endIndex = index + 1;
      while (endIndex < internalEntries.length
        && decodeInternalKey(internalEntries[endIndex].key).userKey.equals(userKey)) {
        endIndex += 1;
      }
      let visible = null;
      for (let position = index; position < endIndex; position += 1) {
        const entry = decodeInternalKey(internalEntries[position].key);
        if (entry.seq <= snapshotSeq) {
          visible = { entry, value: internalEntries[position].value };
          break;
        }
      }
      if (visible !== null && visible.entry.type === PUT) {
        const afterStart = start === null || compareKeys(userKey, start) > 0
          || (inclusiveStart && compareKeys(userKey, start) === 0);
        const beforeEnd = end === null || compareKeys(userKey, end) < 0
          || (inclusiveEnd && compareKeys(userKey, end) === 0);
        if (afterStart && beforeEnd) {
          yield [Buffer.from(userKey), Buffer.from(visible.value)];
        }
      }
      index = endIndex;
    }
  }
}

export class VersionSet {
  /**
   * @param {string} directory
   * @param {{ syncOnWrite?: boolean, manifestLog?: ManifestLog }} [options]
   */
  constructor(directory, options = {}) {
    if (typeof directory !== 'string' || directory.length === 0) {
      throw new TypeError('VersionSet directory must be a non-empty string');
    }
    assertOptions(options, 'VersionSet options');
    this.directory = directory;
    this.manifest = options.manifestLog ?? new ManifestLog(directory, options);
    if (!(this.manifest instanceof ManifestLog)) {
      throw new TypeError('manifestLog must be a ManifestLog');
    }
    this._liveVersions = new Set();
    /** @type {Set<Promise<void>>} */
    this._pendingReaderCloses = new Set();
    this._current = this._makeVersion(emptyState());
    this._current.ref();
    this._queue = Promise.resolve();
  }

  get current() { return this._current; }
  get currentVersion() { return this._current; }
  get lastSequence() { return this._current.lastSequence; }
  get nextFileNumber() { return this._current.nextFileNumber; }
  get logNumber() { return this._current.logNumber; }
  get prevLogNumber() { return this._current.prevLogNumber; }

  /** @param {ReturnType<typeof emptyState>} state */
  _makeVersion(state) {
    const version = new Version(state, this.directory, (released) => {
      const closing = released._closeReaders();
      this._pendingReaderCloses.add(closing);
      const clear = () => this._pendingReaderCloses.delete(closing);
      closing.then(() => {
        clear();
        if (released.refCount === 0) this._liveVersions.delete(released);
      }, clear);
    });
    this._liveVersions.add(version);
    return version;
  }

  /** @template T @param {() => Promise<T>} operation @returns {Promise<T>} */
  _enqueue(operation) {
    const result = this._queue.then(operation, operation);
    this._queue = result.then(() => undefined, () => undefined);
    return result;
  }

  /** @returns {Version} A referenced point-in-time version. */
  acquire() {
    return this._current.ref();
  }

  ref() { return this.acquire(); }

  /** @param {Version} version */
  release(version) {
    if (!(version instanceof Version)) {
      throw new TypeError('version must be a Version');
    }
    version.unref();
  }

  /** @param {VersionEdit | object} value @returns {Promise<Version>} */
  logAndApply(value) {
    const edit = value instanceof VersionEdit ? value : new VersionEdit(value);
    return this._enqueue(async () => {
      const nextState = applyEdit({
        levels: this._current._levels,
        lastSequence: this.lastSequence,
        nextFileNumber: this.nextFileNumber,
        logNumber: this.logNumber,
        prevLogNumber: this.prevLogNumber,
        compactPointers: this._current._compactPointers,
      }, edit);
      await this.manifest.append(edit);
      const next = this._makeVersion(nextState);
      next.ref();
      const previous = this._current;
      this._current = next;
      previous.unref();
      return next;
    });
  }

  /** Rebuilds the exact latest state from CURRENT and its complete valid edits. */
  async recover() {
    await fs.mkdir(this.directory, { recursive: true });
    const edits = await this.manifest.recover();
    let state = emptyState();
    for (const edit of edits) {
      state = applyEdit(state, edit);
    }
    const recovered = this._makeVersion(state);
    recovered.ref();
    const previous = this._current;
    this._current = recovered;
    previous.unref();
    return this;
  }

  static async open(directory, options = {}) {
    const versions = new VersionSet(directory, options);
    await versions.recover();
    return versions;
  }

  static async recover(directory, options = {}) {
    return VersionSet.open(directory, options);
  }

  _snapshotEdit() {
    return new VersionEdit({
      addFiles: this._current._levels.flatMap((files) => files),
      lastSequence: this.lastSequence,
      nextFileNumber: this.nextFileNumber,
      logNumber: this.logNumber,
      prevLogNumber: this.prevLogNumber,
      compactPointers: [...this._current._compactPointers].map(([level, key]) => ({ level, key })),
    });
  }

  async compactManifest() {
    return this._enqueue(() => this.manifest.writeSnapshot(this._snapshotEdit()));
  }

  getOverlappingFiles(level, minKey, maxKey) {
    return this._current.getOverlappingFiles(level, minKey, maxKey);
  }

  levelSize(level) { return this._current.levelSize(level); }
  totalFiles() { return this._current.totalFiles(); }

  async getEntry(key, options = {}) {
    const version = this.acquire();
    try {
      return await version.getEntry(key, options);
    } finally {
      version.unref();
    }
  }

  async get(key, options = {}) {
    const entry = await this.getEntry(key, options);
    if (entry === null || entry.type === DELETE) {
      return null;
    }
    return Buffer.from(entry.value);
  }

  async *range(startKey, endKey, options = {}) {
    const version = this.acquire();
    try {
      yield* version.range(startKey, endKey, options);
    } finally {
      version.unref();
    }
  }

  /**
   * Removes SSTables absent from every live version. A file remains protected
   * while any acquired historical Version still references it.
   *
   * @returns {Promise<string[]>} Deleted paths.
   */
  async deleteObsoleteFiles() {
    return this._enqueue(async () => {
      await Promise.all(this._pendingReaderCloses);
      const live = new Set();
      for (const version of this._liveVersions) {
        for (const files of version._levels) {
          for (const file of files) {
            live.add(sstableFileName(file.fileNumber));
          }
        }
      }
      let names;
      try {
        names = await fs.readdir(this.directory);
      } catch (error) {
        if (error.code === 'ENOENT') {
          return [];
        }
        throw error;
      }
      const deleted = [];
      for (const name of names) {
        if (name.endsWith('.sst') && !live.has(name)) {
          const path = join(this.directory, name);
          await fs.rm(path, { force: true });
          deleted.push(path);
        }
      }
      return deleted;
    });
  }

  async close() {
    await this._queue;
    const pending = [...this._pendingReaderCloses];
    const versions = [...this._liveVersions];
    const results = await Promise.allSettled([
      ...pending,
      ...versions.map((version) => version._closeReaders()),
    ]);
    for (let index = 0; index < versions.length; index += 1) {
      if (results[pending.length + index].status === 'fulfilled' && versions[index].refCount === 0) {
        this._liveVersions.delete(versions[index]);
      }
    }
    let firstError = results.find((result) => result.status === 'rejected')?.reason ?? null;
    try {
      await this.manifest.close();
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== null) throw firstError;
  }
}

export default VersionSet;
