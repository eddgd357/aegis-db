import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import { VersionEdit } from './manifest.mjs';
import { VersionSet, sstableFileName } from './versionset.mjs';
import {
  DELETE,
  PUT,
  SSTableBuilder,
  SSTableReader,
  compareInternalKeys,
  compareInternalUserKey,
  compareKeys,
  encodeInternalKey,
  internalKeyUserKey,
  readInternalKeyTag,
} from './sstable.mjs';

const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const DEFAULT_L1_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_TARGET_FILE_SIZE = 2 * 1024 * 1024;

export const DEFAULT_COMPACTION_OPTIONS = Object.freeze({
  numLevels: 7,
  l0FileTrigger: 4,
  l1MaxBytes: DEFAULT_L1_MAX_BYTES,
  levelMultiplier: 10,
  targetFileSizeBase: DEFAULT_TARGET_FILE_SIZE,
  maxCompactionBytes: 25 * DEFAULT_L1_MAX_BYTES,
});

/** @param {unknown} value @param {string} name */
function assertOptions(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertNonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertPositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

/** @param {Uint8Array} left @param {Uint8Array} right */
function minKey(left, right) {
  return compareKeys(left, right) <= 0 ? Buffer.from(left) : Buffer.from(right);
}

/** @param {Uint8Array} left @param {Uint8Array} right */
function maxKey(left, right) {
  return compareKeys(left, right) >= 0 ? Buffer.from(left) : Buffer.from(right);
}

/** @param {object[]} files */
function combinedRange(files) {
  if (files.length === 0) {
    return { minKey: null, maxKey: null };
  }
  let minimum = Buffer.from(files[0].minKey);
  let maximum = Buffer.from(files[0].maxKey);
  for (let index = 1; index < files.length; index += 1) {
    minimum = minKey(minimum, files[index].minKey);
    maximum = maxKey(maximum, files[index].maxKey);
  }
  return { minKey: minimum, maxKey: maximum };
}

/** @param {object[]} files */
function totalFileSize(files) {
  return files.reduce((total, file) => total + file.fileSize, 0);
}

/** @param {object} file @param {number} level */
function fileForLevel(file, level) {
  return {
    level,
    fileNumber: file.fileNumber,
    fileSize: file.fileSize,
    minKey: Buffer.from(file.minKey),
    maxKey: Buffer.from(file.maxKey),
    minSeq: file.minSeq,
    maxSeq: file.maxSeq,
    entryCount: file.entryCount,
    tombstoneCount: file.tombstoneCount,
  };
}

/** @param {unknown} input */
function asIterator(input) {
  if (input !== null && input !== undefined && typeof input.next === 'function') {
    return input;
  }
  if (input !== null && input !== undefined && typeof input[Symbol.asyncIterator] === 'function') {
    return input[Symbol.asyncIterator]();
  }
  if (input !== null && input !== undefined && typeof input._internalEntries === 'function') {
    return input._internalEntries();
  }
  if (input !== null && input !== undefined && typeof input.entries === 'function') {
    return input.entries();
  }
  if (input !== null && input !== undefined && typeof input[Symbol.iterator] === 'function') {
    return input[Symbol.iterator]();
  }
  if (input !== null && input !== undefined && typeof input.newIterator === 'function') {
    return input.newIterator();
  }
  throw new TypeError('MergeIterator inputs must be iterators, iterables, readers, or MemTables');
}

/** @param {unknown} entry @returns {{ key: Buffer, value: Buffer }} */
function normalizeEntry(entry) {
  let key;
  let value;
  if (Array.isArray(entry)) {
    if (entry.length < 2) {
      throw new TypeError('MergeIterator array entries must contain a key and value');
    }
    [key, value] = entry;
  } else if (entry !== null && typeof entry === 'object') {
    key = entry.key;
    value = entry.value;
    if (entry.seq !== undefined) {
      assertNonNegativeInteger(entry.seq, 'entry.seq');
      const type = entry.type === DELETE || entry.type === 'delete' ? DELETE : PUT;
      if (entry.type !== PUT && entry.type !== DELETE
        && entry.type !== 'put' && entry.type !== 'delete') {
        throw new RangeError(`Invalid MemTable entry type ${entry.type}`);
      }
      key = encodeInternalKey(key, entry.seq, type);
    }
  } else {
    throw new TypeError('MergeIterator entries must be [key, value] pairs or MemTable entries');
  }
  if (typeof key === 'string') {
    key = Buffer.from(key);
  }
  if (typeof value === 'string') {
    value = Buffer.from(value);
  }
  if (!(key instanceof Uint8Array) || !(value instanceof Uint8Array)) {
    throw new TypeError('MergeIterator keys and values must be strings or Uint8Arrays');
  }
  readInternalKeyTag(key);
  return { key: Buffer.from(key), value: Buffer.from(value) };
}

/** @param {{ key: Buffer, source: number }} left @param {{ key: Buffer, source: number }} right */
function compareHeapNodes(left, right) {
  return compareInternalKeys(left.key, right.key) || left.source - right.source;
}

export class MergeIterator {
  /**
   * @param {Iterable<object> | object[]} iterators
   * @param {{ closeOnError?: boolean }} [options]
   */
  constructor(iterators, options = {}) {
    if (iterators === null || iterators === undefined
      || typeof iterators[Symbol.iterator] !== 'function') {
      throw new TypeError('MergeIterator iterators must be an iterable');
    }
    assertOptions(options, 'MergeIterator options');
    this._sources = [...iterators].map((input) => ({
      iterator: asIterator(input),
      finished: false,
      closed: false,
    }));
    this._heap = [];
    this._initialized = false;
    this._done = this._sources.length === 0;
    this._closeOnError = options.closeOnError ?? true;
    if (typeof this._closeOnError !== 'boolean') {
      throw new TypeError('closeOnError must be a boolean');
    }
  }

  /** @param {{ key: Buffer, value: Buffer, source: number }} node */
  _push(node) {
    const heap = this._heap;
    heap.push(node);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (compareHeapNodes(heap[parent], node) <= 0) {
        break;
      }
      heap[index] = heap[parent];
      index = parent;
    }
    heap[index] = node;
  }

  _pop() {
    const heap = this._heap;
    const first = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        if (left >= heap.length) {
          break;
        }
        const right = left + 1;
        const child = right < heap.length && compareHeapNodes(heap[right], heap[left]) < 0
          ? right
          : left;
        if (compareHeapNodes(last, heap[child]) <= 0) {
          break;
        }
        heap[index] = heap[child];
        index = child;
      }
      heap[index] = last;
    }
    return first;
  }

  /** @param {number} sourceIndex */
  async _advance(sourceIndex) {
    const source = this._sources[sourceIndex];
    if (source.finished) {
      return;
    }
    const result = await source.iterator.next();
    if (result === null || typeof result !== 'object') {
      throw new TypeError('Iterator next() must return an iterator result');
    }
    if (result.done) {
      source.finished = true;
      return;
    }
    const entry = normalizeEntry(result.value);
    this._push({ ...entry, source: sourceIndex });
  }

  async _initialize() {
    this._initialized = true;
    for (let index = 0; index < this._sources.length; index += 1) {
      await this._advance(index);
    }
    this._done = this._heap.length === 0;
  }

  async next() {
    if (this._done) {
      return { done: true, value: undefined };
    }
    try {
      if (!this._initialized) {
        await this._initialize();
        if (this._done) {
          return { done: true, value: undefined };
        }
      }
      const selected = this._pop();
      await this._advance(selected.source);
      while (this._heap.length > 0
        && compareInternalKeys(this._heap[0].key, selected.key) === 0) {
        const duplicate = this._pop();
        await this._advance(duplicate.source);
      }
      if (this._heap.length === 0 && this._sources.every((source) => source.finished)) {
        this._done = true;
      }
      return {
        done: false,
        value: [Buffer.from(selected.key), Buffer.from(selected.value)],
      };
    } catch (error) {
      this._done = true;
      if (this._closeOnError) {
        await this.return().catch(() => undefined);
      }
      throw error;
    }
  }

  async return() {
    this._done = true;
    this._heap = [];
    let firstError = null;
    for (const source of this._sources) {
      if (source.closed) {
        continue;
      }
      source.closed = true;
      source.finished = true;
      if (typeof source.iterator.return === 'function') {
        try {
          await source.iterator.return();
        } catch (error) {
          firstError ??= error;
        }
      }
    }
    if (firstError !== null) {
      throw firstError;
    }
    return { done: true, value: undefined };
  }

  [Symbol.asyncIterator]() { return this; }
}

