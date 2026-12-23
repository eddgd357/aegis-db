import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { BPlusTree } from '../src/btree/btree.mjs';
import { BufferPool } from '../src/btree/buffer-pool.mjs';
import {
  PAGE_SIZE,
  PageCorruptionError,
  PageFile,
  pageChecksum,
} from '../src/btree/page-file.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { ManifestLog, VersionEdit } from '../src/storage/manifest.mjs';
import { MemTableManager } from '../src/storage/memtable.mjs';
import { TransactionManager, WaitForGraph } from '../src/storage/mvcc.mjs';
import { SSTableBuilder, SSTableReader } from '../src/storage/sstable.mjs';
import { VersionSet } from '../src/storage/versionset.mjs';
import { WALReader, WALWriter, encodeBatch } from '../src/storage/wal.mjs';

const quietOptions = {
  backgroundFlush: false,
  backgroundCompaction: false,
  closeFlush: false,
  syncOnWrite: false,
};

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-audit-c9-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

test('LSM recovery ignores operations already persisted in SSTables', async (t) => {
  const directory = await temporaryDirectory(t);
  const database = join(directory, 'db');
  const savedWal = join(directory, 'saved.wal');
  let store = await LSMStore.open(database, quietOptions);
  t.after(() => store.close().catch(() => undefined));

  await store.put('key', 'old');
  const oldWal = store.wal.path;
  await fs.copyFile(oldWal, savedWal);
  await store.flush();
  await store.put('key', 'new');
  await store.flush();
  await store.put('other', 'persisted');
  await store.flush();
  await store.close();

  await fs.copyFile(savedWal, join(database, basename(oldWal)));
  store = await LSMStore.open(database, quietOptions);
  assert.deepEqual(await store.get('key'), Buffer.from('new'));
  assert.deepEqual(await Array.fromAsync(store.scan()), [
    [Buffer.from('key'), Buffer.from('new')],
    [Buffer.from('other'), Buffer.from('persisted')],
  ]);
});

test('LSM recovery preserves the atomic sequence shared by a batch', async (t) => {
  const directory = await temporaryDirectory(t);
  let store = await LSMStore.open(directory, quietOptions);
  t.after(() => store.close().catch(() => undefined));
  const path = store.wal.path;
  await store.close();

  const writer = new WALWriter(path);
  await writer.open();
  await writer.append(encodeBatch(10, [
    { type: 'put', key: Buffer.from('a'), value: Buffer.from('first') },
    { type: 'put', key: Buffer.from('b'), value: Buffer.from('second') },
  ]));
  await writer.close();

  store = await LSMStore.open(directory, quietOptions);
  assert.equal(store.lastSequence, 10);
  assert.equal((await store.getEntry('a')).seq, 10);
  assert.equal((await store.getEntry('b')).seq, 10);
  await store.put('c', 'third');
  assert.equal((await store.getEntry('c')).seq, 11);
});

test('WAL rotation and close retain retryable handles after close failures', async (t) => {
  const directory = await temporaryDirectory(t);
  const oldPath = join(directory, 'old.wal');
  const newPath = join(directory, 'new.wal');
  const writer = new WALWriter(oldPath);
  await writer.open();
  t.after(() => writer.close().catch(() => undefined));
  await writer.append(Buffer.from('old'));

  const oldHandle = writer._handle;
  const oldClose = oldHandle.close.bind(oldHandle);
  let failOldClose = true;
  oldHandle.close = async () => {
    if (failOldClose) {
      failOldClose = false;
      throw new Error('injected old close failure');
    }
    return oldClose();
  };
  await assert.rejects(writer.rotate(newPath), /injected old close failure/);
  assert.equal(writer.path, oldPath);
  assert.equal(writer.closed, false);
  await writer.rotate(newPath);
  assert.equal(writer.path, newPath);
  await writer.append(Buffer.from('new'));

  const newHandle = writer._handle;
  const newClose = newHandle.close.bind(newHandle);
  let failNewClose = true;
  let physicalCloses = 0;
  newHandle.close = async () => {
    if (failNewClose) {
      failNewClose = false;
      throw new Error('injected new close failure');
    }
    physicalCloses += 1;
    return newClose();
  };
  await assert.rejects(writer.close(), /injected new close failure/);
  assert.equal(writer.closed, false);
  await writer.close();
  assert.equal(writer.closed, true);
  assert.equal(physicalCloses, 1);

  assert.deepEqual(await new WALReader(oldPath).readAll(), [Buffer.from('old')]);
  assert.deepEqual(await new WALReader(newPath).readAll(), [Buffer.from('new')]);
});

