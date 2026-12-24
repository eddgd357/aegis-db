import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AegisEngine } from '../src/engine/index.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';

const QUIET_LSM = Object.freeze({
  backgroundFlush: false,
  backgroundCompaction: false,
  syncOnWrite: false,
});
const QUIET_TSDB = Object.freeze({ syncOnWrite: false });
const ENGINE_OPTIONS = Object.freeze({
  lsm: QUIET_LSM,
  tsdb: QUIET_TSDB,
  search: false,
  graph: false,
  vectors: false,
  rtree: false,
});

/** @param {import('node:test').TestContext} t @param {string} name */
async function fixture(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c17-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

/** @param {string} directory */
async function assertNoTemporaryArtifacts(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    assert.equal(entry.name.includes('.checkpoint-tmp'), false, `stale checkpoint staging: ${entry.name}`);
    assert.equal(entry.name.includes('.backup-tmp'), false, `stale backup staging: ${entry.name}`);
    assert.equal(entry.name.endsWith('.tmp'), false, `stale temporary file: ${entry.name}`);
    if (entry.isDirectory()) await assertNoTemporaryArtifacts(join(directory, entry.name));
  }
}

/** @param {number} port @param {string} method @param {string} path @param {unknown} [body] */
async function request(port, method, path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      connection: 'close',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) };
}

/** @param {import('node:fs/promises').FileHandle} handle @param {string} needle @param {Error} failure */
function injectPartialWrite(handle, needle, failure) {
  const write = handle.write.bind(handle);
  let fail = true;
  handle.write = async (bytes, ...args) => {
    const contents = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (fail && contents.includes(Buffer.from(needle))) {
      fail = false;
      await write(bytes, args[0], Math.min(19, args[1]), args[2]);
      throw failure;
    }
    return write(bytes, ...args);
  };
  return () => { handle.write = write; };
}

test('HTTP singleton group-commit tears roll back LSM and CDC before exact retry', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'singleton-cdc-rollback');
  const directory = join(root, 'engine');
  const options = {
    ...ENGINE_OPTIONS,
    cdc: { syncOnWrite: false },
    lsm: { ...QUIET_LSM, syncOnWrite: true, groupCommit: true },
  };
  let engine = await AegisEngine.open(directory, options);
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('before', 'durable');
  const http = await engine.startHTTP({ port: 0 });
  const initialSize = engine.store.wal.size;
  const failure = new Error('Cycle 17 integrated singleton WAL tear');
  const restore = injectPartialWrite(engine.store.wal._handle, 'rejected-value', failure);

  const rejected = await request(http.port, 'PUT', '/api/v1/kv/rejected', { value: 'rejected-value' });
  restore();
  assert.equal(rejected.status, 500);
  assert.equal(rejected.body.code, 'INTERNAL_ERROR');
  assert.equal(await engine.get('rejected'), null);
  assert.equal(engine.store.wal.size, initialSize);
  assert.equal((await fs.stat(engine.store.wal.path)).size, initialSize);
  assert.deepEqual(engine.cdc.read().map((event) => event.key), ['before']);
  assert.equal(engine.stats().cdcPendingOutbox, 0);

  const accepted = await request(http.port, 'PUT', '/api/v1/kv/accepted', { value: 'accepted-value' });
  assert.equal(accepted.status, 200);
  assert.equal((await engine.get('accepted')).toString(), 'accepted-value');
  assert.deepEqual(engine.cdc.read().map((event) => event.key), ['before', 'accepted']);
  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  await engine.close();

  engine = await AegisEngine.open(checkpoint.directory, options);
  assert.equal(await engine.get('rejected'), null);
  assert.equal((await engine.get('before')).toString(), 'durable');
  assert.equal((await engine.get('accepted')).toString(), 'accepted-value');
  assert.deepEqual(engine.cdc.read().map((event) => event.key), ['before', 'accepted']);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('HTTP flush propagates manifest failure while retained writer supports exact retry', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'manifest-http-retry');
  const directory = join(root, 'engine');
  let engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('manifest-key', 'persistent');
  const http = await engine.startHTTP({ port: 0 });
  const writer = engine.store.manifest._writer;
  assert.ok(writer, 'LSM opening should leave an appendable manifest writer');
  const handle = writer._handle;
  const failure = new Error('Cycle 17 integrated manifest append failure');
  const restore = injectPartialWrite(handle, 'lastSequence', failure);
  const close = handle.close.bind(handle);
  let failClose = true;
  handle.close = async () => {
    if (failClose) {
      failClose = false;
      throw new Error('Cycle 17 integrated manifest cleanup close failure');
    }
    return close();
  };

  const rejected = await request(http.port, 'POST', '/api/v1/admin/flush');
  assert.equal(rejected.status, 500);
  assert.equal(rejected.body.code, 'INTERNAL_ERROR');
  assert.equal(engine.store.manifest._writer, writer);
  assert.equal(writer.closed, false);
  assert.equal((await engine.get('manifest-key')).toString(), 'persistent');
  restore();
  handle.close = close;

  const healthy = await request(http.port, 'POST', '/api/v1/admin/flush');
  assert.equal(healthy.status, 200);
  assert.equal(healthy.body.status, 'success');
  assert.ok(engine.store.stats().sstables.fileCount > 0);
  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  await engine.close();

  engine = await AegisEngine.open(checkpoint.directory, ENGINE_OPTIONS);
  assert.equal((await engine.get('manifest-key')).toString(), 'persistent');
  assert.ok(engine.store.stats().sstables.fileCount > 0);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('transaction validation and ID exhaustion leave no pins across compaction and reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'transaction-lifecycle');
  const directory = join(root, 'engine');
  let engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  for (const options of [{ isolation: 'invalid' }, { mode: 'invalid' }]) {
    assert.throws(() => engine.store.beginTransaction(options), /Unknown/u);
    assert.equal(engine.store.transactions.activeTransactions, 0);
    assert.equal(engine.store.stats().mvcc.activeSnapshots, 0);
    assert.equal(engine.store.stats().mvcc.txStarted, 0);
  }

  const valid = engine.store.beginTransaction();
  await valid.put('valid-transaction', 'committed');
  await valid.commit();
  engine.store.transactions._nextTransactionId = Number.MAX_SAFE_INTEGER;
  const final = engine.store.beginTransaction();
  assert.equal(final.id, Number.MAX_SAFE_INTEGER);
  await final.put('final-transaction', 'committed');
  await final.commit();
  assert.throws(() => engine.store.beginTransaction(), /exhausted/u);
  assert.equal(engine.store.transactions.activeTransactions, 0);
  assert.equal(engine.store.stats().mvcc.activeSnapshots, 0);
  assert.equal(engine.store.stats().mvcc.oldestActiveSnapshot, engine.store.lastSequence);

  await engine.store.put('after-exhaustion', 'direct-write');
  await engine.store.compact({ full: true });
  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  await engine.close();

  engine = await AegisEngine.open(checkpoint.directory, ENGINE_OPTIONS);
  for (const key of ['valid-transaction', 'final-transaction']) {
    assert.equal((await engine.get(key)).toString(), 'committed');
  }
  assert.equal((await engine.get('after-exhaustion')).toString(), 'direct-write');
  assert.equal(engine.store.stats().mvcc.activeSnapshots, 0);
  const reopened = engine.store.beginTransaction();
  await reopened.put('reopened-transaction', 'available');
  await reopened.commit();
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('failed LSM checkpoint publication removes temporary copies before retry and reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'checkpoint-temp-retry');
  const directory = join(root, 'store');
  let store = await LSMStore.open(directory, QUIET_LSM);
  t.after(() => store.close().catch(() => undefined));
  await store.writeBatch([
    { type: 'put', key: 'checkpoint-a', value: 'value-a' },
    { type: 'put', key: 'checkpoint-b', value: 'value-b' },
  ]);
  const destination = join(root, 'checkpoint');
  const failure = new Error('Cycle 17 integrated checkpoint rename failure');
  const rename = fs.rename.bind(fs);
  let fail = true;
  const renameMock = t.mock.method(fs, 'rename', async (source, target) => {
    if (fail && String(source).endsWith('.tmp') && String(target) === join(destination, 'CURRENT')) {
      fail = false;
      throw failure;
    }
    return rename(source, target);
  });
  await assert.rejects(store.checkpoint(destination), (error) => error === failure);
  renameMock.mock.restore();
  assert.deepEqual(await fs.readdir(destination), []);
  await assertNoTemporaryArtifacts(root);

  const checkpoint = await store.checkpoint(destination);
  assert.ok(checkpoint.files.includes('CURRENT'));
  assert.ok(checkpoint.files.some((name) => name.endsWith('.sst')));
  await fs.access(join(checkpoint.directory, 'CHECKPOINT'));
  await store.close();

  store = await LSMStore.open(checkpoint.directory, QUIET_LSM);
  assert.equal((await store.get('checkpoint-a')).toString(), 'value-a');
  assert.equal((await store.get('checkpoint-b')).toString(), 'value-b');
  await store.put('after-reopen', 'independent');
  await store.close();
  await assertNoTemporaryArtifacts(root);
});

