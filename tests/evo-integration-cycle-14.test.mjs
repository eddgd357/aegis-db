import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { AegisEngine } from '../src/engine/index.mjs';
import {
  createFullBackup,
  createIncrementalBackup,
  restoreBackup,
  verifyBackup,
} from '../src/ops/backup.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';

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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c14-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

/** @param {() => boolean} predicate @param {string} message */
async function waitFor(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(5);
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

/** @param {TSDB} db @param {number} start @param {number} end */
function flattenedSeries(db, start, end) {
  return db.query([], start, end).map((series) => ({
    labels: series.labels,
    samples: series.samples.map((sample) => [sample.timestamp, sample.value]),
  }));
}

test('HTTP TSDB batch failures roll back partial WAL writes before retry and reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'http-tsdb-wal-rollback');
  const directory = join(root, 'engine');
  let engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  const http = await engine.startHTTP({ port: 0 });
  const handle = engine.tsdb._wal._handle;
  const write = handle.write.bind(handle);
  const failure = new Error('Cycle 14 integrated TSDB partial write');
  let fail = true;
  handle.write = async (bytes, offset, length, position) => {
    if (fail) {
      fail = false;
      await write(bytes, offset, Math.min(17, length), position);
      throw failure;
    }
    return write(bytes, offset, length, position);
  };

  const rejected = await request(http.port, 'POST', '/api/v1/tsdb/ingest', {
    samples: [
      { metric: 'c14_wal', labels: { host: 'a' }, timestamp: 1, value: 10 },
      { metric: 'c14_wal', labels: { host: 'b' }, timestamp: 2, value: 20 },
    ],
  });
  assert.equal(rejected.status, 500);
  assert.equal(rejected.body.code, 'INTERNAL_ERROR');
  assert.deepEqual(engine.tsdb.query([], 0, 10), []);
  assert.equal((await fs.stat(engine.tsdb._wal.path)).size, 0);
  handle.write = write;

  const healthy = await request(http.port, 'POST', '/api/v1/tsdb/ingest', {
    samples: [
      { metric: 'c14_wal', labels: { host: 'a' }, timestamp: 1, value: 10 },
      { metric: 'c14_wal', labels: { host: 'b' }, timestamp: 2, value: 20 },
    ],
  });
  assert.equal(healthy.status, 201);
  const expected = flattenedSeries(engine.tsdb, 0, 10);
  assert.equal(expected.length, 2);
  await engine.close();

  engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  assert.deepEqual(flattenedSeries(engine.tsdb, 0, 10), expected);
  assert.equal(engine.tsdb.stats().walRecoveredRecords, 0);
  assert.equal(engine.tsdb.stats().blockCount, 1);
  const reopenedHTTP = await engine.startHTTP({ port: 0 });
  const query = await request(reopenedHTTP.port, 'POST', '/api/v1/promql/query', {
    query: 'sum(c14_wal)', time: 2,
  });
  assert.equal(query.status, 200);
  assert.equal(query.body.data.result[0].value[1], '30');
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('structural series identities survive tombstone compaction checkpoint and PromQL reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'series-identity-checkpoint');
  const directory = join(root, 'engine');
  const ordinary = { a: '1', b: '2' };
  const structural = { 'a="1",b': '2' };
  let engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  let restored = null;
  t.after(async () => {
    await restored?.close().catch(() => undefined);
    await engine.close().catch(() => undefined);
  });
  await engine.ingest('c14_structural', ordinary, 1, 10);
  await engine.ingest('c14_structural', structural, 1, 20);
  await engine.ingest('c14_structural', ordinary, 2, 30);
  await engine.ingest('c14_structural', structural, 2, 40);
  await engine.tsdb.flush();
  assert.equal(engine.tsdb.query([], 0, 10).length, 2);

  const deleted = await engine.tsdb.deleteSeries([
    { label: 'a="1",b', operator: '=', value: '2' },
  ], 0, 2);
  assert.equal(deleted, 1);
  await engine.tsdb.compact();
  assert.deepEqual(flattenedSeries(engine.tsdb, 0, 10), [{
    labels: { __name__: 'c14_structural', ...ordinary },
    samples: [[1, 10], [2, 30]],
  }]);
  await engine.close();

  engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  assert.deepEqual(flattenedSeries(engine.tsdb, 0, 10), [{
    labels: { __name__: 'c14_structural', ...ordinary },
    samples: [[1, 10], [2, 30]],
  }]);
  await engine.ingest('c14_structural', structural, 3, 50);
  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  await engine.close();

  restored = await AegisEngine.open(checkpoint.directory, ENGINE_OPTIONS);
  const series = restored.tsdb.query([], 0, 10);
  assert.equal(series.length, 2);
  assert.deepEqual(new Set(series.map((entry) => entry.samples.map((sample) => sample.value).flat())),
    new Set([[10, 30], [50]]));
  const http = await restored.startHTTP({ port: 0 });
  const query = await request(http.port, 'POST', '/api/v1/promql/query', {
    query: 'sum(c14_structural)', time: 3,
  });
  assert.equal(query.status, 200);
  assert.equal(query.body.data.result[0].value[1], '80');
  await restored.close();
  restored = null;
  await assertNoTemporaryArtifacts(root);
});

test('checkpoint capture errors clean staging and retry with exact B+Tree TSDB and column data', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'checkpoint-column-retry');
  const directory = join(root, 'engine');
  const options = { ...ENGINE_OPTIONS, btree: true };
  let engine = await AegisEngine.open(directory, options);
  let restored = null;
  t.after(async () => {
    await restored?.close().catch(() => undefined);
    await engine.close().catch(() => undefined);
  });
  await engine.put('c14:checkpoint', 'lsm-value');
  await engine.btree.put('c14:checkpoint', 'tree-value');
  await engine.ingest('c14_checkpoint', { host: 'a' }, 1, 12.5);
  await engine.writeColumnFile('measurements.agcf', {
    id: 'int32', value: 'float64', active: 'bool',
  }, [
    { id: 1, value: 1, active: true },
    { id: 2, value: NaN, active: false },
    { id: 3, value: 3, active: true },
  ], { rowGroupSize: 2, pageSize: 1, bloomFilters: true });
  const reader = await engine.openColumnFile('measurements.agcf');
  const selected = await reader.scan({ predicate: { column: 'value', op: 'not in', value: [1, 3] } });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].id, 2);
  assert.ok(Number.isNaN(selected[0].value));
  await assert.rejects(reader.scan({
    predicate: { column: 'value', op: '__proto__', value: 1 },
  }), /unsupported predicate/);
  assert.equal(await reader.verifyChecksum(), true);
  await reader.close();

  const destination = join(root, 'checkpoint');
  const capture = engine.btree.checkpoint.bind(engine.btree);
  const failure = new Error('Cycle 14 integrated B+Tree capture failure');
  let fail = true;
  engine.btree.checkpoint = async (...args) => {
    if (fail) {
      fail = false;
      throw failure;
    }
    return capture(...args);
  };
  await assert.rejects(engine.checkpoint(destination), (error) => error === failure);
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
  await assertNoTemporaryArtifacts(root);
  const checkpoint = await engine.checkpoint(destination);
  assert.ok(checkpoint.files.includes('btree.agb'));
  assert.ok(checkpoint.files.includes('columns/measurements.agcf'));
  await engine.close();

  restored = await AegisEngine.open(checkpoint.directory, options);
  assert.equal((await restored.get('c14:checkpoint')).toString(), 'lsm-value');
  assert.equal((await restored.btree.get('c14:checkpoint')).toString(), 'tree-value');
  assert.deepEqual(flattenedSeries(restored.tsdb, 0, 2), [{
    labels: { __name__: 'c14_checkpoint', host: 'a' }, samples: [[1, 12.5]],
  }]);
  const restoredReader = await restored.openColumnFile('measurements.agcf');
  const restoredRows = await restoredReader.scan({
    predicate: { column: 'value', op: 'not in', value: [1, 3] },
  });
  assert.equal(restoredRows.length, 1);
  assert.ok(Number.isNaN(restoredRows[0].value));
  assert.equal(await restoredReader.verifyChecksum(), true);
  await restoredReader.close();
  await restored.close();
  restored = null;
  await assertNoTemporaryArtifacts(root);
});

