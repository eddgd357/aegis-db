import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CompactionEngine,
  DEFAULT_COMPACTION_OPTIONS,
  MergeIterator,
} from '../src/storage/compaction.mjs';
import { VersionEdit } from '../src/storage/manifest.mjs';
import { MemTable } from '../src/storage/memtable.mjs';
import { VersionSet, sstableFileName } from '../src/storage/versionset.mjs';
import {
  DELETE,
  PUT,
  SSTableBuilder,
  SSTableReader,
  compareInternalKeys,
  decodeInternalKey,
  encodeInternalKey,
} from '../src/storage/sstable.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-compaction-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {import('node:test').TestContext} t @param {object} [options] */
async function openVersions(t, options = {}) {
  const directory = await temporaryDirectory(t);
  const versions = await VersionSet.open(directory, { syncOnWrite: false });
  t.after(() => versions.close());
  return { directory, versions, ...options };
}

/** @param {number} seed */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value >>> 7, value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

async function collect(iterator) {
  const entries = [];
  for await (const entry of iterator) {
    entries.push(entry);
  }
  return entries;
}

/**
 * @param {VersionSet} versions
 * @param {Array<{ key: string | Buffer, seq: number, type?: number, value?: string | Buffer }>} entries
 * @param {number} [level]
 */
async function writeTable(versions, entries, level = 0) {
  const sorted = entries.map((entry) => ({
    ...entry,
    internalKey: encodeInternalKey(entry.key, entry.seq, entry.type ?? PUT),
    value: Buffer.from(entry.value ?? ''),
  })).sort((left, right) => compareInternalKeys(left.internalKey, right.internalKey));
  const fileNumber = versions.nextFileNumber;
  const path = join(versions.directory, sstableFileName(fileNumber));
  const builder = new SSTableBuilder(path, {
    internalKeys: true,
    level,
    compression: 'none',
    blockSize: 256,
    restartInterval: 4,
  });
  for (const entry of sorted) {
    builder.add(entry.internalKey, entry.value);
  }
  const metadata = await builder.finish();
  const file = {
    level,
    fileNumber,
    fileSize: metadata.fileSize,
    minKey: decodeInternalKey(sorted[0].internalKey).userKey,
    maxKey: decodeInternalKey(sorted.at(-1).internalKey).userKey,
    minSeq: metadata.minSeq,
    maxSeq: metadata.maxSeq,
    entryCount: metadata.entryCount,
    tombstoneCount: metadata.tombstoneCount,
  };
  await versions.logAndApply(new VersionEdit({
    addFiles: [file],
    lastSequence: metadata.maxSeq,
    nextFileNumber: fileNumber + 1,
  }));
  return { file, path, metadata };
}

/** @param {VersionSet} versions @param {object[]} files */
async function addFileMetadata(versions, files) {
  const normalized = files.map((file) => ({
    fileSize: 100,
    minSeq: 0,
    maxSeq: 0,
    entryCount: 1,
    tombstoneCount: 0,
    ...file,
    minKey: Buffer.from(file.minKey),
    maxKey: Buffer.from(file.maxKey),
  }));
  await versions.logAndApply(new VersionEdit({
    addFiles: normalized,
    nextFileNumber: Math.max(...normalized.map((file) => file.fileNumber)) + 1,
  }));
}

/** @param {VersionSet} versions */
async function verifyCurrentTables(versions) {
  for (let level = 0; level < 7; level += 1) {
    for (const file of versions.current.getFiles(level)) {
      const reader = await SSTableReader.open(versions.current.filePath(file));
      try {
        assert.equal(await reader.verifyChecksum(), true);
      } finally {
        await reader.close();
      }
    }
  }
}

/** @param {VersionSet} versions */
async function allInternalEntries(versions) {
  const entries = [];
  for (let level = 0; level < 7; level += 1) {
    for (const file of versions.current.getFiles(level)) {
      const reader = await SSTableReader.open(versions.current.filePath(file));
      try {
        entries.push(...await collect(reader));
      } finally {
        await reader.close();
      }
    }
  }
  return entries.sort((left, right) => compareInternalKeys(left[0], right[0]));
}

/** @param {string} directory @param {VersionSet} versions */
async function assertNoOrphanTables(directory, versions) {
  const expected = versions.current.levels.flat().map((file) => sstableFileName(file.fileNumber)).sort();
  const actual = (await fs.readdir(directory)).filter((name) => name.endsWith('.sst')).sort();
  assert.deepEqual(actual, expected);
}

