import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemTable, MemTableManager } from '../src/storage/memtable.mjs';
import {
  ManifestLog,
  VersionEdit,
  manifestFileName,
  writeCurrentAtomic,
} from '../src/storage/manifest.mjs';
import {
  VersionSet,
  sstableFileName,
} from '../src/storage/versionset.mjs';
import { FlushManager } from '../src/storage/flush.mjs';
import {
  DELETE,
  PUT,
  SSTableBuilder,
  SSTableReader,
  compareInternalKeys,
  encodeInternalKey,
} from '../src/storage/sstable.mjs';
import { WALReader, WALWriter } from '../src/storage/wal.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-memtable-manifest-'));
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

/** @param {number} number @param {string} key @param {object} [overrides] */
function fileMetadata(number, key, overrides = {}) {
  return {
    level: 0,
    fileNumber: number,
    fileSize: 100 + number,
    minKey: Buffer.from(key),
    maxKey: Buffer.from(key),
    minSeq: number,
    maxSeq: number,
    entryCount: 1,
    tombstoneCount: 0,
    ...overrides,
  };
}

/** @param {VersionSet} left @param {VersionSet} right */
function assertSameVersionState(left, right) {
  assert.equal(left.lastSequence, right.lastSequence);
  assert.equal(left.nextFileNumber, right.nextFileNumber);
  assert.equal(left.logNumber, right.logNumber);
  assert.equal(left.prevLogNumber, right.prevLogNumber);
  assert.equal(left.totalFiles(), right.totalFiles());
  for (let level = 0; level < 7; level += 1) {
    assert.deepEqual(
      left.current.getFiles(level).map((file) => ({ ...file })),
      right.current.getFiles(level).map((file) => ({ ...file })),
      `level ${level}`,
    );
    assert.equal(left.levelSize(level), right.levelSize(level));
    assert.deepEqual(left.current.getCompactPointer(level), right.current.getCompactPointer(level));
  }
}