test('PageFile rejects metadata and free-list links that target metadata pages', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'pages.db');
  let file = await PageFile.open(path);
  const pageId = await file.allocatePage();
  await file.freePage(pageId);
  await file.close();
  const original = await fs.readFile(path);

  for (const fieldOffset of [8, 12]) {
    const damaged = Buffer.from(original);
    for (let metadataPage = 0; metadataPage < 2; metadataPage += 1) {
      const start = metadataPage * PAGE_SIZE;
      damaged.writeUInt32LE(1, start + 32 + fieldOffset);
      damaged.writeUInt32LE(0, start + 16);
      damaged.writeUInt32LE(
        pageChecksum(damaged.subarray(start, start + PAGE_SIZE)),
        start + 16,
      );
    }
    await fs.writeFile(path, damaged);
    await assert.rejects(PageFile.open(path), PageCorruptionError);
  }

  const damagedLink = Buffer.from(original);
  const freePageStart = pageId * PAGE_SIZE;
  damagedLink.writeUInt32LE(1, freePageStart + 32);
  damagedLink.writeUInt32LE(0, freePageStart + 16);
  damagedLink.writeUInt32LE(
    pageChecksum(damagedLink.subarray(freePageStart, freePageStart + PAGE_SIZE)),
    freePageStart + 16,
  );
  await fs.writeFile(path, damagedLink);
  file = await PageFile.open(path);
  await assert.rejects(file.allocatePage(), /invalid free-list link/);
  await file.close();
});

test('PageFile close failures leave the handle available for a successful retry', async (t) => {
  const directory = await temporaryDirectory(t);
  const file = await PageFile.open(join(directory, 'pages.db'));
  const handle = file._handle;
  const close = handle.close.bind(handle);
  let fail = true;
  let physicalCloses = 0;
  handle.close = async () => {
    if (fail) {
      fail = false;
      throw new Error('injected page close failure');
    }
    physicalCloses += 1;
    return close();
  };
  await assert.rejects(file.close(), /injected page close failure/);
  assert.equal(file.closed, false);
  await file.close();
  assert.equal(file.closed, true);
  assert.equal(physicalCloses, 1);
});

test('BufferPool returns newly allocated pages to the free list when initialization fails', async (t) => {
  const directory = await temporaryDirectory(t);
  const file = await PageFile.open(join(directory, 'pool.db'));
  const pool = new BufferPool(file, { capacity: 1 });
  t.after(async () => {
    await pool.close().catch(() => undefined);
    await file.close().catch(() => undefined);
  });

  await assert.rejects(pool.newPage(() => {
    throw new Error('injected initializer failure');
  }), /injected initializer failure/);
  const { pageId } = await pool.newPage();
  assert.equal(pageId, 2);
  pool.unpinPage(pageId);
});

test('MemTable rotation validates and constructs its successor before changing state', () => {
  const manager = new MemTableManager();
  const active = manager.active;
  assert.throws(() => manager.makeImmutable({ walPath: 42 }), TypeError);
  assert.equal(manager.active, active);
  assert.equal(active.immutable, false);
  assert.equal(manager.immutables.length, 0);
  assert.equal(manager.nextId, 1);
  manager.put(1, 'key', 'value');
  assert.equal(manager.get('key').value.toString(), 'value');

  assert.throws(() => manager.makeImmutable({ id: Number.MAX_SAFE_INTEGER }), RangeError);
  assert.equal(manager.active, active);
  assert.equal(active.immutable, false);
  assert.throws(() => new MemTableManager({ id: Number.MAX_SAFE_INTEGER }), RangeError);
});

test('Manifest recovery serializes truncation with concurrent acknowledged appends', async (t) => {
  const directory = await temporaryDirectory(t);
  const manifest = new ManifestLog(directory);
  await manifest.open();
  await manifest.append(new VersionEdit({ lastSequence: 1 }));
  await manifest.close();
  t.after(() => manifest.close().catch(() => undefined));
  await fs.appendFile(manifest.path, Buffer.from([1, 2, 3]));

  const originalReadAll = WALReader.prototype.readAll;
  const entered = deferred();
  const release = deferred();
  let first = true;
  WALReader.prototype.readAll = async function (...args) {
    const result = await originalReadAll.apply(this, args);
    if (first && this.path === manifest.path) {
      first = false;
      entered.resolve();
      await release.promise;
    }
    return result;
  };

  try {
    const recovering = manifest.recover();
    await entered.promise;
    const appending = manifest.append(new VersionEdit({ lastSequence: 2 }));
    release.resolve();
    await Promise.all([recovering, appending]);
  } finally {
    release.resolve();
    WALReader.prototype.readAll = originalReadAll;
  }

  const edits = await manifest.read();
  assert.deepEqual(edits.map((edit) => edit.lastSequence), [1, 2]);
});