test('MergeIterator performs a stable min-heap merge across SSTables and MemTables with exact-key deduplication', async (t) => {
  const { versions } = await openVersions(t);
  const first = await writeTable(versions, [
    { key: 'alpha', seq: 7, value: 'alpha-seven-first' },
    { key: 'alpha', seq: 5, value: 'alpha-five' },
    { key: 'beta', seq: 4, type: DELETE },
    { key: 'delta', seq: 2, value: 'delta-two' },
  ]);
  const second = await writeTable(versions, [
    { key: 'alpha', seq: 7, value: 'duplicate-must-lose' },
    { key: 'alpha', seq: 6, value: 'alpha-six' },
    { key: 'charlie', seq: 3, value: 'charlie-from-sstable' },
  ]);
  const memtable = new MemTable();
  memtable.put(7, 'alpha', 'duplicate-from-memtable');
  memtable.put(5, 'beta', 'beta-five');
  memtable.put(3, 'charlie', 'charlie-from-memtable');

  const readers = [
    await SSTableReader.open(first.path),
    await SSTableReader.open(second.path),
  ];
  t.after(() => Promise.all(readers.map((reader) => reader.close())));
  const merged = await collect(new MergeIterator([readers[0], memtable, readers[1]]));
  assert.deepEqual(merged.map(([key, value]) => {
    const decoded = decodeInternalKey(key);
    return [decoded.userKey.toString(), decoded.seq, decoded.type, value.toString()];
  }), [
    ['alpha', 7, PUT, 'alpha-seven-first'],
    ['alpha', 6, PUT, 'alpha-six'],
    ['alpha', 5, PUT, 'alpha-five'],
    ['beta', 5, PUT, 'beta-five'],
    ['beta', 4, DELETE, ''],
    ['charlie', 3, PUT, 'charlie-from-memtable'],
    ['delta', 2, PUT, 'delta-two'],
  ]);
  for (let index = 1; index < merged.length; index += 1) {
    assert.ok(compareInternalKeys(merged[index - 1][0], merged[index][0]) < 0);
  }
  assert.deepEqual(await collect(new MergeIterator([])), []);
});

test('picker computes scores, prioritizes congested L0, honors compact pointers, and caps expanded inputs', async (t) => {
  const { versions } = await openVersions(t);
  const engine = new CompactionEngine(versions, {
    l0FileTrigger: 2,
    l1MaxBytes: 100,
    levelMultiplier: 10,
    targetFileSizeBase: 256,
    maxCompactionBytes: 350,
  });
  assert.equal(engine.numLevels, DEFAULT_COMPACTION_OPTIONS.numLevels);
  assert.equal(engine.levelMaxBytes(1), 100);
  assert.equal(engine.levelMaxBytes(2), 1000);
  assert.equal(engine.targetFileSize(2), 2560);
  await addFileMetadata(versions, [
    { level: 0, fileNumber: 1, minKey: 'a', maxKey: 'b', fileSize: 50 },
    { level: 0, fileNumber: 2, minKey: 'x', maxKey: 'z', fileSize: 50 },
    { level: 1, fileNumber: 3, minKey: 'm', maxKey: 'm', fileSize: 250 },
  ]);
  const l0Job = engine.pickCompaction();
  assert.equal(l0Job.level, 0, 'L0 wins whenever congested');
  assert.equal(l0Job.score, 1);
  assert.equal(l0Job.inputFiles.length, 2);
  assert.deepEqual(l0Job.scores.slice(0, 3), [1, 2.5, 0]);

  await versions.logAndApply(new VersionEdit({
    deleteFiles: [
      { level: 0, fileNumber: 1 },
      { level: 0, fileNumber: 2 },
      { level: 1, fileNumber: 3 },
    ],
    addFiles: [
      { level: 1, fileNumber: 4, fileSize: 150, minKey: 'a', maxKey: 'a', minSeq: 1, maxSeq: 1, entryCount: 1, tombstoneCount: 0 },
      { level: 1, fileNumber: 5, fileSize: 150, minKey: 'c', maxKey: 'c', minSeq: 1, maxSeq: 1, entryCount: 1, tombstoneCount: 0 },
      { level: 1, fileNumber: 6, fileSize: 150, minKey: 'e', maxKey: 'e', minSeq: 1, maxSeq: 1, entryCount: 1, tombstoneCount: 0 },
    ],
    compactPointers: [{ level: 1, key: 'c' }],
  }));
  const roundRobin = engine.pickCompaction();
  assert.equal(roundRobin.level, 1);
  assert.equal(roundRobin.inputFiles[0].fileNumber, 6);
  assert.ok(roundRobin.inputBytes <= 350);
  await versions.logAndApply(new VersionEdit({ compactPointers: [{ level: 1, key: 'z' }] }));
  assert.equal(engine.pickCompaction().inputFiles[0].fileNumber, 4, 'pointer wraps to the first file');
});