test('engine close drains TSDB writes stops ingress and retries a failed WAL close', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'ordered-tsdb-close-retry');
  const directory = join(root, 'engine');
  const options = { ...ENGINE_OPTIONS, btree: true };
  let engine = await AegisEngine.open(directory, options);
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('before-close', 'persistent');
  await engine.btree.put('before-close', 'persistent');
  const http = await engine.startHTTP({ port: 0 });
  const appendBatch = engine.tsdb._wal.appendBatch.bind(engine.tsdb._wal);
  const started = deferred();
  const release = deferred();
  let hold = true;
  engine.tsdb._wal.appendBatch = async (...args) => {
    if (hold) {
      hold = false;
      started.resolve();
      await release.promise;
    }
    return appendBatch(...args);
  };
  const ingesting = engine.ingest('c14_close', { host: 'a' }, 1, 42);
  await started.promise;
  let closeSettled = false;
  let closeError = null;
  const closing = engine.close().catch((error) => { closeError = error; })
    .finally(() => { closeSettled = true; });
  await waitFor(() => !http.server.listening, 'HTTP ingress did not stop before component close');
  assert.equal(closeSettled, false);
  assert.equal(engine.store.closed, false);
  assert.equal(engine.btree.closed, false);
  const close = engine.tsdb._wal.close.bind(engine.tsdb._wal);
  const failure = new Error('Cycle 14 integrated TSDB close failure');
  let fail = true;
  engine.tsdb._wal.close = async () => {
    if (fail) {
      fail = false;
      throw failure;
    }
    return close();
  };
  release.resolve();
  await ingesting;
  await closing;
  assert.equal(closeError, failure);
  assert.equal(closeSettled, true);
  assert.equal(engine.store.closed, true);
  assert.equal(engine.btree.closed, true);
  assert.equal(engine.tsdb.stats().closed, false);
  assert.notEqual(engine.tsdb._wal._handle, null);
  await engine.tsdb.close();
  assert.equal(engine.tsdb.stats().closed, true);

  engine = await AegisEngine.open(directory, options);
  assert.equal((await engine.get('before-close')).toString(), 'persistent');
  assert.equal((await engine.btree.get('before-close')).toString(), 'persistent');
  assert.deepEqual(flattenedSeries(engine.tsdb, 0, 2), [{
    labels: { __name__: 'c14_close', host: 'a' }, samples: [[1, 42]],
  }]);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('failed incremental restore removes staging and retry reopens exact independent state', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'incremental-restore-retry');
  const store = await LSMStore.open(join(root, 'source-lsm'), QUIET_LSM);
  const db = await TSDB.open(join(root, 'source-tsdb'), QUIET_TSDB);
  let restoredStore = null;
  let restoredDB = null;
  t.after(async () => {
    await restoredDB?.close().catch(() => undefined);
    await restoredStore?.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  await store.put('obsolete', 'remove-me');
  await store.put('retained', 'base');
  await db.ingest('c14_restore', { host: 'a' }, 1, 10);
  await db.flush();
  const full = await createFullBackup(store, db, join(root, 'full'));
  await store.delete('obsolete');
  await store.put('later', 'incremental');
  await db.ingest('c14_restore', { host: 'a' }, 2, 20);
  const incremental = await createIncrementalBackup(
    store, db, full.directory, join(root, 'incremental'),
  );
  assert.equal((await verifyBackup(incremental.directory)).valid, true);
  const expected = flattenedSeries(db, 0, 10);

  const destination = join(root, 'restored');
  const failure = new Error('Cycle 14 integrated restore publication failure');
  const rename = fs.rename.bind(fs);
  let fail = true;
  const renameMock = t.mock.method(fs, 'rename', async (source, target) => {
    if (fail && String(source).includes('.backup-tmp')
      && basename(String(target)) === 'head.wal' && String(target).includes('tsdb')) {
      fail = false;
      throw failure;
    }
    return rename(source, target);
  });
  await assert.rejects(restoreBackup(incremental.directory, destination), (error) => error === failure);
  renameMock.mock.restore();
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
  await assertNoTemporaryArtifacts(root);

  const restored = await restoreBackup(incremental.directory, destination);
  restoredStore = await LSMStore.open(restored.lsmDir, QUIET_LSM);
  restoredDB = await TSDB.open(restored.tsdbDir, QUIET_TSDB);
  assert.equal(await restoredStore.get('obsolete'), null);
  assert.equal((await restoredStore.get('retained')).toString(), 'base');
  assert.equal((await restoredStore.get('later')).toString(), 'incremental');
  assert.deepEqual(flattenedSeries(restoredDB, 0, 10), expected);
  await restoredStore.put('restore-only', 'independent');
  assert.equal(await store.get('restore-only'), null);
  assert.equal((await store.get('later')).toString(), 'incremental');
  await restoredDB.close();
  await restoredStore.close();
  restoredDB = null;
  restoredStore = null;
  await assertNoTemporaryArtifacts(root);
});