/** @param {string} path */
async function pathExists(path) {
  try {
    await fs.stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/** @param {string} path @param {Array<[string, string]>} entries */
async function buildPlainTable(path, entries) {
  const builder = new SSTableBuilder(path, { compression: 'none' });
  for (const [key, value] of entries) {
    builder.add(key, value);
  }
  return builder.finish();
}

async function collect(iterator) {
  const entries = [];
  for await (const entry of iterator) {
    entries.push(entry);
  }
  return entries;
}

test('MemTable internal ordering follows user key ASC, sequence DESC, and type DESC', () => {
  const table = new MemTable({ id: 7, walPath: '000007.wal', writeBufferSize: 1024 });
  table.put(1, 'alpha', 'one');
  table.put(3, 'alpha', 'three');
  table.delete(2, 'alpha');
  table.delete(5, 'alpha');
  table.put(5, 'alpha', 'five');
  table.put(7, 'alpha', 'seven');
  table.put(4, 'beta', 'beta-four');
  table.put(9, Buffer.from([0, 255]), Buffer.from([1, 0, 255]));

  const entries = [...table.entries()];
  assert.deepEqual(entries.slice(1, 8).map((entry) => [entry.key.toString(), entry.seq, entry.type]), [
    ['alpha', 7, 'put'],
    ['alpha', 5, 'put'],
    ['alpha', 5, 'delete'],
    ['alpha', 3, 'put'],
    ['alpha', 2, 'delete'],
    ['alpha', 1, 'put'],
    ['beta', 4, 'put'],
  ]);
  assert.deepEqual(entries[0].key, Buffer.from([0, 255]));
  assert.equal(table.id, 7);
  assert.equal(table.walPath, '000007.wal');
  assert.ok(compareInternalKeys(
    encodeInternalKey('alpha', 5, PUT),
    encodeInternalKey('alpha', 5, DELETE),
  ) < 0);
});

test('MemTable snapshot visibility honors sequence shadowing and tombstones', () => {
  const table = new MemTable();
  table.put(1, 'key', 'one');
  table.put(3, 'key', 'three');
  table.delete(5, 'key');
  table.put(8, 'key', 'eight');
  table.delete(10, 'key');
  table.put(10, 'key', 'ten');

  assert.deepEqual(table.get('key', 0), { found: false });
  assert.deepEqual(table.get('key', 1), {
    found: true, type: 'put', value: Buffer.from('one'), seq: 1,
  });
  assert.deepEqual(table.get('key', 4), {
    found: true, type: 'put', value: Buffer.from('three'), seq: 3,
  });
  assert.deepEqual(table.get('key', 5), {
    found: true, type: 'delete', value: Buffer.alloc(0), seq: 5,
  });
  assert.equal(table.get('key', 7).type, 'delete');
  assert.deepEqual(table.get('key', 9), {
    found: true, type: 'put', value: Buffer.from('eight'), seq: 8,
  });
  assert.equal(table.get('key', 10).type, 'put', 'PUT sorts before DELETE at equal sequence');
  assert.equal(table.get('key', 10).value.toString(), 'ten');
  assert.deepEqual(table.get('missing'), { found: false });
});

test('MemTable ranges, binary inputs, memory thresholds, and immutable lifecycle work', () => {
  const table = new MemTable({ writeBufferSize: 1 });
  const key = Buffer.from('alpha');
  const value = Buffer.from('one');
  table.put(1, key, value);
  key[0] = 0;
  value[0] = 0;
  assert.equal(table.get('alpha').value.toString(), 'one');
  table.put(3, 'alpha', 'three');
  table.put(2, 'beta', 'two');
  table.delete(4, 'gamma');
  table.put(5, 'delta', 'five');

  assert.ok(table.approximateMemoryUsage() > 0);
  assert.equal(table.shouldFlush(), true);
  assert.deepEqual([...table.range('alpha', 'delta')].map((entry) => [entry.key.toString(), entry.seq]), [
    ['alpha', 3], ['alpha', 1], ['beta', 2],
  ]);
  assert.deepEqual([...table.range('alpha', 'delta', { inclusiveEnd: true })].map((entry) => entry.key.toString()), [
    'alpha', 'alpha', 'beta', 'delta',
  ]);
  assert.deepEqual([...table.range('alpha', 'alpha', { inclusiveEnd: true })].map((entry) => entry.seq), [3, 1]);
  assert.deepEqual([...table.range('beta', 'alpha')], []);

  assert.equal(table.ref(), table);
  assert.equal(table.refCount, 2);
  assert.equal(table.unref(), 1);
  table.markImmutable();
  assert.equal(table.immutable, true);
  assert.throws(() => table.put(11, 'x', 'x'), /immutable/i);
  assert.throws(() => table.delete(11, 'x'), /immutable/i);
  assert.equal(table.unref(), 0);
  assert.throws(() => table.unref(), /zero/i);
  assert.throws(() => table.ref(), /unreferenced/i);
});

test('MemTableManager reads active then immutable tables from newest to oldest', () => {
  const manager = new MemTableManager({ id: 1, walPath: '000001.wal' });
  manager.put(1, 'shared', 'oldest');
  manager.put(1, 'old-only', 'old');
  const oldest = manager.makeImmutable({ id: 2, walPath: '000002.wal' });
  manager.put(2, 'shared', 'middle');
  manager.put(2, 'middle-only', 'middle');
  const middle = manager.makeImmutable({ id: 3, walPath: '000003.wal' });
  manager.put(3, 'shared', 'new-immutable');
  manager.delete(3, 'old-only');
  const newest = manager.makeImmutable({ id: 4, walPath: '000004.wal' });
  manager.put(4, 'shared', 'active');
  manager.put(4, 'active-only', 'active');

  assert.equal(manager.get('shared').value.toString(), 'active');
  assert.equal(manager.get('old-only').type, 'delete');
  assert.equal(manager.get('middle-only').value.toString(), 'middle');
  assert.deepEqual(manager.immutables, [oldest, middle, newest]);
  assert.equal(manager.nextImmutable(), oldest);
  assert.equal(manager.active.walPath, '000004.wal');

  manager.active.delete(5, 'shared');
  assert.equal(manager.get('shared').type, 'delete');
  assert.equal(manager.get('shared', 2).value.toString(), 'middle');
  assert.ok(manager.approximateMemoryUsage() >= oldest.approximateMemoryUsage());

  assert.equal(manager.removeImmutable(oldest), true);
  assert.equal(oldest.refCount, 0);
  assert.equal(manager.removeImmutable(oldest), false);
  assert.equal(manager.nextImmutable(), middle);
  assert.equal(manager.get('shared', 2).value.toString(), 'middle');
});

test('VersionEdit serializes every field and preserves binary keys and zero values', () => {
  const edit = new VersionEdit({
    addFiles: [fileMetadata(9, 'a', {
      level: 6,
      minKey: Buffer.from([0, 255, 0]),
      maxKey: Buffer.from([255, 0, 255]),
      minSeq: 0,
      maxSeq: Number.MAX_SAFE_INTEGER,
      entryCount: 0,
      tombstoneCount: 4,
    })],
    deleteFiles: [{ level: 0, fileNumber: 3 }, { level: 4, fileNumber: 8 }],
    lastSequence: Number.MAX_SAFE_INTEGER,
    nextFileNumber: 10,
    logNumber: 0,
    prevLogNumber: 2,
    compactPointers: [{ level: 1, key: Buffer.from([0, 1, 255]) }],
  });
  const serialized = edit.serialize();
  assert.ok(serialized instanceof Buffer);
  const decoded = VersionEdit.deserialize(serialized);
  assert.deepEqual(decoded.toJSON(), edit.toJSON());
  assert.deepEqual(decoded.addFiles[0].minKey, Buffer.from([0, 255, 0]));
  assert.deepEqual(decoded.addFiles[0].maxKey, Buffer.from([255, 0, 255]));
  assert.deepEqual(VersionEdit.decode(edit.encode()).toJSON(), edit.toJSON());
  assert.deepEqual(VersionEdit.deserialize(serialized.toString('utf8')).toJSON(), edit.toJSON());
  assert.deepEqual(new VersionEdit().toJSON(), {});
  assert.throws(() => VersionEdit.deserialize('{bad json'), RangeError);
  assert.throws(() => new VersionEdit({ lastSequence: -1 }), RangeError);
  assert.throws(() => new VersionEdit({ addFiles: [{}] }), RangeError);
});

test('ManifestLog reuses WAL CRC32C framing and truncates a partial tail', async (t) => {
  const directory = await temporaryDirectory(t);
  const manifest = new ManifestLog(directory, { syncOnWrite: true });
  await manifest.open();
  for (let index = 1; index <= 12; index += 1) {
    await manifest.append(new VersionEdit({ lastSequence: index, nextFileNumber: index + 1 }));
  }
  const records = await new WALReader(manifest.path).readAll({ strict: true });
  assert.equal(records.length, 12);
  assert.deepEqual(records[0], new VersionEdit({ lastSequence: 1, nextFileNumber: 2 }).serialize());

  const raw = await fs.readFile(manifest.path);
  await fs.appendFile(manifest.path, raw.subarray(raw.length - 20, raw.length - 7));
  const recovered = await manifest.recover();
  assert.equal(recovered.length, 12);
  assert.equal(recovered.at(-1).lastSequence, 12);
  assert.ok(recovered.diagnostics.reason !== null);
  assert.equal((await fs.stat(manifest.path)).size, raw.length);
  await manifest.append(new VersionEdit({ lastSequence: 13 }));
  assert.equal((await new WALReader(manifest.path).readAll({ strict: true })).length, 13);
  await manifest.close();
});

test('VersionSet persists before publishing and recovers exact state across 35 edits', async (t) => {
  const directory = await temporaryDirectory(t);
  const versions = await VersionSet.open(directory);
  t.after(() => versions.close());
  const originalCurrent = await fs.readFile(join(directory, 'CURRENT'), 'utf8');
  assert.match(originalCurrent, /^MANIFEST-\d{6}\n$/);

  for (let index = 1; index <= 35; index += 1) {
    const level = index % 7;
    const edit = new VersionEdit({
      addFiles: [fileMetadata(index, `key-${String(index).padStart(2, '0')}`, {
        level,
        minKey: `key-${String(index).padStart(2, '0')}`,
        maxKey: `key-${String(index).padStart(2, '0')}-z`,
        maxSeq: index * 2,
        entryCount: index + 10,
        tombstoneCount: index % 3,
      })],
      deleteFiles: index > 5 && index % 4 === 0
        ? [{ level: (index - 4) % 7, fileNumber: index - 4 }]
        : [],
      lastSequence: index * 2,
      nextFileNumber: index + 1,
      logNumber: Math.floor(index / 5),
      prevLogNumber: index % 10 === 0 ? 1 : 0,
      compactPointers: [{ level, key: `pointer-${index}` }],
    });
    const published = await versions.logAndApply(edit);
    assert.equal(versions.current, published);
    assert.equal(versions.lastSequence, index * 2);
  }
  assert.equal(versions.nextFileNumber, 36);
  assert.equal(versions.logNumber, 7);
  assert.equal(versions.totalFiles(), 28);
  assert.equal(versions.current.refCount, 1);
  assert.ok(versions.levelSize(0) > 0);
  assert.equal(versions.getOverlappingFiles(1, 'a', 'z').length > 0, true);
  assert.deepEqual(versions.getOverlappingFiles(0, 'z', 'a'), []);
  await versions.close();

  const reopened = await VersionSet.open(directory);
  t.after(() => reopened.close());
  assertSameVersionState(reopened, versions);
  assert.equal(reopened.current.getCompactPointer(6).toString(), 'pointer-34');

  const previousManifest = reopened.manifest.path;
  const compactedPath = await reopened.compactManifest();
  assert.notEqual(compactedPath, previousManifest);
  assert.equal(await fs.readFile(join(directory, 'CURRENT'), 'utf8'), `${manifestFileName(2)}\n`);
  const names = await fs.readdir(directory);
  assert.deepEqual(names.filter((name) => name.startsWith('MANIFEST-')), [manifestFileName(2)]);
  assert.deepEqual(names.filter((name) => name.includes('.tmp')), []);
  const snapshotRecords = await new WALReader(compactedPath).readAll({ strict: true });
  assert.equal(snapshotRecords.length, 1);
  await reopened.close();

  const afterCompaction = await VersionSet.open(directory);
  t.after(() => afterCompaction.close());
  assertSameVersionState(afterCompaction, reopened);
});

test('CURRENT replacement is atomic and rejects invalid pointers', async (t) => {
  const directory = await temporaryDirectory(t);
  await writeCurrentAtomic(directory, manifestFileName(4));
  assert.equal(await fs.readFile(join(directory, 'CURRENT'), 'utf8'), 'MANIFEST-000004\n');
  await writeCurrentAtomic(directory, manifestFileName(5));
  assert.equal(await fs.readFile(join(directory, 'CURRENT'), 'utf8'), 'MANIFEST-000005\n');
  assert.deepEqual((await fs.readdir(directory)).filter((name) => name.endsWith('.tmp')), []);
  await assert.rejects(writeCurrentAtomic(directory, '../MANIFEST-000006'), TypeError);
  await fs.writeFile(join(directory, 'CURRENT'), 'not-a-manifest\n');
  await assert.rejects(VersionSet.open(directory), /CURRENT/);
});

test('Version refcounts protect live SSTables and orphan files are ignored then collected', async (t) => {
  const directory = await temporaryDirectory(t);
  const firstPath = join(directory, sstableFileName(1));
  const secondPath = join(directory, sstableFileName(2));
  const orphanPath = join(directory, sstableFileName(99));
  const first = await buildPlainTable(firstPath, [['a', 'one']]);
  const second = await buildPlainTable(secondPath, [['b', 'two']]);
  await buildPlainTable(orphanPath, [['orphan', 'ignored']]);

  const versions = await VersionSet.open(directory);
  t.after(() => versions.close());
  await versions.logAndApply(new VersionEdit({
    addFiles: [{ ...first, fileNumber: 1, minKey: Buffer.from('a'), maxKey: Buffer.from('a'), maxSeq: 1 }],
    nextFileNumber: 2,
  }));
  const held = versions.acquire();
  await versions.logAndApply(new VersionEdit({
    deleteFiles: [{ level: 0, fileNumber: 1 }],
    addFiles: [{ ...second, fileNumber: 2, minKey: Buffer.from('b'), maxKey: Buffer.from('b'), maxSeq: 2 }],
    nextFileNumber: 3,
  }));
  assert.equal(held.totalFiles(), 1);
  assert.equal(versions.totalFiles(), 1);
  assert.equal(held.refCount, 1);
  await versions.deleteObsoleteFiles();
  assert.equal(await pathExists(firstPath), true, 'held Version must keep its SSTable');
  assert.equal(await pathExists(orphanPath), false);

  held.unref();
  await versions.deleteObsoleteFiles();
  assert.equal(await pathExists(firstPath), false);
  assert.equal(await pathExists(secondPath), true);
  assert.throws(() => held.unref(), /zero/i);
  await versions.close();

  const recovered = await VersionSet.open(directory);
  t.after(() => recovered.close());
  assert.equal(recovered.totalFiles(), 1);
  assert.equal(recovered.current.getFiles(0)[0].fileNumber, 2);
});

test('crash recovery ignores orphan SSTables and gracefully removes a partial manifest tail', async (t) => {
  const directory = await temporaryDirectory(t);
  const versions = await VersionSet.open(directory);
  for (let index = 1; index <= 8; index += 1) {
    await versions.logAndApply(new VersionEdit({
      addFiles: [fileMetadata(index, `k${index}`)],
      lastSequence: index,
      nextFileNumber: index + 1,
    }));
  }
  await versions.close();
  const manifestPath = join(directory, await fs.readFile(join(directory, 'CURRENT'), 'utf8').then((name) => name.trim()));
  const validSize = (await fs.stat(manifestPath)).size;
  const raw = await fs.readFile(manifestPath);
  await fs.appendFile(manifestPath, raw.subarray(raw.length - 30, raw.length - 9));
  const orphan = join(directory, '000999.sst');
  await fs.writeFile(orphan, Buffer.from('interrupted flush orphan'));

  const recovered = await VersionSet.open(directory);
  t.after(() => recovered.close());
  assert.equal(recovered.totalFiles(), 8);
  assert.equal(recovered.lastSequence, 8);
  assert.equal(recovered.nextFileNumber, 9);
  assert.equal((await fs.stat(manifestPath)).size, validSize);
  await recovered.deleteObsoleteFiles();
  assert.equal(await pathExists(orphan), false);
});

test('MemTable to L0 flush publishes Bloom/index/meta blocks and supports point and range reads', async (t) => {
  const directory = await temporaryDirectory(t);
  const oldWal = join(directory, '000001.wal');
  const activeWal = join(directory, '000002.wal');
  for (const path of [oldWal, activeWal]) {
    const writer = new WALWriter(path, { syncOnWrite: true });
    await writer.open();
    await writer.append(Buffer.from(`wal:${path}`));
    await writer.close();
  }

  const versions = await VersionSet.open(directory);
  const manager = new MemTableManager({ id: 1, walPath: oldWal });
  manager.put(1, 'alpha', 'one');
  manager.put(3, 'alpha', 'three');
  manager.delete(4, 'alpha');
  manager.put(5, 'alpha', 'five');
  manager.put(2, 'beta', Buffer.from([0, 255, 2]));
  manager.delete(3, 'deleted');
  manager.put(4, 'gamma', 'four');
  manager.makeImmutable({ id: 2, walPath: activeWal });
  manager.put(6, 'active', 'not-yet-flushed');

  const flush = new FlushManager({ memTableManager: manager, versionSet: versions });
  const result = await flush.flush();
  assert.equal(result.fileNumber, 1);
  assert.equal(result.metadata.entryCount, 7);
  assert.equal(result.metadata.tombstoneCount, 2);
  assert.equal(result.metadata.minSeq, 1);
  assert.equal(result.metadata.maxSeq, 5);
  assert.equal(versions.totalFiles(), 1);
  assert.equal(versions.logNumber, 2);
  assert.equal(versions.lastSequence, 5);
  assert.equal(manager.immutables.length, 0);
  assert.equal(await pathExists(oldWal), false);
  assert.equal(await pathExists(activeWal), true);

  const reader = await SSTableReader.open(result.filePath);
  t.after(() => reader.close());
  assert.equal(await reader.verifyChecksum(), true);
  assert.ok(reader.bloomFilter.mightContain('alpha'));
  assert.ok(reader.dataBlockHandles.length > 0);
  assert.equal(reader.metadata.internalKeys, true);
  assert.deepEqual(await reader.get('alpha', { snapshotSeq: 3 }), Buffer.from('three'));
  assert.equal(await reader.get('alpha', { snapshotSeq: 4 }), null);
  assert.deepEqual(await reader.get('alpha', { snapshotSeq: 5 }), Buffer.from('five'));
  assert.deepEqual(await versions.get('alpha'), Buffer.from('five'));
  assert.deepEqual(await versions.get('beta'), Buffer.from([0, 255, 2]));
  assert.equal(await versions.get('deleted'), null);
  assert.equal(await versions.get('active'), null);

  const range = await collect(versions.range('alpha', 'gamma', { inclusiveEnd: true }));
  assert.deepEqual(range, [
    [Buffer.from('alpha'), Buffer.from('five')],
    [Buffer.from('beta'), Buffer.from([0, 255, 2])],
    [Buffer.from('gamma'), Buffer.from('four')],
  ]);
  const historical = await collect(versions.range(undefined, undefined, { snapshotSeq: 3 }));
  assert.deepEqual(historical, [
    [Buffer.from('alpha'), Buffer.from('three')],
    [Buffer.from('beta'), Buffer.from([0, 255, 2])],
  ]);
  assert.deepEqual(flush.metrics, {
    flushesCompleted: 1,
    bytesFlushed: result.metadata.fileSize,
    lastFlushDurationMs: flush.lastFlushDurationMs,
    failures: 0,
  });
  assert.ok(flush.lastFlushDurationMs >= 0);
  await versions.close();

  const recovered = await VersionSet.open(directory);
  t.after(() => recovered.close());
  assert.deepEqual(await recovered.get('alpha'), Buffer.from('five'));
  assert.equal(recovered.logNumber, 2);
});

test('multiple flushes preserve L0 newest-first point-read precedence', async (t) => {
  const directory = await temporaryDirectory(t);
  const versions = await VersionSet.open(directory);
  const manager = new MemTableManager({ id: 1, walPath: '000001.wal' });
  manager.put(1, 'key', 'old');
  manager.put(1, 'a', 'a');
  manager.makeImmutable({ id: 2, walPath: '000002.wal' });
  manager.put(2, 'key', 'new');
  manager.delete(2, 'a');
  manager.put(2, 'z', 'z');
  manager.makeImmutable({ id: 3, walPath: '000003.wal' });
  const flush = new FlushManager(manager, versions, { compression: 'none' });
  const results = await flush.flushAll();
  assert.equal(results.length, 2);
  assert.deepEqual(versions.current.getFiles(0).map((file) => file.fileNumber), [2, 1]);
  assert.equal((await versions.get('key')).toString(), 'new');
  assert.equal(await versions.get('a'), null);
  assert.equal((await versions.get('z')).toString(), 'z');
  assert.deepEqual(await collect(versions.range()), [[Buffer.from('key'), Buffer.from('new')], [Buffer.from('z'), Buffer.from('z')]]);
  assert.equal(flush.flushesCompleted, 2);
  await versions.close();
});

test('flush retries a manifest failure, remains single-flight, and retains failed tables', async (t) => {
  const directory = await temporaryDirectory(t);
  const versions = await VersionSet.open(directory);
  const manager = new MemTableManager({ id: 1, walPath: '000001.wal' });
  manager.put(1, 'key', 'value');
  const table = manager.makeImmutable({ id: 2, walPath: '000002.wal' });
  const flush = new FlushManager({ memTableManager: manager, versionSet: versions, maxRetries: 2 });
  const originalLogAndApply = versions.logAndApply.bind(versions);
  let attempts = 0;
  versions.logAndApply = async (edit) => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error('simulated interrupted manifest append');
    }
    return originalLogAndApply(edit);
  };
  const first = flush.flush();
  const concurrent = flush.flush();
  assert.equal(first, concurrent);
  const result = await first;
  assert.equal(result.metadata.entryCount, 1);
  assert.equal(attempts, 2);
  assert.equal(flush.failures, 1);
  assert.equal(flush.flushesCompleted, 1);
  assert.equal(manager.immutables.length, 0);
  assert.equal(versions.totalFiles(), 1);
  assert.equal(await flush.flush(), null);
  await versions.close();

  const failingVersions = await VersionSet.open(directory);
  const failingManager = new MemTableManager({ id: 4, walPath: '000004.wal' });
  failingManager.put(4, 'retained', 'yes');
  const retained = failingManager.makeImmutable({ id: 5, walPath: '000005.wal' });
  const noRetry = new FlushManager({
    memTableManager: failingManager,
    versionSet: failingVersions,
    maxRetries: 0,
  });
  failingVersions.logAndApply = async () => { throw new Error('permanent failure'); };
  await assert.rejects(noRetry.flush(), /permanent failure/);
  assert.equal(noRetry.failures, 1);
  assert.equal(noRetry.flushesCompleted, 0);
  assert.equal(failingManager.nextImmutable(), retained);
  assert.equal(failingVersions.totalFiles(), 1);
  await failingVersions.close();
});

