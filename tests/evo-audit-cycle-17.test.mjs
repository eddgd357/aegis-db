import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MergeIterator } from '../src/storage/compaction.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { ManifestLog, VersionEdit } from '../src/storage/manifest.mjs';
import { TransactionManager } from '../src/storage/mvcc.mjs';
import { SkipList } from '../src/storage/skiplist.mjs';
import { encodeInternalKey } from '../src/storage/sstable.mjs';
import { WALReader, WALWriter } from '../src/storage/wal.mjs';

const quietOptions = {
  backgroundFlush: false,
  backgroundCompaction: false,
  closeFlush: false,
  syncOnWrite: false,
};

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-audit-c17-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {import('node:fs/promises').FileHandle} handle @param {string} needle @param {Error} failure */
function injectPartialWrite(handle, needle, failure) {
  const write = handle.write.bind(handle);
  let fail = true;
  handle.write = async (bytes, ...args) => {
    const contents = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (fail && contents.includes(Buffer.from(needle))) {
      fail = false;
      const length = Math.min(11, args[1]);
      await write(bytes, args[0], length, args[2]);
      throw failure;
    }
    return write(bytes, ...args);
  };
  return () => { handle.write = write; };
}

test('WAL append rolls back a torn single record and permits later writes', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'single-write.wal');
  const writer = new WALWriter(path);
  await writer.open();
  t.after(() => writer.close().catch(() => undefined));
  await writer.append(Buffer.from('before'));
  const initialSize = writer.size;

  const failure = new Error('injected single-append write failure');
  const restore = injectPartialWrite(writer._handle, 'rejected', failure);
  await assert.rejects(writer.append(Buffer.from('rejected')), (error) => error === failure);
  restore();

  assert.equal(writer.size, initialSize);
  assert.equal((await fs.stat(path)).size, initialSize);
  await writer.append(Buffer.from('after'));
  assert.deepEqual(await new WALReader(path).readAll({ strict: true }), [
    Buffer.from('before'),
    Buffer.from('after'),
  ]);
});

test('WAL appendBatch rolls back physically partial writes hidden from size accounting', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'batch-write.wal');
  const writer = new WALWriter(path, { syncOnWrite: true });
  await writer.open();
  t.after(() => writer.close().catch(() => undefined));
  await writer.append(Buffer.from('before'));
  const initialSize = writer.size;

  const failure = new Error('injected batch physical write failure');
  const restore = injectPartialWrite(writer._handle, 'second', failure);
  await assert.rejects(
    writer.appendBatch([Buffer.from('first'), Buffer.from('second'), Buffer.from('third')]),
    (error) => error === failure,
  );
  restore();

  assert.equal(writer.size, initialSize);
  assert.equal((await fs.stat(path)).size, initialSize);
  await writer.append(Buffer.from('after'));
  assert.deepEqual(await new WALReader(path).readAll({ strict: true }), [
    Buffer.from('before'),
    Buffer.from('after'),
  ]);
});

test('WAL append truncates a fully written record when its fsync fails', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'single-sync.wal');
  const writer = new WALWriter(path, { syncOnWrite: true });
  await writer.open();
  t.after(() => writer.close().catch(() => undefined));
  await writer.append(Buffer.from('before'));
  const initialSize = writer.size;

  const handle = writer._handle;
  const sync = handle.sync.bind(handle);
  const failure = new Error('injected single-append sync failure');
  let fail = true;
  handle.sync = async () => {
    if (fail) {
      fail = false;
      throw failure;
    }
    return sync();
  };
  await assert.rejects(writer.append(Buffer.from('rejected')), (error) => error === failure);
  handle.sync = sync;

  assert.equal(writer.size, initialSize);
  assert.equal((await fs.stat(path)).size, initialSize);
  await writer.append(Buffer.from('after'));
  assert.deepEqual(await new WALReader(path).readAll({ strict: true }), [
    Buffer.from('before'),
    Buffer.from('after'),
  ]);
});

test('LSM singleton group-commit failure has no ghost state before or after reopen', async (t) => {
  const directory = await temporaryDirectory(t);
  const options = { ...quietOptions, syncOnWrite: true, groupCommit: true };
  let store = await LSMStore.open(directory, options);
  t.after(() => store.close().catch(() => undefined));
  const initialSize = store.wal.size;

  const failure = new Error('injected singleton group-commit failure');
  const restore = injectPartialWrite(store.wal._handle, 'rejected', failure);
  await assert.rejects(store.put('rejected', 'value'), (error) => error === failure);
  restore();

  assert.equal(store.wal.size, initialSize);
  assert.equal(await store.get('rejected'), null);
  await store.put('accepted', 'value');
  assert.deepEqual(await store.get('accepted'), Buffer.from('value'));
  await store.close();

  store = await LSMStore.open(directory, options);
  assert.equal(await store.get('rejected'), null);
  assert.deepEqual(await store.get('accepted'), Buffer.from('value'));
});