export class CompactionEngine {
  /**
   * Supports new CompactionEngine({ versionSet, ...options }) and
   * new CompactionEngine(versionSet, options).
   *
   * @param {object | VersionSet} options
   * @param {object} [additionalOptions]
   */
  constructor(options, additionalOptions = {}) {
    if (options instanceof VersionSet) {
      options = { ...additionalOptions, versionSet: options };
    }
    assertOptions(options, 'CompactionEngine options');
    const {
      versionSet = null,
      flushManager = null,
      numLevels = DEFAULT_COMPACTION_OPTIONS.numLevels,
      l0FileTrigger = DEFAULT_COMPACTION_OPTIONS.l0FileTrigger,
      l1MaxBytes = DEFAULT_COMPACTION_OPTIONS.l1MaxBytes,
      levelMultiplier = DEFAULT_COMPACTION_OPTIONS.levelMultiplier,
      targetFileSizeBase = DEFAULT_COMPACTION_OPTIONS.targetFileSizeBase,
      maxCompactionBytes = DEFAULT_COMPACTION_OPTIONS.maxCompactionBytes,
      maxGrandparentOverlapBytes = Math.min(
        MAX_SAFE_INTEGER,
        10 * targetFileSizeBase,
      ),
      logicalBytesFlushed = 0,
      oldestSnapshotSeq = null,
      snapshotRegistry = null,
      blockCache = null,
      blockSize = 4096,
      restartInterval = 16,
      compression = 'deflate',
      bloomFalsePositiveRate = 0.01,
      verifyChecksums = true,
    } = options;
    if (versionSet !== null && !(versionSet instanceof VersionSet)) {
      throw new TypeError('versionSet must be a VersionSet or null');
    }
    assertPositiveInteger(numLevels, 'numLevels');
    if (numLevels < 2 || numLevels > 7) {
      throw new RangeError('numLevels must be between 2 and the VersionSet maximum of 7');
    }
    assertPositiveInteger(l0FileTrigger, 'l0FileTrigger');
    assertPositiveInteger(l1MaxBytes, 'l1MaxBytes');
    if (typeof levelMultiplier !== 'number' || !Number.isFinite(levelMultiplier)
      || levelMultiplier < 1) {
      throw new RangeError('levelMultiplier must be a finite number of at least 1');
    }
    assertPositiveInteger(targetFileSizeBase, 'targetFileSizeBase');
    assertPositiveInteger(maxCompactionBytes, 'maxCompactionBytes');
    assertNonNegativeInteger(maxGrandparentOverlapBytes, 'maxGrandparentOverlapBytes');
    assertNonNegativeInteger(logicalBytesFlushed, 'logicalBytesFlushed');
    if (oldestSnapshotSeq !== null && typeof oldestSnapshotSeq !== 'function') {
      assertNonNegativeInteger(oldestSnapshotSeq, 'oldestSnapshotSeq');
    }
    if (typeof verifyChecksums !== 'boolean') {
      throw new TypeError('verifyChecksums must be a boolean');
    }

    this.versionSet = versionSet;
    this.flushManager = flushManager;
    this.blockCache = blockCache;
    this.policy = Object.freeze({
      numLevels,
      l0FileTrigger,
      l1MaxBytes,
      levelMultiplier,
      targetFileSizeBase,
      maxCompactionBytes,
      maxGrandparentOverlapBytes,
    });
    this._builderOptions = {
      blockSize,
      restartInterval,
      compression,
      bloomFalsePositiveRate,
      internalKeys: true,
    };
    this._oldestSnapshotSeq = oldestSnapshotSeq;
    this._snapshotRegistry = snapshotRegistry;
    this._verifyChecksums = verifyChecksums;
    this._logicalBytesFlushed = logicalBytesFlushed;
    this._queue = Promise.resolve();
    this._metrics = {
      compactionsCompleted: 0,
      trivialMoves: 0,
      bytesRead: 0,
      bytesWritten: 0,
      tombstonesDropped: 0,
      versionsDropped: 0,
      durationMs: 0,
      lastCompactionDurationMs: 0,
      failures: 0,
    };
  }