test('store close drains a queued transaction then retries WAL cleanup before reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'transaction-close-retry');
  const directory = join(root, 'store');
  const options = { ...QUIET_LSM, syncOnWrite: true, closeFlush: false };
  let store = await LSMStore.open(directory, options);
  t.after(() => store.close().catch(() => undefined));
  await store.put('before-close', 'durable');
  const entered = deferred();
  const release = deferred();
  const append = store.wal.append.bind(store.wal);
  let hold = true;
  store.wal.append = async (payload) => {
    if (hold && payload.includes(Buffer.from('queued-transaction'))) {
      hold = false;
      entered.resolve();
      await release.promise;
    }
    return append(payload);
  };
  const transaction = store.beginTransaction();
  await transaction.put('closing-transaction', 'queued-transaction');
  const committing = transaction.commit();
  await entered.promise;

  const close = store.wal.close.bind(store.wal);
  const failure = new Error('Cycle 17 integrated WAL close failure');
  let failClose = true;
  store.wal.close = async () => {
    if (failClose) {
      failClose = false;
      throw failure;
    }
    return close();
  };
  let settled = false;
  const closing = store.close().then(
    () => { settled = true; return null; },
    (error) => { settled = true; return error; },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(store.wal.closed, false);
  assert.throws(() => store.beginTransaction(), /closed/u);

  release.resolve();
  assert.equal(await committing, transaction.commitSeq);
  assert.equal(await closing, failure);
  assert.equal(settled, true);
  assert.equal(store.transactions.activeTransactions, 0);
  assert.equal(store.wal.closed, false);
  await store.close();
  assert.equal(store.wal.closed, true);

  store = await LSMStore.open(directory, options);
  assert.equal((await store.get('before-close')).toString(), 'durable');
  assert.equal((await store.get('closing-transaction')).toString(), 'queued-transaction');
  await store.close();
  await assertNoTemporaryArtifacts(root);
});