test('Manifest append cleanup retains a writer whose close fails', async (t) => {
  const directory = await temporaryDirectory(t);
  const manifest = new ManifestLog(directory);
  await manifest.open();
  await manifest.append(new VersionEdit({ lastSequence: 1 }));
  t.after(() => manifest.close().catch(() => undefined));
  const writer = manifest._writer;
  const handle = writer._handle;

  const failure = new Error('injected manifest append failure');
  const restoreWrite = injectPartialWrite(handle, 'lastSequence', failure);
  const close = handle.close.bind(handle);
  let failClose = true;
  handle.close = async () => {
    if (failClose) {
      failClose = false;
      throw new Error('injected manifest cleanup close failure');
    }
    return close();
  };
  await assert.rejects(manifest.append(new VersionEdit({ lastSequence: 2 })), (error) => error === failure);
  restoreWrite();

  assert.equal(manifest._writer, writer);
  assert.equal(writer.closed, false);
  handle.close = close;
  await manifest.close();
  assert.deepEqual((await manifest.read()).map((edit) => edit.lastSequence), [1]);
});

test('MergeIterator retries failed source cleanup without skipping other sources', async (t) => {
  const failure = new Error('injected iterator return failure');
  let returnCalls = 0;
  let nextCalls = 0;
  const source = {
    async next() {
      nextCalls += 1;
      if (nextCalls === 1) {
        return { done: false, value: [encodeInternalKey('key', 1), Buffer.from('value')] };
      }
      return { done: true, value: undefined };
    },
    async return() {
      returnCalls += 1;
      if (returnCalls === 1) throw failure;
      return { done: true, value: undefined };
    },
  };
  const merge = new MergeIterator([source]);
  assert.deepEqual(await merge.next(), {
    done: false,
    value: [encodeInternalKey('key', 1), Buffer.from('value')],
  });
  await assert.rejects(merge.return(), (error) => error === failure);
  await merge.return();
  assert.equal(returnCalls, 2);
  assert.deepEqual(await merge.next(), { done: true, value: undefined });
});

test('Invalid transaction options do not leak snapshots or active transactions', async () => {
  for (const options of [{ isolation: 'invalid' }, { mode: 'invalid' }]) {
    const manager = new TransactionManager();
    assert.throws(() => manager.beginTransaction(options), /Unknown/);
    assert.equal(manager.snapshots.activeSnapshots, 0);
    assert.equal(manager.activeTransactions, 0);
    assert.equal(manager.metrics.txStarted, 0);
    await manager.close();
  }
});

test('Transaction identifiers fail cleanly when the safe ID space is exhausted', async () => {
  const manager = new TransactionManager();
  manager._nextTransactionId = Number.MAX_SAFE_INTEGER;
  const transaction = manager.beginTransaction();
  assert.equal(transaction.id, Number.MAX_SAFE_INTEGER);
  await transaction.rollback();
  assert.throws(() => manager.beginTransaction(), /exhausted/);
  assert.equal(manager.snapshots.activeSnapshots, 0);
  assert.equal(manager.activeTransactions, 0);
  await manager.close();
});

test('SkipList memory accounting handles deep, shared, and cyclic values', () => {
  const list = new SkipList();
  let nested = { value: 'leaf' };
  for (let depth = 0; depth < 20_000; depth += 1) nested = { nested };
  list.set('deep', nested);
  const deepSize = list.byteSize;
  assert.ok(Number.isSafeInteger(deepSize) && deepSize > 20_000 * 16);

  const shared = { value: 1 };
  const cyclic = { first: shared, second: shared };
  cyclic.self = cyclic;
  list.set('cyclic', cyclic);
  assert.ok(list.byteSize > deepSize);
  assert.equal(list.get('cyclic'), cyclic);

  list.set('deep', 'small');
  assert.ok(list.byteSize < deepSize);
  assert.equal(list.delete('cyclic'), true);
  assert.equal(list.delete('deep'), true);
  assert.equal(list.byteSize, 0);
});