  get numLevels() { return this.policy.numLevels; }
  get l0FileTrigger() { return this.policy.l0FileTrigger; }
  get l1MaxBytes() { return this.policy.l1MaxBytes; }
  get levelMultiplier() { return this.policy.levelMultiplier; }
  get targetFileSizeBase() { return this.policy.targetFileSizeBase; }
  get maxCompactionBytes() { return this.policy.maxCompactionBytes; }
  get logicalBytesFlushed() {
    return Math.min(
      MAX_SAFE_INTEGER,
      this._logicalBytesFlushed + (this.flushManager?.bytesFlushed ?? 0),
    );
  }
  get writeAmplification() {
    const logical = this.logicalBytesFlushed;
    return logical === 0 ? 0 : this._metrics.bytesWritten / logical;
  }
  get metrics() {
    return {
      ...this._metrics,
      logicalBytesFlushed: this.logicalBytesFlushed,
      writeAmplification: this.writeAmplification,
    };
  }

  /** @param {number} bytes */
  recordFlush(bytes) {
    assertNonNegativeInteger(bytes, 'flushed bytes');
    this._logicalBytesFlushed = Math.min(MAX_SAFE_INTEGER, this._logicalBytesFlushed + bytes);
    return this;
  }

  /** @param {number} level */
  levelMaxBytes(level) {
    assertNonNegativeInteger(level, 'level');
    if (level >= this.numLevels) {
      throw new RangeError(`level must be between 0 and ${this.numLevels - 1}`);
    }
    return Math.min(
      MAX_SAFE_INTEGER,
      Math.round(this.l1MaxBytes * this.levelMultiplier ** Math.max(0, level - 1)),
    );
  }