test('trivial moves reuse the same SSTable bytes and advance through levels without rewrite metrics', async (t) => {
  const { directory, versions } = await openVersions(t);
  const engine = new CompactionEngine(versions, {
    l0FileTrigger: 1,
    l1MaxBytes: 1,
    targetFileSizeBase: 512,
    maxGrandparentOverlapBytes: 4096,
  });
  const original = await writeTable(versions, [{ key: 'alpha', seq: 1, value: 'one' }]);
  const originalBytes = await fs.readFile(original.path);
  const firstJob = engine.pickCompaction();
  assert.equal(firstJob.trivialMove, true);
  const first = await engine.runCompaction(firstJob);
  assert.equal(first.trivialMove, true);
  assert.equal(first.bytesRead, 0);
  assert.equal(first.bytesWritten, 0);
  assert.equal(first.fileNumbers[0], original.file.fileNumber);
  assert.deepEqual(await fs.readFile(original.path), originalBytes);
  assert.equal(versions.current.getFiles(1)[0].fileNumber, original.file.fileNumber);
  assert.equal(versions.current.getCompactPointer(0).toString(), 'alpha');

  await writeTable(versions, [{ key: 'zeta', seq: 2, value: 'two' }]);
  await engine.runCompaction(engine.pickCompaction());
  const second = await engine.runCompaction(engine.pickCompaction());
  assert.equal(second.job.level, 1);
  assert.equal(second.trivialMove, true);
  assert.equal(second.bytesWritten, 0);
  assert.equal(engine.metrics.trivialMoves, 3);
  assert.equal(engine.metrics.compactionsCompleted, 3);
  assert.equal(engine.metrics.bytesRead, 0);
  assert.equal(engine.metrics.bytesWritten, 0);
  await verifyCurrentTables(versions);
  await assertNoOrphanTables(directory, versions);
});

test('L0 compaction preserves snapshot-visible overwritten/deleted values and collects them at the bottom level', async (t) => {
  const { directory, versions } = await openVersions(t);
  const engine = new CompactionEngine(versions, {
    l0FileTrigger: 1,
    l1MaxBytes: 1,
    levelMultiplier: 2,
    targetFileSizeBase: 512,
    maxGrandparentOverlapBytes: 4096,
  });
  await writeTable(versions, [
    { key: 'alpha', seq: 1, value: 'one' },
    { key: 'beta', seq: 2, value: 'two' },
    { key: 'gamma', seq: 4, value: 'four' },
  ]);
  await writeTable(versions, [
    { key: 'alpha', seq: 5, value: 'five' },
    { key: 'beta', seq: 5, type: DELETE },
    { key: 'alpha', seq: 7, type: DELETE },
    { key: 'beta', seq: 8, value: 'eight' },
  ]);
  const first = await engine.runCompaction(engine.pickCompaction(), { oldestSnapshotSeq: 5 });
  assert.equal(first.job.level, 0);
  assert.equal(first.trivialMove, false);
  assert.ok(first.bytesRead > 0);
  assert.ok(first.bytesWritten > 0);
  assert.equal(first.versionsDropped, 2);
  assert.deepEqual(await versions.get('alpha', { snapshotSeq: 5 }), Buffer.from('five'));
  assert.equal(await versions.get('beta', { snapshotSeq: 5 }), null);
  assert.equal(await versions.get('alpha'), null);
  assert.deepEqual(await versions.get('beta'), Buffer.from('eight'));
  assert.deepEqual(await versions.get('gamma'), Buffer.from('four'));
  assert.ok(first.outputFiles.reduce((sum, file) => sum + file.tombstoneCount, 0) >= 2,
    'snapshot-visible tombstones remain');

  const withSnapshot = await engine.compact({ full: true, oldestSnapshotSeq: 5 });
  assert.deepEqual(await versions.get('alpha', { snapshotSeq: 5 }), Buffer.from('five'));
  assert.equal(await versions.get('beta', { snapshotSeq: 5 }), null);
  assert.ok((await allInternalEntries(versions)).some(([key]) => {
    const decoded = decodeInternalKey(key);
    return decoded.userKey.toString() === 'alpha' && decoded.seq === 5;
  }), 'the snapshot-visible version survives all the way to L6');

  const drained = await engine.compact({ full: true });
  const allRuns = [...withSnapshot, ...drained];
  assert.ok(allRuns.some((result) => result.job.outputLevel === 2));
  assert.ok(allRuns.some((result) => result.job.outputLevel === 3));
  assert.ok(drained.some((result) => result.job.level === 6 && result.job.outputLevel === 6));
  assert.equal(await versions.get('alpha'), null);
  assert.deepEqual(await versions.get('beta'), Buffer.from('eight'));
  const remaining = await allInternalEntries(versions);
  assert.deepEqual(remaining.map(([key]) => {
    const decoded = decodeInternalKey(key);
    return [decoded.userKey.toString(), decoded.seq, decoded.type];
  }), [
    ['beta', 8, PUT],
    ['gamma', 4, PUT],
  ]);
  assert.ok(engine.metrics.tombstonesDropped >= 2);
  assert.ok(engine.metrics.versionsDropped >= 2);
  await verifyCurrentTables(versions);
  await assertNoOrphanTables(directory, versions);
});

