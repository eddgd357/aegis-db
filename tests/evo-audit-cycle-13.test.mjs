import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BPlusTree } from '../src/btree/btree.mjs';
import { PageFile } from '../src/btree/page-file.mjs';
import { DirectoryLockError, LSMStore } from '../src/storage/lsm-store.mjs';
import { ManifestLog, VersionEdit } from '../src/storage/manifest.mjs';
import { MemTable, MemTableManager } from '../src/storage/memtable.mjs';
import { SnapshotRegistry } from '../src/storage/mvcc.mjs';
import {
  FOOTER_SIZE,
  SSTABLE_MAGIC,
  SSTableReader,
} from '../src/storage/sstable.mjs';
import { crc32c, maskCrc } from '../src/storage/crc32.mjs';
import { VersionSet } from '../src/storage/versionset.mjs';
import { WALReader, WALWriter } from '../src/storage/wal.mjs';

const quietOptions = {
  backgroundFlush: false,
  backgroundCompaction: false,
  closeFlush: false,
  syncOnWrite: false,
};

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-audit-c13-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('WAL appendBatch rolls back a complete prefix and a torn record after failure', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'atomic.wal');
  const writer = new WALWriter(path, { syncOnWrite: true });
  await writer.open();
  t.after(() => writer.close().catch(() => undefined));
  await writer.append(Buffer.from('before'));
  const initialSize = writer.size;

  const handle = writer._handle;
  const write = handle.write.bind(handle);
  const failure = new Error('injected WAL batch write failure');
  let fail = true;
  handle.write = async (bytes, ...args) => {
    const contents = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (fail && contents.includes(Buffer.from('second'))) {
      fail = false;
      throw failure;
    }
    return write(bytes, ...args);
  };
  await assert.rejects(
    writer.appendBatch([Buffer.from('first'), Buffer.from('second'), Buffer.from('third')]),
    (error) => error === failure,
  );
  handle.write = write;

  assert.equal(writer.size, initialSize);
  assert.equal((await fs.stat(path)).size, initialSize);
  assert.deepEqual(await new WALReader(path).readAll({ strict: true }), [Buffer.from('before')]);
  await writer.append(Buffer.from('after'));
  assert.deepEqual(await new WALReader(path).readAll({ strict: true }), [
    Buffer.from('before'),
    Buffer.from('after'),
  ]);
});

test('WAL rotation failure reopens the old segment and preserves later writes', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'active.wal');
  const writer = new WALWriter(path);
  await writer.open();
  t.after(() => writer.close().catch(() => undefined));
  await writer.append(Buffer.from('before'));

  await assert.rejects(writer.rotate(join(directory, 'missing', 'next.wal')));
  assert.equal(writer.path, path);
  assert.equal(writer.closed, false);
  await writer.append(Buffer.from('after'));
  assert.deepEqual(await new WALReader(path).readAll({ strict: true }), [
    Buffer.from('before'),
    Buffer.from('after'),
  ]);
});

test('WAL reads stay bounded when a file grows between stat and reading', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'growing.wal');
  const writer = new WALWriter(path);
  await writer.open();
  await writer.append(Buffer.from('ok'));
  await writer.close();

  const open = fs.open;
  const stat = fs.stat;
  const readFile = fs.readFile;
  fs.open = async (target, ...args) => {
    const handle = await open(target, ...args);
    if (target === path && args[0] === 'r') {
      const handleStat = handle.stat.bind(handle);
      handle.stat = async (...statArgs) => {
        const result = await handleStat(...statArgs);
        await fs.truncate(path, 32);
        return result;
      };
    }
    return handle;
  };
  fs.stat = async (target, ...args) => {
    const result = await stat(target, ...args);
    if (target === path) await fs.truncate(path, 32);
    return result;
  };
  fs.readFile = async (target, ...args) => {
    if (target === path) throw new Error('unbounded path read');
    return readFile(target, ...args);
  };
  try {
    await assert.rejects(
      new WALReader(path, { maxFileSize: 16 }).readAll(),
      /exceeds 16 bytes/u,
    );
  } finally {
    fs.open = open;
    fs.stat = stat;
    fs.readFile = readFile;
  }
});