test('empty immutable flushes advance WAL metadata without creating an empty L0 file', async (t) => {
  const directory = await temporaryDirectory(t);
  const versions = await VersionSet.open(directory);
  const manager = new MemTableManager({ id: 1, walPath: '000001.wal' });
  const empty = manager.makeImmutable({ id: 2, walPath: '000002.wal' });
  const flush = new FlushManager({ memTableManager: manager, versionSet: versions });
  const result = await flush.flush();
  assert.equal(result.fileNumber, null);
  assert.equal(result.metadata, null);
  assert.equal(empty.refCount, 0);
  assert.equal(versions.totalFiles(), 0);
  assert.equal(versions.logNumber, 2);
  assert.equal(flush.bytesFlushed, 0);
  assert.equal(flush.flushesCompleted, 1);
  await versions.close();
});


test('VersionSet persists edits before publishing and retains current state on failure', async (t) => {
  const directory = await temporaryDirectory(t);
  const versions = await VersionSet.open(directory);
  t.after(() => versions.close());
  const initial = versions.current;
  const append = versions.manifest.append.bind(versions.manifest);
  let currentDuringAppend = null;
  versions.manifest.append = async (edit) => {
    currentDuringAppend = versions.current;
    return append(edit);
  };

  const published = await versions.logAndApply(new VersionEdit({
    lastSequence: 9,
    nextFileNumber: 2,
  }));
  assert.equal(currentDuringAppend, initial);
  assert.equal(versions.current, published);
  assert.equal(versions.lastSequence, 9);

  versions.manifest.append = async () => {
    throw new Error('manifest unavailable');
  };
  await assert.rejects(versions.logAndApply(new VersionEdit({ lastSequence: 10 })), /manifest unavailable/);
  assert.equal(versions.current, published);
  assert.equal(versions.lastSequence, 9);
  assert.equal(versions.nextFileNumber, 2);
});