test('higher-level overlap prevents premature tombstone collection', async (t) => {
  const { versions } = await openVersions(t);
  const engine = new CompactionEngine(versions, {
    l0FileTrigger: 1,
    l1MaxBytes: 100_000,
    targetFileSizeBase: 512,
    maxGrandparentOverlapBytes: 1,
  });
  await writeTable(versions, [{ key: 'key', seq: 1, value: 'older-at-l2' }], 2);
  await writeTable(versions, [{ key: 'key', seq: 5, type: DELETE }]);
  const result = await engine.runCompaction(engine.pickCompaction());
  assert.equal(result.trivialMove, false);
  assert.equal(result.tombstonesDropped, 0);
  assert.equal(result.outputFiles[0].tombstoneCount, 1);
  assert.deepEqual(await versions.get('key', { snapshotSeq: 1 }), Buffer.from('older-at-l2'));
  assert.equal(await versions.get('key'), null);
});

test('output tables split at size and grandparent boundaries without splitting a user key history', async (t) => {
  const { versions } = await openVersions(t);
  const engine = new CompactionEngine(versions, {
    l0FileTrigger: 1,
    l1MaxBytes: 1024 * 1024,
    targetFileSizeBase: 300,
    maxGrandparentOverlapBytes: 1,
    verifyChecksums: true,
  });
  await writeTable(versions, Array.from({ length: 12 }, (_, index) => ({
    key: `key-${String(index).padStart(2, '0')}`,
    seq: 1,
    value: 'x',
  })), 2);
  await writeTable(versions, Array.from({ length: 12 }, (_, index) => ({
    key: `key-${String(index).padStart(2, '0')}`,
    seq: 5,
    value: `value-${index}-${'y'.repeat(40)}`,
  })));
  const job = engine.pickCompaction();
  assert.ok(job.grandparents.length > 0);
  const result = await engine.runCompaction(job);
  assert.ok(result.outputFiles.length > 1);
  for (let index = 1; index < result.outputFiles.length; index += 1) {
    assert.ok(compareInternalKeys(
      encodeInternalKey(result.outputFiles[index - 1].maxKey, 0),
      encodeInternalKey(result.outputFiles[index].minKey, 0),
    ) < 0);
  }
  assert.equal(result.outputFiles.length, 12);
  assert.ok(result.outputFiles.every((file) => file.entryCount === 1));
  assert.equal(result.versionsDropped, 0);
  await verifyCurrentTables(versions);
});

test('failed manifest commit removes new outputs and preserves the published Version', async (t) => {
  const { directory, versions } = await openVersions(t);
  const engine = new CompactionEngine(versions, { l0FileTrigger: 1 });
  const first = await writeTable(versions, [{ key: 'a', seq: 1, value: 'one' }]);
  const second = await writeTable(versions, [{ key: 'b', seq: 2, value: 'two' }]);
  const published = versions.current;
  const originalLogAndApply = versions.logAndApply.bind(versions);
  versions.logAndApply = async () => { throw new Error('simulated manifest failure'); };
  await assert.rejects(engine.runCompaction(engine.pickCompaction()), /simulated manifest failure/);
  assert.equal(versions.current, published);
  assert.equal(versions.totalFiles(), 2);
  assert.equal(await fs.stat(first.path).then(() => true), true);
  assert.equal(await fs.stat(second.path).then(() => true), true);
  assert.deepEqual((await fs.readdir(directory)).filter((name) => name.endsWith('.sst')).sort(), [
    sstableFileName(first.file.fileNumber),
    sstableFileName(second.file.fileNumber),
  ]);
  assert.equal(engine.metrics.failures, 1);
  versions.logAndApply = originalLogAndApply;
  await engine.runCompaction(engine.pickCompaction());
  assert.equal(versions.totalFiles(), 1);
  await assertNoOrphanTables(directory, versions);
});

