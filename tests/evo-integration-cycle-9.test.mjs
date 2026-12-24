import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as immediate } from 'node:timers/promises';

import { GameService } from '../examples/game-backend/game-service.mjs';
import { AegisEngine } from '../src/engine/index.mjs';
import { LSMStore, StoreClosedError } from '../src/storage/lsm-store.mjs';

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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c9-${name}-`));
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

/** @param {{ port: number }} server @param {string} method @param {string} path @param {unknown} body */
async function request(server, method, path, body) {
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) };
}

test('store close drains every queued transaction commit before closing the WAL', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'transaction-close-drain');
  const directory = join(root, 'store');
  let store = await LSMStore.open(directory, QUIET_LSM);
  t.after(() => store.close().catch(() => undefined));

  const appendStarted = deferred();
  const finishAppend = deferred();
  const append = store.wal.append.bind(store.wal);
  let firstAppend = true;
  store.wal.append = async (...args) => {
    if (firstAppend) {
      firstAppend = false;
      appendStarted.resolve();
      await finishAppend.promise;
    }
    return append(...args);
  };

  const first = store.beginTransaction();
  const second = store.beginTransaction();
  await first.put('first', 'committed-first');
  await second.put('second', 'committed-second');
  const firstCommit = first.commit();
  await appendStarted.promise;
  const secondCommit = second.commit();

  let closeSettled = false;
  const closing = store.close().then(() => { closeSettled = true; });
  await immediate();
  assert.equal(closeSettled, false);
  assert.equal(store.wal.closed, false);
  assert.throws(() => store.put('late', 'rejected'), StoreClosedError);
  assert.throws(() => store.beginTransaction(), /closed/u);

  finishAppend.resolve();
  assert.deepEqual(await Promise.all([firstCommit, secondCommit]), [1, 2]);
  await closing;
  assert.equal(first.state, 'committed');
  assert.equal(second.state, 'committed');
  assert.equal(store.closed, true);
  assert.equal(store.wal.closed, true);

  store = await LSMStore.open(directory, QUIET_LSM);
  assert.equal((await store.get('first')).toString(), 'committed-first');
  assert.equal((await store.get('second')).toString(), 'committed-second');
  assert.equal(await store.put('after-reopen', 'sequence-three'), 3);
  assert.equal((await store.get('after-reopen')).toString(), 'sequence-three');
  await store.close();
  await assertNoTemporaryArtifacts(root);
});

test('engine recovery ignores stale flushed WAL records and preserves CDC checkpoint consistency', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'stale-wal-checkpoint');
  const directory = join(root, 'engine');
  const options = {
    ...ENGINE_OPTIONS,
    lsm: { ...QUIET_LSM, closeFlush: false },
    cdc: true,
  };
  let engine = await AegisEngine.open(directory, options);
  t.after(() => engine.close().catch(() => undefined));

  await engine.put('versioned', 'old');
  const staleWal = engine.store.wal.path;
  const savedWal = join(root, 'stale.wal');
  await fs.copyFile(staleWal, savedWal);
  await engine.store.flush();
  await engine.put('versioned', 'new');
  await engine.store.flush();
  await engine.put('wal-only', 'tail');
  const recoveredSequence = engine.store.lastSequence;
  await engine.close();

  await fs.copyFile(savedWal, staleWal);
  engine = await AegisEngine.open(directory, options);
  assert.equal((await engine.get('versioned')).toString(), 'new');
  assert.equal((await engine.get('wal-only')).toString(), 'tail');
  assert.equal(engine.store.lastSequence, recoveredSequence);
  assert.equal(engine.cdc.read().length, 3, 'recovery must not duplicate the mirrored feed');
  const transaction = engine.store.beginTransaction();
  await transaction.put('transactional', 'mirrored');
  const transactionSequence = await transaction.commit();
  assert.equal(transactionSequence, recoveredSequence + 1);
  assert.equal(engine.cdc.read().at(-1).key, 'transactional');
  assert.equal(engine.cdc.read().at(-1).metadata.sequence, transactionSequence);
  const batchSequence = await engine.writeBatch([
    { type: 'put', key: 'versioned', value: 'latest' },
    { type: 'put', key: 'after-recovery', value: 'sequence-five' },
  ], { transactionId: 'cycle-9-recovery' });
  assert.ok(engine.cdc.read().every((event) => event.metadata.sequence <= batchSequence));
  assert.ok(engine.cdc.read().slice(-2).every((event) => event.transactionId === 'cycle-9-recovery'));

  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  await engine.close();
  engine = await AegisEngine.open(checkpoint.directory, options);
  assert.equal((await engine.get('versioned')).toString(), 'latest');
  assert.equal((await engine.get('wal-only')).toString(), 'tail');
  assert.equal((await engine.get('after-recovery')).toString(), 'sequence-five');
  assert.equal((await engine.get('transactional')).toString(), 'mirrored');
  assert.equal(engine.store.lastSequence, checkpoint.sequence);
  assert.equal(engine.cdc.read().length, 6);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('failed CDC offset writes preserve durable cursors through HTTP writes checkpoint and reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'cdc-offset-checkpoint');
  const directory = join(root, 'engine');
  const options = { ...ENGINE_OPTIONS, cdc: true };
  let engine = await AegisEngine.open(directory, options);
  t.after(() => engine.close().catch(() => undefined));
  const http = await engine.startHTTP({ port: 0 });
  assert.equal((await request(http, 'PUT', '/api/v1/kv/first', { value: 'one' })).status, 200);
  assert.equal((await request(http, 'PUT', '/api/v1/kv/second', { value: 'two' })).status, 200);

  const consumer = engine.cdc.createConsumer('cycle-9-replica');
  const replica = new Map();
  const replayed = [];
  const apply = (event) => {
    replayed.push(event.lsn);
    replica.set(event.key, event.value);
  };
  assert.equal(await consumer.consume(apply, { limit: 1 }), 1);
  assert.equal(consumer.offset, 1);
  const durableBeforeFailure = await fs.readFile(engine.cdc.offsetsPath, 'utf8');

  const writeOffsets = engine.cdc._writeOffsets;
  let failNextWrite = true;
  engine.cdc._writeOffsets = function injectOffsetFailure() {
    if (failNextWrite) {
      failNextWrite = false;
      throw new Error('injected CDC offset write failure');
    }
    return writeOffsets.call(this);
  };
  await assert.rejects(consumer.consume(apply, { limit: 1 }), /injected CDC offset write failure/u);
  assert.equal(consumer.offset, 1);
  assert.equal(await fs.readFile(engine.cdc.offsetsPath, 'utf8'), durableBeforeFailure);
  assert.deepEqual(consumer.poll().map((event) => event.lsn), [2]);
  assert.equal(await consumer.consume(apply, { limit: 1 }), 1);
  assert.equal(consumer.offset, 2);
  assert.deepEqual(replayed, [1, 2, 2], 'a rejected commit replays exactly the unacknowledged event');
  const durableAtSecondOffset = await fs.readFile(engine.cdc.offsetsPath, 'utf8');

  failNextWrite = true;
  assert.throws(() => engine.cdc.resetConsumer(consumer.group, 0), /injected CDC offset write failure/u);
  assert.equal(consumer.offset, 2);
  assert.equal(await fs.readFile(engine.cdc.offsetsPath, 'utf8'), durableAtSecondOffset);
  engine.cdc.resetConsumer(consumer.group, 1);
  assert.deepEqual(consumer.poll().map((event) => event.lsn), [2]);
  consumer.commit(2);
  assert.deepEqual(replica, new Map([['first', 'one'], ['second', 'two']]));

  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  await engine.close();
  engine = await AegisEngine.open(checkpoint.directory, options);
  const restoredConsumer = engine.cdc.createConsumer('cycle-9-replica');
  assert.equal(restoredConsumer.offset, 2);
  assert.deepEqual(restoredConsumer.poll(), []);
  assert.equal((await engine.get('first')).toString(), 'one');
  assert.equal((await engine.get('second')).toString(), 'two');
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('B+Tree close failure propagates after other components close and its file handle can retry', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'btree-close-retry');
  const directory = join(root, 'engine');
  const options = { ...ENGINE_OPTIONS, btree: true };
  let engine = await AegisEngine.open(directory, options);
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('lsm-key', 'durable-lsm');
  await engine.btree.put('btree-key', 'durable-btree');
  await engine.ingest('close_metric', {}, 1000, 12);
  await engine.writeColumnFile('rows.agcf', { id: 'int32' }, [{ id: 9 }]);
  const reader = await engine.openColumnFile('rows.agcf');

  const pageFile = engine.btree.pageFile;
  t.after(() => pageFile.close().catch(() => undefined));
  const handle = pageFile._handle;
  const closeHandle = handle.close.bind(handle);
  const failure = new Error('injected B+Tree page close failure');
  let fail = true;
  let physicalCloses = 0;
  handle.close = async () => {
    if (fail) {
      fail = false;
      throw failure;
    }
    physicalCloses += 1;
    return closeHandle();
  };

  await assert.rejects(engine.close(), (error) => error === failure);
  assert.equal(engine.closed, true);
  assert.equal(engine.store.closed, true);
  assert.equal(engine.tsdb.stats().closed, true);
  assert.equal(reader.closed, true);
  assert.equal(pageFile.closed, false);
  await pageFile.close();
  assert.equal(pageFile.closed, true);
  assert.equal(physicalCloses, 1);
  await assertNoTemporaryArtifacts(root);

  engine = await AegisEngine.open(directory, options);
  assert.equal((await engine.get('lsm-key')).toString(), 'durable-lsm');
  assert.equal((await engine.btree.get('btree-key')).toString(), 'durable-btree');
  assert.deepEqual(engine.tsdb.query([], 0, 2000)[0].samples, [{ timestamp: 1000, value: 12 }]);
  const restoredReader = await engine.openColumnFile('rows.agcf');
  assert.deepEqual(await restoredReader.scan(), [{ id: 9 }]);
  await engine.close();
  assert.equal(restoredReader.closed, true);
  await assertNoTemporaryArtifacts(root);
});

test('game telemetry failures do not publish presence or churn and queued retries survive reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'game-telemetry-retry');
  const directory = join(root, 'game');
  const options = { syncOnWrite: false, lsm: QUIET_LSM, tsdb: QUIET_TSDB };
  let game = await GameService.open(directory, options);
  t.after(() => game.close().catch(() => undefined));
  await game.createPlayer('alice');

  const ingestBatch = game.engine.tsdb.ingestBatch.bind(game.engine.tsdb);
  const failure = new Error('injected telemetry WAL failure');
  let fail = true;
  game.engine.tsdb.ingestBatch = async (...args) => {
    if (fail) {
      fail = false;
      throw failure;
    }
    return ingestBatch(...args);
  };
  await assert.rejects(game.connect('alice', { latencyMs: 20, timestamp: 1000 }), (error) => error === failure);
  assert.equal(game.onlinePlayers, 0);
  assert.equal(game.churnTotal, 0);
  assert.equal((await game.getTelemetry({ end: 1000, windowMs: 1000 })).latencySamples, 0);

  await game.connect('alice', { latencyMs: 25, timestamp: 1001 });
  assert.equal(game.onlinePlayers, 1);
  await game.disconnect('alice', { latencyMs: 35, timestamp: 1002 });
  assert.equal(game.onlinePlayers, 0);
  assert.equal(game.churnTotal, 1);
  await game.close();

  game = await GameService.open(directory, options);
  const telemetry = await game.getTelemetry({ end: 1002, windowMs: 1000 });
  assert.equal(telemetry.latencySamples, 2);
  assert.equal(telemetry.averageLatencyMs, 30);
  assert.equal(telemetry.onlinePlayers, 0);
  assert.equal(telemetry.churnTotal, 1);
  assert.equal(game.churnTotal, 1);
  await game.close();
  await assertNoTemporaryArtifacts(root);
});
