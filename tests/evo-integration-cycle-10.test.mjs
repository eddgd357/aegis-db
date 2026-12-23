import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as immediate } from 'node:timers/promises';

import { GameService } from '../examples/game-backend/game-service.mjs';
import { startGameServer } from '../examples/game-backend/server.mjs';
import { AegisEngine } from '../src/engine/index.mjs';
import { createFullBackup, restoreBackup, verifyBackup } from '../src/ops/backup.mjs';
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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c10-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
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

/** @param {import('../src/tsdb/tsdb.mjs').TSDB} db */
function samples(db) {
  return db.query([], 0, 10_000).map((series) => ({
    labels: series.labels,
    samples: series.samples.map((sample) => [sample.timestamp, sample.value]),
  }));
}

test('HTTP flush errors preserve post-truncation TSDB blocks and later requests and reopen stay consistent', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'http-late-wal-reset');
  const directory = join(root, 'engine');
  let engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  const http = await engine.startHTTP({ port: 0 });
  const ingestion = await request(http.port, 'POST', '/api/v1/tsdb/ingest', [
    { metric: 'cycle10_flush', labels: { host: 'a' }, timestamp: 1000, value: 10 },
    { metric: 'cycle10_flush', labels: { host: 'a' }, timestamp: 1100, value: 20 },
  ]);
  assert.equal(ingestion.status, 201);
  assert.equal(ingestion.body.ingested, 2);

  const originalOpen = fs.open;
  let injected = false;
  const openMock = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    if (!injected && path === engine.tsdb._wal.path && flags === 'a') {
      injected = true;
      throw new Error('Cycle 10 post-truncation WAL reopen failure');
    }
    return originalOpen(path, flags, ...rest);
  });
  const failed = await request(http.port, 'POST', '/api/v1/admin/flush');
  openMock.mock.restore();
  assert.equal(injected, true);
  assert.equal(failed.status, 500);
  assert.equal(failed.body.code, 'INTERNAL_ERROR');
  assert.equal(engine.tsdb.head.numSamples, 0);
  assert.equal(engine.tsdb.blocks.length, 1);
  assert.equal((await fs.readFile(engine.tsdb._wal.path)).length, 0);
  assert.deepEqual(samples(engine.tsdb), [{
    labels: { __name__: 'cycle10_flush', host: 'a' },
    samples: [[1000, 10], [1100, 20]],
  }]);

  const rejectedWrite = await request(http.port, 'POST', '/api/v1/tsdb/ingest', {
    metric: 'cycle10_flush', labels: { host: 'a' }, timestamp: 1200, value: 30,
  });
  assert.equal(rejectedWrite.status, 500);
  assert.equal(rejectedWrite.body.code, 'INTERNAL_ERROR');
  const query = await request(http.port, 'POST', '/api/v1/promql/query', {
    query: 'sum(cycle10_flush)', time: 2000,
  });
  assert.equal(query.status, 200);
  assert.equal(query.body.data.resultType, 'vector');
  assert.equal(Number(query.body.data.result[0].value[1]), 20);
  await engine.close();

  engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  const reopenedHttp = await engine.startHTTP({ port: 0 });
  const retry = await request(reopenedHttp.port, 'POST', '/api/v1/tsdb/ingest', {
    metric: 'cycle10_flush', labels: { host: 'a' }, timestamp: 1200, value: 30,
  });
  assert.equal(retry.status, 201);
  assert.deepEqual(samples(engine.tsdb), [{
    labels: { __name__: 'cycle10_flush', host: 'a' },
    samples: [[1000, 10], [1100, 20], [1200, 30]],
  }]);
  assert.equal(engine.tsdb.stats().walRecoveredRecords, 0);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('compaction cleanup failures survive coordinated checkpoints without duplicate recovered blocks', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'compaction-checkpoint-recovery');
  const directory = join(root, 'engine');
  let engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  await engine.ingest('cycle10_compaction', { host: 'a' }, 1000, 10);
  await engine.tsdb.flush();
  const firstParent = engine.tsdb.blocks[0];
  await engine.ingest('cycle10_compaction', { host: 'a' }, 1100, 20);
  await engine.tsdb.flush();
  const secondParent = engine.tsdb.blocks.find((block) => block !== firstParent);

  const originalRemove = fs.rm;
  const removeMock = t.mock.method(fs, 'rm', async (path, options) => {
    if (path === firstParent.directory) throw new Error('Cycle 10 parent removal failure');
    return originalRemove(path, options);
  });
  await assert.rejects(engine.tsdb.compact(), /Cycle 10 parent removal failure/u);
  removeMock.mock.restore();
  assert.equal(engine.tsdb.blocks.length, 1);
  const replacement = engine.tsdb.blocks[0];
  assert.deepEqual(new Set(replacement.parents), new Set([firstParent.id, secondParent.id]));
  await fs.access(firstParent.directory);
  await assert.rejects(fs.stat(secondParent.directory), { code: 'ENOENT' });
  const expected = samples(engine.tsdb);
  assert.deepEqual(expected, [{
    labels: { __name__: 'cycle10_compaction', host: 'a' },
    samples: [[1000, 10], [1100, 20]],
  }]);

  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  assert.ok(checkpoint.files.some((path) => path.startsWith('tsdb/block-')));
  await engine.close();
  engine = await AegisEngine.open(checkpoint.directory, ENGINE_OPTIONS);
  assert.equal(engine.tsdb.blocks.length, 1);
  assert.equal(engine.tsdb.blocks[0].id, replacement.id);
  assert.deepEqual(samples(engine.tsdb), expected);
  await assert.rejects(fs.stat(join(engine.tsdb.directory, `block-${firstParent.id}`)), { code: 'ENOENT' });
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('engine shutdown drains column reads propagates close failure and permits handle retry', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'column-close-drain-retry');
  const directory = join(root, 'engine');
  let engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('durable', 'value');
  const rows = Array.from({ length: 8 }, (_unused, id) => ({ id }));
  await engine.writeColumnFile('rows.agcf', { id: 'int32' }, rows, { pageSize: 16 });
  const reader = await engine.openColumnFile('rows.agcf');

  const file = reader._file;
  const originalRead = file.read.bind(file);
  const originalClose = file.close.bind(file);
  const readStarted = deferred();
  const finishRead = deferred();
  let firstRead = true;
  file.read = async (...args) => {
    if (firstRead) {
      firstRead = false;
      readStarted.resolve();
      await finishRead.promise;
    }
    return originalRead(...args);
  };
  const failure = new Error('Cycle 10 column reader close failure');
  let failClose = true;
  file.close = async () => {
    if (failClose) {
      failClose = false;
      throw failure;
    }
    return originalClose();
  };

  const scanning = reader.scan();
  await readStarted.promise;
  let closeSettled = false;
  let closeError = null;
  const closing = engine.close().then(() => { closeSettled = true; }, (error) => {
    closeError = error;
    closeSettled = true;
  });
  while (reader._closePromise === null) await immediate();
  assert.equal(closeSettled, false);
  assert.equal(engine.store.closed, false);
  await assert.rejects(reader.scan(), /closed/u);
  finishRead.resolve();
  assert.deepEqual(await scanning, rows);
  await closing;
  assert.equal(closeError, failure);
  assert.equal(engine.closed, true);
  assert.equal(engine.store.closed, true);
  assert.equal(engine.tsdb.stats().closed, true);
  assert.equal(reader.closed, false);
  assert.equal(engine.columns.stats().readers, 0);

  await reader.close();
  assert.equal(reader.closed, true);
  engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  assert.equal((await engine.get('durable')).toString(), 'value');
  const reopenedReader = await engine.openColumnFile('rows.agcf');
  assert.deepEqual(await reopenedReader.scan(), rows);
  assert.equal(await reopenedReader.verifyChecksum(), true);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('failed backup flush removes staging and an independent retry restores every committed sample', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'backup-flush-cleanup');
  const store = await LSMStore.open(join(root, 'source-lsm'), QUIET_LSM);
  let db = await TSDB.open(join(root, 'source-tsdb'), QUIET_TSDB);
  let restoredStore = null;
  let restoredDb = null;
  t.after(async () => {
    await restoredDb?.close().catch(() => undefined);
    await restoredStore?.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  await store.put('backup-key', 'backup-value');
  await db.ingest('cycle10_backup', { host: 'a' }, 1000, 10);
  await db.ingest('cycle10_backup', { host: 'a' }, 1100, 20);
  const destination = join(root, 'full');

  const originalOpen = fs.open;
  const openMock = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    if (path === db._wal.path && flags === 'a') throw new Error('Cycle 10 backup WAL reopen failure');
    return originalOpen(path, flags, ...rest);
  });
  await assert.rejects(createFullBackup(store, db, destination), /Cycle 10 backup WAL reopen failure/u);
  openMock.mock.restore();
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
  assert.equal(db.head.numSamples, 0);
  assert.equal(db.blocks.length, 1);
  assert.deepEqual(samples(db), [{
    labels: { __name__: 'cycle10_backup', host: 'a' },
    samples: [[1000, 10], [1100, 20]],
  }]);
  await assertNoTemporaryArtifacts(root);

  await db.close();
  db = await TSDB.open(join(root, 'source-tsdb'), QUIET_TSDB);
  const full = await createFullBackup(store, db, destination);
  assert.equal((await verifyBackup(full.directory)).valid, true);
  const restored = await restoreBackup(full.directory, join(root, 'restored'));
  restoredStore = await LSMStore.open(restored.lsmDir, QUIET_LSM);
  restoredDb = await TSDB.open(restored.tsdbDir, QUIET_TSDB);
  assert.equal((await restoredStore.get('backup-key')).toString(), 'backup-value');
  assert.deepEqual(samples(restoredDb), samples(db));
  await restoredStore.put('restore-only', 'independent');
  assert.equal(await store.get('restore-only'), null);
  await assertNoTemporaryArtifacts(root);
});