test('ManifestLog roundtrips records fragmented across WAL blocks', async (t) => {
  const directory = await temporaryDirectory(t);
  const manifest = new ManifestLog(directory);
  await manifest.open();
  const largeKey = Buffer.alloc(40000);
  for (let index = 0; index < largeKey.length; index += 1) {
    largeKey[index] = index % 256;
  }
  const edit = new VersionEdit({
    addFiles: [fileMetadata(1, 'ignored', {
      minKey: largeKey,
      maxKey: largeKey,
      fileSize: 50000,
    })],
    lastSequence: 42,
    nextFileNumber: 2,
  });
  await manifest.append(edit);
  const recovered = await manifest.recover();
  assert.equal(recovered.length, 1);
  assert.deepEqual(recovered[0].toJSON(), edit.toJSON());
  assert.equal(recovered.diagnostics.reason, null);
  assert.ok((await fs.stat(manifest.path)).size > 32768);
  await manifest.close();
});

test('flush retains WALs required by queued immutable tables and the active table', async (t) => {
  const directory = await temporaryDirectory(t);
  const walPaths = [1, 2, 3].map((number) => join(directory, `${String(number).padStart(6, '0')}.wal`));
  for (const path of walPaths) {
    const writer = new WALWriter(path, { syncOnWrite: true });
    await writer.open();
    await writer.append(Buffer.from(`wal:${path}`));
    await writer.close();
  }

  const versions = await VersionSet.open(directory);
  t.after(() => versions.close());
  const manager = new MemTableManager({ id: 1, walPath: walPaths[0] });
  manager.put(1, 'key', 'old');
  manager.makeImmutable({ id: 2, walPath: walPaths[1] });
  manager.put(2, 'key', 'new');
  manager.makeImmutable({ id: 3, walPath: walPaths[2] });
  const flush = new FlushManager({ memTableManager: manager, versionSet: versions });

  await flush.flush();
  assert.equal(versions.logNumber, 2);
  assert.equal(await pathExists(walPaths[0]), false);
  assert.equal(await pathExists(walPaths[1]), true, 'queued immutable still needs its WAL');
  assert.equal(await pathExists(walPaths[2]), true);
  assert.equal((await versions.get('key')).toString(), 'old');

  await flush.flush();
  assert.equal(versions.logNumber, 3);
  assert.equal(await pathExists(walPaths[1]), false);
  assert.equal(await pathExists(walPaths[2]), true);
  assert.equal((await versions.get('key')).toString(), 'new');
});