  /** @param {number} level */
  targetFileSize(level) {
    assertNonNegativeInteger(level, 'level');
    if (level >= this.numLevels) {
      throw new RangeError(`level must be between 0 and ${this.numLevels - 1}`);
    }
    return Math.min(
      MAX_SAFE_INTEGER,
      Math.round(this.targetFileSizeBase * this.levelMultiplier ** Math.max(0, level - 1)),
    );
  }

  /** @param {object} [version] */
  compactionScores(version = this.versionSet?.current) {
    this._requireVersion(version);
    const scores = Array(this.numLevels).fill(0);
    scores[0] = version.getFiles(0).length / this.l0FileTrigger;
    for (let level = 1; level < this.numLevels - 1; level += 1) {
      scores[level] = version.levelSize(level) / this.levelMaxBytes(level);
    }
    return scores;
  }

  getCompactionScores(version) { return this.compactionScores(version); }

  _requireVersion(version) {
    if (version === null || version === undefined
      || typeof version.getFiles !== 'function'
      || typeof version.getOverlappingFiles !== 'function'
      || typeof version.levelSize !== 'function') {
      throw new TypeError('pickCompaction requires a Version');
    }
  }

  /**
   * @param {number} level
   * @param {object[]} files
   * @param {Uint8Array | null} pointer
   */
  _roundRobinStart(level, files, pointer) {
    if (level === 0 || pointer === null) {
      return files[0];
    }
    return files.find((file) => compareKeys(file.maxKey, pointer) > 0) ?? files[0];
  }

  /**
   * @param {object} version
   * @param {number} level
   * @param {object} initial
   * @param {boolean} includeDisjointL0
   */
  _expandInputs(version, level, initial, includeDisjointL0) {
    let selected = [initial];
    let range = combinedRange(selected);
    if (level === 0 && includeDisjointL0
      && totalFileSize(version.getFiles(0)) <= this.maxCompactionBytes) {
      selected = [...version.getFiles(0)];
      range = combinedRange(selected);
      return { files: selected, ...range };
    }

    let changed = true;
    while (changed) {
      changed = false;
      for (const file of version.getFiles(level)) {
        if (selected.includes(file)) {
          continue;
        }
        const overlaps = compareKeys(file.maxKey, range.minKey) >= 0
          && compareKeys(file.minKey, range.maxKey) <= 0;
        if (!overlaps || totalFileSize(selected) + file.fileSize > this.maxCompactionBytes) {
          continue;
        }
        selected.push(file);
        range = combinedRange(selected);
        changed = true;
      }
    }
    return { files: selected, ...range };
  }