test('Manifest close retains its writer after a close failure', async (t) => {
  const directory = await temporaryDirectory(t);
  const manifest = new ManifestLog(directory);
  await manifest.open();
  await manifest.append(new VersionEdit({ lastSequence: 1 }));
  const writer = manifest._writer;
  const handle = writer._handle;
  const close = handle.close.bind(handle);
  let fail = true;
  handle.close = async () => {
    if (fail) {
      fail = false;
      throw new Error('injected manifest close failure');
    }
    return close();
  };
  t.after(() => writer.close().catch(() => undefined));

  await assert.rejects(manifest.close(), /injected manifest close failure/u);
  assert.equal(manifest._writer, writer);
  assert.equal(writer.closed, false);
  await manifest.close();
  assert.equal(writer.closed, true);
  assert.deepEqual((await manifest.read()).map((edit) => edit.lastSequence), [1]);
});

test('PageFile allocation restores metadata and the original free page after write failure', async (t) => {
  const directory = await temporaryDirectory(t);
  const file = await PageFile.open(join(directory, 'pages.db'));
  t.after(() => file.close().catch(() => undefined));
  const first = await file.allocatePage();
  await file.freePage(first);
  const original = await file.readPage(first);
  const metadata = file.metadata;

  const handle = file._handle;
  const write = handle.write.bind(handle);
  let fail = true;
  handle.write = async (...args) => {
    if (fail) {
      fail = false;
      throw new Error('injected page allocation failure');
    }
    return write(...args);
  };
  await assert.rejects(file.allocatePage(), /injected page allocation failure/u);
  handle.write = write;

  assert.deepEqual(file.metadata, metadata);
  assert.deepEqual(await file.readPage(first), original);
  assert.equal(await file.allocatePage(), first);
  assert.equal(file.nextPageId, metadata.nextPageId);
});

test('PageFile sync failure during close retains a retryable open handle', async (t) => {
  const file = await PageFile.open(join(await temporaryDirectory(t), 'pages.db'));
  t.after(() => file.close().catch(() => undefined));
  await file.allocatePage();
  const handle = file._handle;
  const sync = handle.sync.bind(handle);
  let fail = true;
  handle.sync = async () => {
    if (fail) {
      fail = false;
      throw new Error('injected page sync failure');
    }
    return sync();
  };

  await assert.rejects(file.close(), /injected page sync failure/u);
  assert.equal(file.closed, false);
  await file.close();
  assert.equal(file.closed, true);
});

test('VersionSet retains readers whose close fails so shutdown can retry', async (t) => {
  const versions = await VersionSet.open(await temporaryDirectory(t));
  let closeCalls = 0;
  const reader = {
    async close() {
      closeCalls += 1;
      if (closeCalls === 1) throw new Error('injected reader close failure');
    },
  };
  versions.current._readers.set(99, Promise.resolve(reader));
  await assert.rejects(versions.close(), /injected reader close failure/u);
  assert.equal(versions.current._readers.get(99) !== undefined, true);
  await versions.close();
  assert.equal(closeCalls, 2);
  assert.equal(versions.current._readers.size, 0);
});

test('VersionSet retries a failed reader close after its Version is released', async (t) => {
  const versions = await VersionSet.open(await temporaryDirectory(t));
  t.after(() => versions.close().catch(() => undefined));
  const version = versions.current;
  let closeCalls = 0;
  const reader = {
    async close() {
      closeCalls += 1;
      if (closeCalls === 1) throw new Error('injected released-reader close failure');
    },
  };
  version._readers.set(99, Promise.resolve(reader));
  await versions.logAndApply(new VersionEdit({ lastSequence: 1 }));
  const closing = [...versions._pendingReaderCloses][0];
  await assert.rejects(closing, /injected released-reader close failure/u);
  assert.equal(version._readers.size, 1);
  assert.equal(versions._liveVersions.has(version), true);

  await versions.close();
  assert.equal(closeCalls, 2);
  assert.equal(version._readers.size, 0);
  assert.equal(versions._liveVersions.has(version), false);
});

