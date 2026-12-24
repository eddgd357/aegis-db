import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { TelemetryService } from '../examples/iot-telemetry/telemetry-service.mjs';
import { startTelemetryServer } from '../examples/iot-telemetry/server.mjs';
import { NotesService } from '../examples/semantic-notes/notes-service.mjs';
import { startNotesServer } from '../examples/semantic-notes/server.mjs';
import { AegisEngine } from '../src/engine/index.mjs';
import { DirectoryLockError } from '../src/storage/lsm-store.mjs';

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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c13-${name}-`));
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
  const deadline = Date.now() + 2000;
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

test('HTTP group-commit failure rolls back every write and checkpoint failure cleans staging', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'http-group-commit-checkpoint');
  const directory = join(root, 'engine');
  const options = {
    ...ENGINE_OPTIONS,
    search: true,
    cdc: { syncOnWrite: false },
    lsm: { ...QUIET_LSM, syncOnWrite: true, groupCommit: true },
  };
  let engine = await AegisEngine.open(directory, options);
  t.after(() => engine.close().catch(() => undefined));
  const http = await engine.startHTTP({ port: 0 });
  const initialSize = engine.store.wal.size;
  const handle = engine.store.wal._handle;
  const write = handle.write.bind(handle);
  const failure = new Error('Cycle 13 integrated group-commit failure');
  let fail = true;
  handle.write = async (bytes, ...args) => {
    const contents = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (fail && contents.includes(Buffer.from('reject-b'))) {
      fail = false;
      throw failure;
    }
    return write(bytes, ...args);
  };

  const writeStarted = deferred();
  const finishPendingWrite = deferred();
  const pendingWrite = engine.store._enqueueWrite(async () => {
    writeStarted.resolve();
    await finishPendingWrite.promise;
  });
  await writeStarted.promise;
  const rejectedRequests = Promise.all([
    request(http.port, 'PUT', '/api/v1/kv/group-a', { value: 'reject-a' }),
    request(http.port, 'PUT', '/api/v1/kv/group-b', { value: 'reject-b' }),
  ]);
  await waitFor(
    () => engine.store._groupCommitQueue.length === 2,
    'HTTP writes did not join one group commit',
  );
  finishPendingWrite.resolve();
  await pendingWrite;
  const rejected = await rejectedRequests;
  handle.write = write;
  assert.deepEqual(rejected.map((result) => result.status), [500, 500]);
  assert.ok(rejected.every((result) => result.body.code === 'INTERNAL_ERROR'));
  assert.equal(await engine.get('group-a'), null);
  assert.equal(await engine.get('group-b'), null);
  assert.equal(engine.store.wal.size, initialSize);
  assert.equal((await fs.stat(engine.store.wal.path)).size, initialSize);
  assert.deepEqual(engine.cdc.read(), []);
  assert.equal(engine.stats().cdcPendingOutbox, 0);

  const healthy = await request(http.port, 'PUT', '/api/v1/kv/healthy', { value: 'durable' });
  assert.equal(healthy.status, 200);
  assert.equal((await engine.get('healthy')).toString(), 'durable');
  assert.deepEqual(engine.cdc.read().map((event) => event.key), ['healthy']);

  const destination = join(root, 'checkpoint');
  const save = engine.search.save.bind(engine.search);
  engine.search.save = async () => { throw new Error('Cycle 13 checkpoint save failure'); };
  await assert.rejects(engine.checkpoint(destination), /Cycle 13 checkpoint save failure/u);
  engine.search.save = save;
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
  await assertNoTemporaryArtifacts(root);
  const checkpoint = await engine.checkpoint(destination);
  await engine.close();

  engine = await AegisEngine.open(checkpoint.directory, options);
  assert.equal(await engine.get('group-a'), null);
  assert.equal(await engine.get('group-b'), null);
  assert.equal((await engine.get('healthy')).toString(), 'durable');
  assert.deepEqual(engine.cdc.read().map((event) => event.key), ['healthy']);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('partial protocol startup rolls back every listener and leaves the engine usable', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'protocol-startup-rollback');
  const engine = await AegisEngine.open(join(root, 'engine'), ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', resolve);
  });
  const started = [];
  const startServer = engine.startServer.bind(engine);
  engine.startServer = async (...args) => {
    const server = await startServer(...args);
    started.push(server);
    return server;
  };

  await assert.rejects(engine.startServers({
    http: { port: 0 },
    resp: { port: 0 },
    rpc: { port: blocker.address().port },
  }), (error) => error.code === 'EADDRINUSE');
  assert.equal(started.length, 2);
  assert.ok(started.every((server) => server.server.listening === false));
  assert.equal(engine.http, null);
  assert.equal(engine.resp, null);
  assert.equal(engine.rpc, null);
  await new Promise((resolve, reject) => {
    blocker.close((error) => error ? reject(error) : resolve());
  });

  await engine.put('after-rollback', 'available');
  assert.equal((await engine.get('after-rollback')).toString(), 'available');
  await engine.startServers({ http: { port: 0 }, resp: { port: 0 }, rpc: { port: 0 } });
  assert.equal(engine.http.server.listening, true);
  assert.equal(engine.resp.server.listening, true);
  assert.equal(engine.rpc.server.listening, true);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('unified close stops protocols and components before retryable directory-lock release', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'ordered-lock-retry');
  const directory = join(root, 'engine');
  const options = {
    ...ENGINE_OPTIONS,
    btree: true,
    cdc: true,
    lsm: { ...QUIET_LSM, closeFlush: false },
  };
  let engine = await AegisEngine.open(directory, options);
  const store = engine.store;
  t.after(() => store.close().catch(() => undefined));
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('before-close', 'persistent');
  await engine.startServers({ http: { port: 0 }, resp: { port: 0 }, rpc: { port: 0 } });
  const servers = [engine.http, engine.resp, engine.rpc];
  const handle = store._lockHandle;
  const close = handle.close.bind(handle);
  const failure = new Error('Cycle 13 integrated lock close failure');
  let fail = true;
  handle.close = async () => {
    if (fail) {
      fail = false;
      throw failure;
    }
    return close();
  };

  await assert.rejects(engine.close(), (error) => error === failure);
  assert.ok(servers.every((server) => server.server.listening === false));
  assert.equal(engine.cdc.closed, true);
  assert.equal(engine.tsdb.stats().closed, true);
  assert.equal(engine.btree.closed, true);
  assert.equal(store.closed, true);
  assert.equal(store._lockHandle, handle);
  await fs.access(join(directory, 'lsm', 'LOCK'));
  await assert.rejects(AegisEngine.open(directory, options), DirectoryLockError);

  await store.close();
  assert.equal(store._lockHandle, null);
  await assert.rejects(fs.access(join(directory, 'lsm', 'LOCK')), { code: 'ENOENT' });
  engine = await AegisEngine.open(directory, options);
  assert.equal((await engine.get('before-close')).toString(), 'persistent');
  await engine.put('after-reopen', 'available');
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('IoT HTTP errors propagate and ordered close drains queued ingestion before reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'iot-ordered-close');
  const directory = join(root, 'iot');
  let now = 2000;
  const serviceOptions = {
    now: () => now,
    syncOnWrite: false,
    rollups: false,
    alerts: false,
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
  };
  const demo = await startTelemetryServer({ directory, port: 0, service: serviceOptions });
  t.after(() => demo.close().catch(() => undefined));
  const ingest = demo.service.engine.tsdb.ingest.bind(demo.service.engine.tsdb);
  let fail = true;
  demo.service.engine.tsdb.ingest = async (...args) => {
    if (fail) {
      fail = false;
      throw new Error('Cycle 13 IoT ingestion failure');
    }
    return ingest(...args);
  };
  const rejected = await request(demo.server.port, 'POST', '/api/ingest', {
    metric: 'temperature', labels: { sensor: 'a' }, timestamp: 1000, value: 10,
  });
  assert.equal(rejected.status, 500);
  assert.equal(rejected.body.code, 'INTERNAL_ERROR');
  assert.deepEqual(await demo.service.query('temperature', {}, 0, 1000), []);

  const healthy = await request(demo.server.port, 'POST', '/api/ingest', {
    metric: 'temperature', labels: { sensor: 'a' }, timestamp: 1000, value: 20,
  });
  assert.equal(healthy.status, 201);
  const started = deferred();
  const finish = deferred();
  let hold = true;
  demo.service.engine.tsdb.ingest = async (...args) => {
    if (hold) {
      hold = false;
      started.resolve();
      await finish.promise;
    }
    return ingest(...args);
  };
  const ingesting = demo.service.ingest('temperature', { sensor: 'a' }, 3000, 30);
  await started.promise;
  let closeSettled = false;
  const closing = demo.close().then(() => { closeSettled = true; });
  await waitFor(() => demo.service.closed, 'IoT service did not begin closing');
  assert.equal(demo.server.server.listening, false);
  assert.equal(closeSettled, false);
  assert.equal(demo.service.engine.store.closed, false);
  finish.resolve();
  await Promise.all([ingesting, closing]);
  assert.equal(demo.service.engine.store.closed, true);

  const reopened = await TelemetryService.open(directory, serviceOptions);
  t.after(() => reopened.close().catch(() => undefined));
  const series = await reopened.query('temperature', { sensor: 'a' }, 0, 3000);
  assert.deepEqual(series[0].samples, [
    { timestamp: 1000, value: 20 },
    { timestamp: 3000, value: 30 },
  ]);
  await reopened.close();
  await assertNoTemporaryArtifacts(root);
});

test('semantic-notes write errors propagate and close drains queued indexed mutations', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'notes-ordered-close');
  const directory = join(root, 'notes');
  const serviceOptions = {
    now: () => 1000,
    syncOnWrite: false,
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
  };
  const demo = await startNotesServer({ directory, port: 0, service: serviceOptions });
  t.after(() => demo.close().catch(() => undefined));
  const put = demo.service.engine.store.put.bind(demo.service.engine.store);
  let fail = true;
  demo.service.engine.store.put = async (...args) => {
    if (fail) {
      fail = false;
      throw new Error('Cycle 13 notes persistence failure');
    }
    return put(...args);
  };
  const rejected = await request(demo.server.port, 'POST', '/api/notes', {
    id: 'retry', title: 'Retry after persistence failure', content: 'No partial index update.',
  });
  assert.equal(rejected.status, 500);
  assert.equal(rejected.body.code, 'INTERNAL_ERROR');
  assert.equal(await demo.service.getNote('retry'), null);

  const healthy = await request(demo.server.port, 'POST', '/api/notes', {
    id: 'retry', title: 'Persistent note', content: 'Recovered write.', tags: ['durable'],
  });
  assert.equal(healthy.status, 201);
  const started = deferred();
  const finish = deferred();
  let hold = true;
  demo.service.engine.store.put = async (...args) => {
    if (hold) {
      hold = false;
      started.resolve();
      await finish.promise;
    }
    return put(...args);
  };
  const creating = demo.service.createNote({
    id: 'closing', title: 'Closing note', content: 'Queued before shutdown.', tags: ['shutdown'],
  });
  await started.promise;
  let closeSettled = false;
  const closing = demo.close().then(() => { closeSettled = true; });
  await waitFor(() => demo.service.closed, 'notes service did not begin closing');
  assert.equal(demo.server.server.listening, false);
  assert.equal(closeSettled, false);
  assert.equal(demo.service.engine.store.closed, false);
  finish.resolve();
  await Promise.all([creating, closing]);
  assert.equal(demo.service.engine.store.closed, true);

  const reopened = await NotesService.open(directory, serviceOptions);
  t.after(() => reopened.close().catch(() => undefined));
  assert.equal((await reopened.requireNote('retry')).title, 'Persistent note');
  assert.equal((await reopened.requireNote('closing')).content, 'Queued before shutdown.');
  const found = await reopened.searchNotes('shutdown', { mode: 'keyword' });
  assert.deepEqual(found.results.map((entry) => entry.id), ['closing']);
  await reopened.close();
  await assertNoTemporaryArtifacts(root);
});