test('game HTTP corruption errors recover and close drains queued telemetry before persistent reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'game-http-shutdown');
  const directory = join(root, 'game');
  const demo = await startGameServer({
    directory,
    port: 0,
    service: { syncOnWrite: false, lsm: QUIET_LSM, tsdb: QUIET_TSDB },
  });
  t.after(() => demo.close().catch(() => undefined));
  const created = await request(demo.server.port, 'POST', '/api/players', { id: 'alice', gold: 25 });
  assert.equal(created.status, 201);
  const originalPlayer = await demo.service.engine.store.get('game:player:alice');

  await demo.service.engine.store.put('game:player:alice', 'not valid JSON');
  const corrupted = await request(demo.server.port, 'GET', '/api/players/alice');
  assert.equal(corrupted.status, 500);
  assert.equal(corrupted.body.code, 'CORRUPT_PLAYER');
  assert.equal((await request(demo.server.port, 'GET', '/healthz')).status, 200);
  await demo.service.engine.store.put('game:player:alice', originalPlayer);
  const recovered = await request(demo.server.port, 'GET', '/api/players/alice');
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.player.gold, 25);

  const ingestBatch = demo.service.engine.tsdb.ingestBatch.bind(demo.service.engine.tsdb);
  const ingestionStarted = deferred();
  const finishIngestion = deferred();
  let firstBatch = true;
  demo.service.engine.tsdb.ingestBatch = async (...args) => {
    if (firstBatch) {
      firstBatch = false;
      ingestionStarted.resolve();
      await finishIngestion.promise;
    }
    return ingestBatch(...args);
  };
  const connecting = demo.service.connect('alice', { latencyMs: 20, timestamp: 1000 });
  await ingestionStarted.promise;
  const previousTail = demo.service._telemetryTail;
  const disconnecting = demo.service.disconnect('alice', { latencyMs: 40, timestamp: 1100 });
  while (demo.service._telemetryTail === previousTail) await immediate();
  let closeSettled = false;
  const closing = demo.close().then(() => { closeSettled = true; });
  await immediate();
  assert.equal(closeSettled, false);
  assert.equal(demo.service.engine.store.closed, false);
  finishIngestion.resolve();
  await Promise.all([connecting, disconnecting, closing]);
  assert.equal(demo.service.closed, true);
  assert.equal(demo.service.engine.store.closed, true);

  const reopened = await GameService.open(directory, {
    syncOnWrite: false,
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
  });
  t.after(() => reopened.close().catch(() => undefined));
  assert.equal((await reopened.requirePlayer('alice')).gold, 25);
  const telemetry = await reopened.getTelemetry({ end: 1100, windowMs: 1000 });
  assert.equal(telemetry.latencySamples, 2);
  assert.equal(telemetry.averageLatencyMs, 30);
  assert.equal(telemetry.churnTotal, 1);
  assert.equal(telemetry.onlinePlayers, 0);
  await reopened.close();
  await assertNoTemporaryArtifacts(root);
});