test('Version ranges with no upper bound include arbitrarily long high-byte keys', async (t) => {
  const directory = await temporaryDirectory(t);
  const versions = await VersionSet.open(directory);
  t.after(() => versions.close());
  const manager = new MemTableManager({ id: 1, walPath: '000001.wal' });
  const highKey = Buffer.concat([Buffer.alloc(1100, 0xff), Buffer.from([1])]);
  manager.put(1, 'alpha', 'first');
  manager.put(2, highKey, Buffer.from([9, 8, 7]));
  manager.makeImmutable({ id: 2, walPath: '000002.wal' });
  const flush = new FlushManager({ memTableManager: manager, versionSet: versions });
  await flush.flush();

  assert.deepEqual(await collect(versions.range('beta')), [
    [highKey, Buffer.from([9, 8, 7])],
  ]);
  assert.deepEqual(await collect(versions.range('alpha', highKey, { inclusiveEnd: true })), [
    [Buffer.from('alpha'), Buffer.from('first')],
    [highKey, Buffer.from([9, 8, 7])],
  ]);
  assert.deepEqual(await versions.get(highKey), Buffer.from([9, 8, 7]));
});

test('post-commit cleanup errors do not retry or duplicate a published flush', async (t) => {
  const directory = await temporaryDirectory(t);
  const versions = await VersionSet.open(directory);
  t.after(() => versions.close());
  const manager = new MemTableManager({ id: 1, walPath: '000001.wal' });
  manager.put(1, 'key', 'value');
  manager.makeImmutable({ id: 2, walPath: '000002.wal' });
  const flush = new FlushManager({
    memTableManager: manager,
    versionSet: versions,
    maxRetries: 3,
  });
  const logAndApply = versions.logAndApply.bind(versions);
  let publishes = 0;
  versions.logAndApply = async (edit) => {
    publishes += 1;
    return logAndApply(edit);
  };
  versions.deleteObsoleteFiles = async () => {
    throw new Error('cleanup failed');
  };

  await assert.rejects(flush.flush(), /cleanup failed/);
  assert.equal(publishes, 1);
  assert.equal(versions.totalFiles(), 1);
  assert.equal(manager.immutables.length, 0);
  assert.equal(flush.flushesCompleted, 1);
  assert.equal(flush.failures, 0);
  assert.deepEqual(await versions.get('key'), Buffer.from('value'));
});