test('Version refcounts protect old inputs until readers unref, then cleanup leaves zero orphans', async (t) => {
  const { directory, versions } = await openVersions(t);
  const engine = new CompactionEngine(versions, { l0FileTrigger: 1 });
  const first = await writeTable(versions, [{ key: 'key', seq: 1, value: 'old' }]);
  await writeTable(versions, [{ key: 'key', seq: 2, value: 'new' }]);
  const held = versions.acquire();
  await engine.runCompaction(engine.pickCompaction());
  assert.deepEqual(await held.get('key', { snapshotSeq: 1 }), Buffer.from('old'));
  assert.equal(await fs.stat(first.path).then(() => true), true, 'held Version protects the old input');
  held.unref();
  await versions.deleteObsoleteFiles();
  assert.equal(await fs.stat(first.path).then(() => true, () => false), false);
  assert.deepEqual(await versions.get('key'), Buffer.from('new'));
  await assertNoOrphanTables(directory, versions);
});

test('seeded differential workload matches a reference Map through thousands of writes and L0-L6 compactions', async (t) => {
  const { directory, versions } = await openVersions(t);
  const engine = new CompactionEngine(versions, {
    l0FileTrigger: 3,
    l1MaxBytes: 256,
    levelMultiplier: 4,
    targetFileSizeBase: 512,
    maxCompactionBytes: 128 * 1024,
    maxGrandparentOverlapBytes: 2048,
    verifyChecksums: true,
  });
  const random = mulberry32(0x04c04ac7);
  const reference = new Map();
  const outputLevels = new Set();
  let sequence = 0;
  let batch = [];

  const flushBatch = async () => {
    if (batch.length === 0) {
      return;
    }
    const written = await writeTable(versions, batch);
    engine.recordFlush(written.metadata.fileSize);
    batch = [];
  };
  const compactAll = async () => {
    const results = await engine.compact({ full: true });
    for (const result of results) {
      outputLevels.add(result.job.outputLevel);
    }
  };

  for (let operation = 0; operation < 2500; operation += 1) {
    sequence += 1;
    const key = `key-${String(Math.floor(random() * 180)).padStart(3, '0')}`;
    if (random() < 0.3) {
      batch.push({ key, seq: sequence, type: DELETE });
      reference.delete(key);
    } else {
      const value = `value-${sequence}-${'v'.repeat(Math.floor(random() * 35))}`;
      batch.push({ key, seq: sequence, value });
      reference.set(key, value);
    }
    if (batch.length === 35) {
      await flushBatch();
    }
    if (operation % 140 === 139) {
      await flushBatch();
      await compactAll();
    }
    if (operation % 173 === 0) {
      await flushBatch();
      for (const [expectedKey, expectedValue] of [...reference].slice(0, 4)) {
        assert.deepEqual(await versions.get(expectedKey), Buffer.from(expectedValue),
          `${expectedKey} at operation ${operation}`);
      }
    }
  }
  await flushBatch();
  await compactAll();
  assert.ok(outputLevels.has(1));
  assert.ok(outputLevels.has(2));
  assert.ok(outputLevels.has(3));

  const expected = [...reference].sort(([left], [right]) => left.localeCompare(right));
  const actual = await collect(versions.range());
  assert.equal(actual.length, expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    assert.deepEqual(actual[index], [Buffer.from(expected[index][0]), Buffer.from(expected[index][1])]);
  }
  for (let index = 0; index < 180; index += 1) {
    const key = `key-${String(index).padStart(3, '0')}`;
    const expectedValue = reference.get(key);
    assert.deepEqual(await versions.get(key), expectedValue === undefined ? null : Buffer.from(expectedValue), key);
  }

  const metrics = engine.metrics;
  assert.ok(metrics.compactionsCompleted > 0);
  assert.ok(metrics.bytesRead > 0);
  assert.ok(metrics.bytesWritten > 0);
  assert.ok(metrics.logicalBytesFlushed > 0);
  assert.equal(metrics.writeAmplification, metrics.bytesWritten / metrics.logicalBytesFlushed);
  assert.ok(metrics.durationMs >= 0);
  assert.ok(metrics.lastCompactionDurationMs >= 0);
  await verifyCurrentTables(versions);
  await assertNoOrphanTables(directory, versions);

  await versions.close();
  const recovered = await VersionSet.open(directory, { syncOnWrite: false });
  t.after(() => recovered.close());
  assert.deepEqual(await collect(recovered.range()), actual);
  await assertNoOrphanTables(directory, recovered);
});