  /** @param {object} [version] */
  pickCompaction(version = this.versionSet?.current) {
    this._requireVersion(version);
    const scores = this.compactionScores(version);
    let level = -1;
    if (scores[0] >= 1) {
      level = 0;
    } else {
      let highestScore = 1;
      for (let candidate = 1; candidate < this.numLevels - 1; candidate += 1) {
        if (scores[candidate] >= 1 && (level < 0 || scores[candidate] > highestScore)) {
          highestScore = scores[candidate];
          level = candidate;
        }
      }
    }
    if (level < 0) {
      return null;
    }

    const candidates = version.getFiles(level);
    const initial = this._roundRobinStart(level, candidates, version.getCompactPointer(level));
    let expanded = this._expandInputs(version, level, initial, true);
    let inputFiles = expanded.files;
    let minimum = expanded.minKey;
    let maximum = expanded.maxKey;
    const outputLevel = level + 1;
    let outputFiles = version.getOverlappingFiles(outputLevel, minimum, maximum);

    if (level > 0) {
      while (true) {
        const widened = version.getOverlappingFiles(level, minimum, maximum);
        const nextSize = totalFileSize(widened) + totalFileSize(outputFiles);
        if (widened.length === inputFiles.length
          || nextSize > this.maxCompactionBytes) {
          break;
        }
        inputFiles = widened;
        const range = combinedRange(inputFiles);
        minimum = range.minKey;
        maximum = range.maxKey;
        outputFiles = version.getOverlappingFiles(outputLevel, minimum, maximum);
      }
    }

    const grandparents = outputLevel + 1 < this.numLevels
      ? version.getOverlappingFiles(outputLevel + 1, minimum, maximum)
      : [];
    const grandparentBytes = totalFileSize(grandparents);
    const bottomMoveNeedsRewrite = outputLevel === this.numLevels - 1
      && (inputFiles[0].entryCount > 1 || inputFiles[0].tombstoneCount > 0);
    const trivialMove = inputFiles.length === 1 && outputFiles.length === 0
      && grandparentBytes <= this.policy.maxGrandparentOverlapBytes
      && !bottomMoveNeedsRewrite;
    const inputs = [inputFiles, outputFiles];
    return {
      version,
      level,
      inputLevel: level,
      outputLevel,
      score: scores[level],
      scores,
      minKey: Buffer.from(minimum),
      maxKey: Buffer.from(maximum),
      inputs,
      inputFiles,
      levelFiles: inputFiles,
      sourceFiles: inputFiles,
      outputFiles,
      outputLevelFiles: outputFiles,
      grandparents,
      grandparentBytes,
      inputBytes: totalFileSize(inputFiles) + totalFileSize(outputFiles),
      trivialMove,
    };
  }

  /** @param {object} job @param {object} options */
  _resolveOldestSnapshot(job, options) {
    let value = options.oldestSnapshotSeq ?? job.oldestSnapshotSeq;
    if (value === undefined && this._snapshotRegistry !== null) {
      value = typeof this._snapshotRegistry.oldestActiveSnapshot === 'function'
        ? this._snapshotRegistry.oldestActiveSnapshot()
        : this._snapshotRegistry.oldestSnapshotSeq;
    }
    if (value === undefined) {
      value = typeof this._oldestSnapshotSeq === 'function'
        ? this._oldestSnapshotSeq()
        : this._oldestSnapshotSeq;
    }
    value ??= MAX_SAFE_INTEGER;
    if (value === null) {
      value = MAX_SAFE_INTEGER;
    }
    assertNonNegativeInteger(value, 'oldestSnapshotSeq');
    return value;
  }