test('WaitForGraph detects cycles in deep chains without recursive stack growth', () => {
  const graph = new WaitForGraph();
  const depth = 20_000;
  for (let index = 0; index < depth; index += 1) {
    graph.addWait(index, index + 1);
  }
  assert.throws(() => graph.addWait(depth, 0), (error) => {
    assert.equal(error.name, 'DeadlockError');
    assert.equal(error.cycle.length, depth + 2);
    return true;
  });
});

test('TransactionManager close drains an in-flight commit before aborting active work', async () => {
  const entered = deferred();
  const release = deferred();
  const store = {
    async get() { return null; },
    async writeBatch() {
      entered.resolve();
      await release.promise;
    },
  };
  const manager = new TransactionManager(store);
  const transaction = manager.beginTransaction();
  await transaction.put('key', 'value');
  const committing = transaction.commit();
  await entered.promise;

  let closeSettled = false;
  const closing = manager.close().then(() => { closeSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closeSettled, false);
  release.resolve();
  assert.equal(await committing, 1);
  await closing;
  assert.equal(transaction.state, 'committed');
  assert.deepEqual(await manager.get('key'), Buffer.from('value'));
  assert.throws(() => manager.beginTransaction(), /closed/);
});

test('BPlusTree point reads wait for split publication and scans release their read lock', async (t) => {
  const directory = await temporaryDirectory(t);
  const tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 4 });
  t.after(() => tree.close().catch(() => undefined));
  const value = Buffer.alloc(1500, 120);
  await tree.put('a', value);
  await tree.put('c', value);

  const originalInsertSplit = tree._insertSplit.bind(tree);
  const entered = deferred();
  const release = deferred();
  tree._insertSplit = async (...args) => {
    entered.resolve();
    await release.promise;
    return originalInsertSplit(...args);
  };
  const putting = tree.put('b', value);
  await entered.promise;
  let readSettled = false;
  const reading = tree.get('c').then((result) => {
    readSettled = true;
    return result;
  });
  await new Promise((resolve) => setImmediate(resolve));
  const settledDuringSplit = readSettled;
  release.resolve();
  await putting;
  assert.equal(settledDuringSplit, false);
  assert.deepEqual(await reading, value);

  tree._insertSplit = originalInsertSplit;
  const iterator = tree.scan();
  await iterator.next();
  let writeSettled = false;
  const blockedWrite = tree.put('d', 'small').then(() => { writeSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writeSettled, false);
  await iterator.return();
  await blockedWrite;
  assert.deepEqual(await tree.get('d'), Buffer.from('small'));
});

test('SSTable builder metadata owns key buffers and reader close can be retried', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'table.sst');
  const builder = new SSTableBuilder(path, { compression: 'none' });
  builder.add('key', 'value');
  const metadata = await builder.finish();
  const exposed = metadata.minKey;
  exposed.fill(0);
  assert.deepEqual(metadata.minKey, Buffer.from('key'));
  assert.deepEqual((await builder.finish()).maxKey, Buffer.from('key'));

  const reader = await SSTableReader.open(path);
  const handle = reader._file;
  const close = handle.close.bind(handle);
  let fail = true;
  let physicalCloses = 0;
  handle.close = async () => {
    if (fail) {
      fail = false;
      throw new Error('injected SSTable close failure');
    }
    physicalCloses += 1;
    return close();
  };
  await assert.rejects(reader.close(), /injected SSTable close failure/);
  assert.equal(reader.closed, false);
  await reader.close();
  assert.equal(reader.closed, true);
  assert.equal(physicalCloses, 1);
});

test('SSTable decoding bounds prefix-expanded key and value allocations', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'expanded.sst');
  const builder = new SSTableBuilder(path, {
    blockSize: 128 * 1024 * 1024,
    restartInterval: 1000,
    compression: 'deflate',
    bloomFalsePositiveRate: 0.9,
  });
  let key = Buffer.alloc(1024 * 1024, 97);
  for (let index = 0; index < 67; index += 1) {
    builder.add(key, Buffer.alloc(0));
    key = Buffer.concat([key, Buffer.from([index])]);
  }
  await builder.finish();
  const reader = await SSTableReader.open(path);
  t.after(() => reader.close().catch(() => undefined));
  await assert.rejects(Array.fromAsync(reader), /expanded entry data exceeds/);
});

test('VersionSet close drains all reader closes and still closes its manifest on failure', async (t) => {
  const directory = await temporaryDirectory(t);
  const versions = await VersionSet.open(directory);
  let manifestClosed = false;
  versions.manifest.close = async () => { manifestClosed = true; };
  versions.current._readers.set(999, Promise.resolve({
    async close() { throw new Error('injected reader close failure'); },
  }));
  await assert.rejects(versions.close(), /injected reader close failure/);
  assert.equal(manifestClosed, true);
});