test('BPlusTree close can retry after its PageFile close fails', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'tree.db');
  let tree = await BPlusTree.open(path);
  await tree.put('key', 'value');
  const pageFile = tree.pageFile;
  const handle = pageFile._handle;
  const close = handle.close.bind(handle);
  let fail = true;
  handle.close = async () => {
    if (fail) {
      fail = false;
      throw new Error('injected tree page close failure');
    }
    return close();
  };
  t.after(() => pageFile.close().catch(() => undefined));

  await assert.rejects(tree.close(), /injected tree page close failure/u);
  assert.equal(tree.closed, true);
  assert.equal(pageFile.closed, false);
  await assert.rejects(tree.get('key'), /closed/u);
  await tree.close();
  assert.equal(pageFile.closed, true);
  tree = await BPlusTree.open(path);
  t.after(() => tree.close().catch(() => undefined));
  assert.deepEqual(await tree.get('key'), Buffer.from('value'));
});

test('LSM directory-lock close failure keeps ownership and supports close retry', async (t) => {
  const directory = await temporaryDirectory(t);
  let store = await LSMStore.open(directory, quietOptions);
  const handle = store._lockHandle;
  const close = handle.close.bind(handle);
  let fail = true;
  handle.close = async () => {
    if (fail) {
      fail = false;
      throw new Error('injected directory-lock close failure');
    }
    return close();
  };
  t.after(async () => {
    await store.close().catch(() => undefined);
    await close().catch(() => undefined);
  });

  await assert.rejects(store.close(), /injected directory-lock close failure/u);
  assert.equal(store._lockHandle, handle);
  await fs.access(join(directory, 'LOCK'));
  await assert.rejects(LSMStore.open(directory, quietOptions), DirectoryLockError);
  await store.close();
  await assert.rejects(fs.access(join(directory, 'LOCK')), /ENOENT/u);
  store = await LSMStore.open(directory, quietOptions);
  t.after(() => store.close().catch(() => undefined));
  await store.put('after-reopen', 'value');
  assert.deepEqual(await store.get('after-reopen'), Buffer.from('value'));
});

test('LSM rejects oversized records before writing and honors configured recovery limits', async (t) => {
  const directory = await temporaryDirectory(t);
  const options = {
    ...quietOptions,
    maxWalRecordSize: 32,
    maxWalReadFileSize: 128,
  };
  let store = await LSMStore.open(directory, options);
  t.after(() => store.close().catch(() => undefined));
  const before = await fs.readFile(store.wal.path);
  await assert.rejects(store.put('key', 'x'.repeat(64)), /record.*32 bytes/iu);
  assert.deepEqual(await fs.readFile(store.wal.path), before);
  await store.put('key', 'small');
  await store.close();

  store = await LSMStore.open(directory, options);
  assert.deepEqual(await store.get('key'), Buffer.from('small'));
  assert.equal(store.maxWalRecordSize, 32);
  assert.equal(store.maxWalReadFileSize, 128);
});

test('Snapshot reference overflow leaves registry and snapshot counts unchanged', () => {
  const registry = new SnapshotRegistry();
  const snapshot = registry.createSnapshot();
  registry._counts.set(0, Number.MAX_SAFE_INTEGER);
  assert.throws(() => snapshot.ref(), /overflow/u);
  assert.equal(snapshot.refCount, 1);
  assert.equal(registry.activeSnapshots, 1);
  assert.equal(registry._counts.get(0), Number.MAX_SAFE_INTEGER);
  assert.throws(() => registry.createSnapshot(), /overflow/u);
  assert.equal(registry.activeSnapshots, 1);
});