  /** @param {object} version @param {number} outputLevel @param {Buffer} userKey */
  _hasHigherLevelOverlap(version, outputLevel, userKey) {
    for (let level = outputLevel + 1; level < this.numLevels; level += 1) {
      if (version.getOverlappingFiles(level, userKey, userKey).length > 0) {
        return true;
      }
    }
    return false;
  }

  /** @param {object} job @param {{ oldestSnapshotSeq?: number } | number} [options] */
  runCompaction(job, options = {}) {
    assertOptions(job, 'compaction job');
    if (typeof options === 'number') {
      options = { oldestSnapshotSeq: options };
    }
    assertOptions(options, 'runCompaction options');
    const operation = this._queue.then(() => this._runCompaction(job, options));
    this._queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  /** @param {object} job @param {object} options */
  async _runCompaction(job, options) {
    if (!(this.versionSet instanceof VersionSet)) {
      throw new TypeError('runCompaction requires a VersionSet');
    }
    const started = performance.now();
    let version = null;
    let persisted = false;
    let completed = false;
    const outputPaths = [];
    try {
      const forwardCompaction = job.outputLevel === job.level + 1
        && job.outputLevel < this.numLevels;
      const bottommostCompaction = job.level === this.numLevels - 1
        && job.outputLevel === job.level;
      if (!Array.isArray(job.inputFiles) || !Array.isArray(job.outputFiles)
        || job.inputFiles.length === 0 || !Number.isSafeInteger(job.level)
        || job.level < 0 || (!forwardCompaction && !bottommostCompaction)) {
        throw new TypeError('Invalid compaction job inputs or levels');
      }
      version = job.version ?? this.versionSet.current;
      if (version === null || typeof version.ref !== 'function') {
        throw new TypeError('Compaction job must reference its base Version');
      }
      if (job.versionReferenced !== true) version.ref();
      const oldestSnapshotSeq = this._resolveOldestSnapshot(job, options);
      let result;
      if (job.trivialMove) {
        if (job.inputFiles.length !== 1 || job.outputFiles.length !== 0) {
          throw new Error('A trivial move must have one input and no overlapping output');
        }
        const source = job.inputFiles[0];
        const edit = new VersionEdit({
          deleteFiles: [{ level: job.level, fileNumber: source.fileNumber }],
          addFiles: [fileForLevel(source, job.outputLevel)],
          compactPointers: [{ level: job.level, key: source.maxKey }],
          nextFileNumber: this.versionSet.nextFileNumber,
        });
        await this.versionSet.logAndApply(edit);
        persisted = true;
        this._metrics.trivialMoves += 1;
        result = {
          job,
          trivialMove: true,
          fileNumbers: [source.fileNumber],
          outputFiles: [fileForLevel(source, job.outputLevel)],
          metadata: [],
          edit,
          bytesRead: 0,
          bytesWritten: 0,
          tombstonesDropped: 0,
          versionsDropped: 0,
        };
      } else {
        result = await this._rewriteCompaction(job, oldestSnapshotSeq, outputPaths);
        persisted = true;
      }
      completed = true;
      this._metrics.compactionsCompleted += 1;
      this._metrics.bytesRead += result.bytesRead;
      this._metrics.bytesWritten += result.bytesWritten;
      this._metrics.tombstonesDropped += result.tombstonesDropped;
      this._metrics.versionsDropped += result.versionsDropped;
      version.unref();
      version = null;
      result.deletedFiles = await this.versionSet.deleteObsoleteFiles();
      result.durationMs = performance.now() - started;
      result.metrics = {
        ...this.metrics,
        durationMs: this._metrics.durationMs + result.durationMs,
        lastCompactionDurationMs: result.durationMs,
      };
      return result;
    } catch (error) {
      if (!persisted) {
        await Promise.all(outputPaths.map((path) => fs.rm(path, { force: true }).catch(() => undefined)));
      }
      this._metrics.failures += 1;
      throw error;
    } finally {
      if (version !== null) {
        version.unref();
      }
      const elapsed = performance.now() - started;
      this._metrics.lastCompactionDurationMs = elapsed;
      if (completed) {
        this._metrics.durationMs += elapsed;
      }
    }
  }

  /** @param {object} job @param {number} oldestSnapshotSeq @param {string[]} outputPaths */
  async _rewriteCompaction(job, oldestSnapshotSeq, outputPaths) {
    await fs.mkdir(this.versionSet.directory, { recursive: true });
    const inputFiles = [...job.inputFiles, ...job.outputFiles];
    const bytesRead = totalFileSize(inputFiles);
    const readers = [];
    let merge = null;
    let nextFileNumber = this.versionSet.nextFileNumber;
    const addedFiles = [];
    const metadataList = [];
    let tombstonesDropped = 0;
    let versionsDropped = 0;
    let builder = null;
    let builderPath = null;
    let builderNumber = null;
    let outputMinKey = null;
    let outputMaxKey = null;
    let sizeBoundaryReached = false;
    let currentUserKey = null;
    let keptVisibleAtOldest = false;
    let grandparentBytes = 0;
    const outputGrandparents = new Set();
    const targetBytes = this.targetFileSize(job.outputLevel);

    const finishOutput = async () => {
      if (builder === null || builder.entryCount === 0) {
        return;
      }
      outputPaths.push(builderPath);
      const metadata = await builder.finish();
      if (this._verifyChecksums) {
        const reader = await SSTableReader.open(builderPath);
        try {
          await reader.verifyChecksum();
        } finally {
          await reader.close();
        }
      }
      const file = {
        level: job.outputLevel,
        fileNumber: builderNumber,
        fileSize: metadata.fileSize,
        minKey: Buffer.from(outputMinKey),
        maxKey: Buffer.from(outputMaxKey),
        minSeq: metadata.minSeq,
        maxSeq: metadata.maxSeq,
        entryCount: metadata.entryCount,
        tombstoneCount: metadata.tombstoneCount,
      };
      addedFiles.push(file);
      metadataList.push(metadata);
      nextFileNumber += 1;
      builder = null;
      builderPath = null;
      builderNumber = null;
      outputMinKey = null;
      outputMaxKey = null;
      sizeBoundaryReached = false;
      grandparentBytes = 0;
      outputGrandparents.clear();
    };

    try {
      const baseVersion = job.version ?? this.versionSet.current;
      for (const file of inputFiles) {
        readers.push(await baseVersion.reader(file, this.blockCache));
      }
      merge = new MergeIterator(readers);
      for await (const [internalKey, value] of merge) {
        const decoded = readInternalKeyTag(internalKey);
        if (currentUserKey === null || compareInternalUserKey(internalKey, currentUserKey) !== 0) {
          if (builder !== null && currentUserKey !== null) {
            const newGrandparents = job.grandparents.filter((file) => (
              !outputGrandparents.has(file.fileNumber)
              && compareKeys(file.maxKey, currentUserKey) >= 0
              && compareKeys(file.minKey, currentUserKey) <= 0
            ));
            const additionalBytes = totalFileSize(newGrandparents);
            if (sizeBoundaryReached || grandparentBytes > this.policy.maxGrandparentOverlapBytes
              || grandparentBytes + additionalBytes > this.policy.maxGrandparentOverlapBytes) {
              await finishOutput();
            }
          }
          currentUserKey = internalKeyUserKey(internalKey);
          keptVisibleAtOldest = false;
          if (builder !== null) {
            for (const file of job.grandparents) {
              if (!outputGrandparents.has(file.fileNumber)
                && compareKeys(file.maxKey, currentUserKey) >= 0
                && compareKeys(file.minKey, currentUserKey) <= 0) {
                outputGrandparents.add(file.fileNumber);
                grandparentBytes += file.fileSize;
              }
            }
          }
        }

        let keep = true;
        if (decoded.seq > oldestSnapshotSeq) {
          keep = true;
        } else if (!keptVisibleAtOldest) {
          keptVisibleAtOldest = true;
          if (decoded.type === DELETE && decoded.seq < oldestSnapshotSeq
            && !this._hasHigherLevelOverlap(job.version ?? this.versionSet.current,
              job.outputLevel, currentUserKey)) {
            keep = false;
          }
        } else {
          keep = false;
        }

        if (!keep) {
          if (decoded.type === DELETE) {
            tombstonesDropped += 1;
          } else {
            versionsDropped += 1;
          }
          continue;
        }
        if (builder === null) {
          builderNumber = nextFileNumber;
          builderPath = join(this.versionSet.directory, sstableFileName(builderNumber));
          builder = new SSTableBuilder(builderPath, {
            ...this._builderOptions,
            level: job.outputLevel,
          });
          for (const file of job.grandparents) {
            if (!outputGrandparents.has(file.fileNumber)
              && compareKeys(file.maxKey, currentUserKey) >= 0
              && compareKeys(file.minKey, currentUserKey) <= 0) {
              outputGrandparents.add(file.fileNumber);
              grandparentBytes += file.fileSize;
            }
          }
        }
        builder.add(internalKey, value);
        outputMinKey ??= Buffer.from(currentUserKey);
        outputMaxKey = Buffer.from(currentUserKey);
        if (builder.estimatedSize >= targetBytes) {
          sizeBoundaryReached = true;
        }
      }
      await finishOutput();

      const edit = new VersionEdit({
        deleteFiles: inputFiles.map((file) => ({
          level: file.level,
          fileNumber: file.fileNumber,
        })),
        addFiles: addedFiles,
        lastSequence: this.versionSet.lastSequence,
        nextFileNumber,
        compactPointers: [{ level: job.level, key: job.maxKey }],
      });
      await this.versionSet.logAndApply(edit);
      return {
        job,
        trivialMove: false,
        fileNumbers: addedFiles.map((file) => file.fileNumber),
        outputFiles: addedFiles,
        metadata: metadataList,
        edit,
        bytesRead,
        bytesWritten: totalFileSize(addedFiles),
        tombstonesDropped,
        versionsDropped,
      };
    } finally {
      if (merge !== null) {
        await merge.return().catch(() => undefined);
      }
    }
  }

  /** @param {object} version */
  _pickBottommostCompaction(version) {
    const level = this.numLevels - 1;
    const inputFiles = [...version.getFiles(level)];
    if (inputFiles.length === 0) {
      return null;
    }
    const range = combinedRange(inputFiles);
    const scores = this.compactionScores(version);
    return {
      version,
      level,
      inputLevel: level,
      outputLevel: level,
      score: 1,
      scores,
      ...range,
      inputs: [inputFiles, []],
      inputFiles,
      levelFiles: inputFiles,
      sourceFiles: inputFiles,
      outputFiles: [],
      outputLevelFiles: [],
      grandparents: [],
      grandparentBytes: 0,
      inputBytes: totalFileSize(inputFiles),
      trivialMove: false,
    };
  }

  /**
   * Runs one pending compaction, or drains all levels and rewrites L6 with full: true.
   * The final bottommost pass collects versions retained by an earlier snapshot.
   *
   * @param {{ full?: boolean, oldestSnapshotSeq?: number, maxCompactions?: number }} [options]
   */
  async compact(options = {}) {
    assertOptions(options, 'compact options');
    const { full = false, maxCompactions = MAX_SAFE_INTEGER } = options;
    if (typeof full !== 'boolean') {
      throw new TypeError('full must be a boolean');
    }
    assertPositiveInteger(maxCompactions, 'maxCompactions');
    const results = [];
    while (results.length < maxCompactions) {
      const version = this.versionSet.acquire();
      let job;
      try {
        job = this.pickCompaction(version);
      } catch (error) {
        version.unref();
        throw error;
      }
      if (job === null) {
        version.unref();
        break;
      }
      job.versionReferenced = true;
      results.push(await this.runCompaction(job, options));
      if (!full) {
        break;
      }
    }
    if (full && results.length < maxCompactions) {
      const version = this.versionSet.acquire();
      let job;
      try {
        job = this._pickBottommostCompaction(version);
      } catch (error) {
        version.unref();
        throw error;
      }
      if (job === null) {
        version.unref();
      } else {
        job.versionReferenced = true;
        results.push(await this.runCompaction(job, options));
      }
    }
    return results;
  }

  compactAll(options = {}) { return this.compact({ ...options, full: true }); }

  async idle() { await this._queue; }
}

export const Compaction = CompactionEngine;
export const LeveledCompaction = CompactionEngine;
export default CompactionEngine;