test('MemTableManager rejects an imported table whose id would exhaust the id space', () => {
  const manager = new MemTableManager();
  const table = new MemTable({ id: Number.MAX_SAFE_INTEGER });
  assert.throws(() => manager.addImmutable(table), /exhausted/u);
  assert.equal(manager.immutables.length, 0);
  assert.equal(manager.nextId, 1);
});


test('LSM group-commit write failure rejects every caller without recovering a ghost prefix', async (t) => {
  const directory = await temporaryDirectory(t);
  const options = { ...quietOptions, syncOnWrite: true, groupCommit: true };
  let store = await LSMStore.open(directory, options);
  t.after(() => store.close().catch(() => undefined));
  const initialSize = store.wal.size;
  const handle = store.wal._handle;
  const write = handle.write.bind(handle);
  const failure = new Error('injected group-commit failure');
  let fail = true;
  handle.write = async (bytes, ...args) => {
    const contents = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (fail && contents.includes(Buffer.from('second'))) {
      fail = false;
      throw failure;
    }
    return write(bytes, ...args);
  };

  const results = await Promise.allSettled([
    store.put('first', 'one'),
    store.put('second', 'two'),
  ]);
  handle.write = write;
  assert.deepEqual(results.map((result) => result.status), ['rejected', 'rejected']);
  assert.ok(results.every((result) => result.reason === failure));
  assert.equal(store.wal.size, initialSize);
  assert.equal(await store.get('first'), null);
  assert.equal(await store.get('second'), null);
  await store.close();

  store = await LSMStore.open(directory, options);
  assert.equal(await store.get('first'), null);
  assert.equal(await store.get('second'), null);
  await store.put('third', 'three');
  assert.deepEqual(await store.get('third'), Buffer.from('three'));
});

test('PageFile failed growth allocation does not skip a page identifier', async (t) => {
  const file = await PageFile.open(join(await temporaryDirectory(t), 'growth.db'));
  t.after(() => file.close().catch(() => undefined));
  const nextPageId = file.nextPageId;
  const handle = file._handle;
  const write = handle.write.bind(handle);
  let fail = true;
  handle.write = async (...args) => {
    if (fail) {
      fail = false;
      throw new Error('injected growth allocation failure');
    }
    return write(...args);
  };
  await assert.rejects(file.allocatePage(), /injected growth allocation failure/u);
  handle.write = write;
  assert.equal(file.nextPageId, nextPageId);
  assert.equal(await file.allocatePage(), nextPageId);
});

test('SSTable rejects an oversized stored block before allocating or reading it', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'oversized.sst');
  const metaSize = 64 * 1024 * 1024 + 6;
  const fileSize = 10 + metaSize + FOOTER_SIZE;
  const footer = Buffer.alloc(FOOTER_SIZE);
  const writeHandle = (offset, blockOffset, size) => {
    footer.writeUInt32LE(blockOffset, offset);
    footer.writeUInt32LE(0, offset + 4);
    footer.writeUInt32LE(size, offset + 8);
  };
  writeHandle(0, 0, 5);
  writeHandle(12, 5, 5);
  writeHandle(24, 10, metaSize);
  footer.writeBigUInt64LE(SSTABLE_MAGIC, 36);
  footer.writeUInt32LE(maskCrc(crc32c(footer.subarray(0, 44))), 44);
  const handle = await fs.open(path, 'wx+');
  await handle.truncate(fileSize);
  await handle.write(footer, 0, footer.length, fileSize - FOOTER_SIZE);
  await handle.close();

  await assert.rejects(SSTableReader.open(path), (error) => {
    assert.equal(error.name, 'SSTableFormatError');
    assert.match(error.message, /Invalid meta block handle/u);
    return true;
  });
});
