import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as immediate } from 'node:timers/promises';

import { AegisEngine } from '../src/engine/index.mjs';
import { GameService } from '../examples/game-backend/game-service.mjs';
import { startGameServer } from '../examples/game-backend/server.mjs';

const QUIET_LSM = Object.freeze({
  backgroundFlush: false,
  backgroundCompaction: false,
  syncOnWrite: false,
});
const QUIET_TSDB = Object.freeze({ syncOnWrite: false });
const ENGINE_OPTIONS = Object.freeze({ lsm: QUIET_LSM, tsdb: QUIET_TSDB });

async function fixture(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c7-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

async function occupyPort(t) {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server;
}

async function assertNoTemporaryArtifacts(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    assert.equal(entry.name.includes('.checkpoint-tmp'), false, `stale checkpoint staging: ${entry.name}`);
    assert.equal(entry.name.includes('.backup-tmp'), false, `stale backup staging: ${entry.name}`);
    assert.equal(entry.name.endsWith('.tmp'), false, `stale temporary file: ${entry.name}`);
    if (entry.isDirectory()) await assertNoTemporaryArtifacts(join(directory, entry.name));
  }
}

async function request(server, method, path, body) {
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length === 0 ? null : JSON.parse(text),
  };
}

test('partial multi-protocol startup rolls back listening servers and preserves engine usability', async (t) => {
  const root = await fixture(t, 'startup-rollback');
  const blocker = await occupyPort(t);
  const engine = await AegisEngine.open(join(root, 'engine'), ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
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
  }), (error) => {
    assert.equal(error.code, 'EADDRINUSE');
    return true;
  });
  assert.equal(started.length, 2);
  assert.ok(started.every((server) => server.server.listening === false));
  assert.deepEqual(engine.servers, { http: null, resp: null, rpc: null });
  assert.equal(blocker.listening, true);

  await engine.put('after-rollback', 'still-open');
  assert.equal((await engine.get('after-rollback')).toString(), 'still-open');
  await engine.startServers({ http: { port: 0 }, resp: { port: 0 }, rpc: { port: 0 } });
  assert.ok(engine.http.server.listening);
  assert.ok(engine.resp.server.listening);
  assert.ok(engine.rpc.server.listening);
  await engine.stopServers();
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('HTTP propagates bounded SQL and PromQL failures and recovers on subsequent queries', async (t) => {
  const root = await fixture(t, 'query-errors');
  const engine = await AegisEngine.open(join(root, 'engine'), {
    ...ENGINE_OPTIONS,
    search: false,
    graph: false,
    vectors: false,
    rtree: false,
  });
  t.after(() => engine.close().catch(() => undefined));
  const http = await engine.startHTTP({ port: 0 });
  await engine.ingest('cycle7_metric', { host: 'local' }, 1000, 7);

  const exact = await request(http, 'POST', '/api/v1/sql', {
    query: 'SELECT 9007199254740993 + 1 AS exact',
  });
  assert.equal(exact.status, 200);
  assert.equal(exact.body.rows[0].exact, '9007199254740994');

  const mixed = await request(http, 'POST', '/api/v1/sql', {
    query: 'SELECT 9007199254740993 + 1.5 AS invalid',
  });
  assert.equal(mixed.status, 400);
  assert.equal(mixed.body.code, 'SQL_QUERY_ERROR');
  assert.match(mixed.body.error, /bigint/u);

  const depth = 1000;
  const nested = await request(http, 'POST', '/api/v1/sql', {
    query: `SELECT ${'('.repeat(depth)}1${')'.repeat(depth)}`,
  });
  assert.equal(nested.status, 400);
  assert.equal(nested.body.code, 'SQL_SYNTAX_ERROR');
  assert.match(nested.body.error, /nesting depth/u);

  const parameterized = await request(http, 'POST', '/api/v1/sql', {
    query: 'SELECT $1 AS value',
    params: [{ safe: true }],
  });
  assert.equal(parameterized.status, 200);
  assert.deepEqual(parameterized.body.rows, [{ value: { safe: true } }]);

  const invalidRange = await request(http, 'POST', '/api/v1/promql/query_range', {
    query: '1',
    start: Number.MAX_SAFE_INTEGER,
    end: Number.MAX_SAFE_INTEGER,
    step: Number.MIN_VALUE,
  });
  assert.equal(invalidRange.status, 400);
  assert.equal(invalidRange.body.code, 'PROMQL_QUERY_ERROR');
  assert.match(invalidRange.body.error, /too small to advance/u);

  const valid = await request(http, 'POST', '/api/v1/promql/query', {
    query: 'cycle7_metric',
    time: 1000,
  });
  assert.equal(valid.status, 200);
  assert.equal(valid.body.data.result[0].value[1], '7');
  assert.equal((await request(http, 'GET', '/readyz')).status, 200);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('close drains a failed checkpoint, removes staging, and permits persistent reopen', async (t) => {
  const root = await fixture(t, 'checkpoint-close');
  const directory = join(root, 'engine');
  const engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('durable', 'before-close');
  engine.graph.addVertex('vertex', 'Document', { rank: 1 });

  const saveStarted = deferred();
  const finishSave = deferred();
  const save = engine.graph.save.bind(engine.graph);
  engine.graph.save = async (path) => {
    if (!path.includes('.checkpoint-tmp')) return save(path);
    saveStarted.resolve();
    await finishSave.promise;
    await save(path);
    throw new Error('injected checkpoint publication failure');
  };
  const checkpointDirectory = join(root, 'checkpoint');
  const checkpoint = engine.checkpoint(checkpointDirectory);
  await saveStarted.promise;
  const closing = engine.close();
  await immediate();
  assert.equal(engine.store.closed, false);
  finishSave.resolve();

  await assert.rejects(checkpoint, /injected checkpoint publication failure/u);
  await closing;
  assert.equal(engine.closed, true);
  assert.equal(engine.store.closed, true);
  assert.equal(engine.tsdb.stats().closed, true);
  await assert.rejects(fs.stat(checkpointDirectory), { code: 'ENOENT' });
  await assertNoTemporaryArtifacts(root);

  const reopened = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => reopened.close().catch(() => undefined));
  assert.equal((await reopened.get('durable')).toString(), 'before-close');
  assert.equal(reopened.graph.getVertex('vertex').properties.rank, 1);
  await reopened.close();
  await assertNoTemporaryArtifacts(root);
});

test('component close failures preserve the first error while draining readers and stores', async (t) => {
  const root = await fixture(t, 'component-errors');
  const directory = join(root, 'engine');
  const engine = await AegisEngine.open(directory, {
    ...ENGINE_OPTIONS,
    btree: true,
    cdc: true,
  });
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('durable', 'value');
  await engine.writeColumnFile('rows.agcf', { id: 'int32' }, [{ id: 1 }]);
  const reader = await engine.openColumnFile('rows.agcf');

  const cdcFailure = new Error('injected CDC close failure');
  const storeFailure = new Error('injected store close failure');
  const events = [];
  const closeCDC = engine.cdc.close.bind(engine.cdc);
  engine.cdc.close = async () => {
    events.push('cdc');
    await closeCDC();
    throw cdcFailure;
  };
  const closeStore = engine.store.close.bind(engine.store);
  engine.store.close = async () => {
    events.push('store');
    await closeStore();
    throw storeFailure;
  };

  await assert.rejects(engine.close(), (error) => error === cdcFailure);
  assert.deepEqual(events, ['cdc', 'store']);
  assert.equal(reader.closed, true);
  assert.equal(engine.cdc.closed, true);
  assert.equal(engine.tsdb.stats().closed, true);
  assert.equal(engine.btree.closed, true);
  assert.equal(engine.store.closed, true);
  await assertNoTemporaryArtifacts(root);

  const reopened = await AegisEngine.open(directory, {
    ...ENGINE_OPTIONS,
    btree: true,
    cdc: true,
  });
  t.after(() => reopened.close().catch(() => undefined));
  assert.equal((await reopened.get('durable')).toString(), 'value');
  const restoredReader = await reopened.openColumnFile('rows.agcf');
  assert.deepEqual(await restoredReader.scan(), [{ id: 1 }]);
  await reopened.close();
  assert.equal(restoredReader.closed, true);
  await assertNoTemporaryArtifacts(root);
});

test('game-server listen failure closes its service and releases persistent state for retry', async (t) => {
  const root = await fixture(t, 'game-listen');
  const blocker = await occupyPort(t);
  const directory = join(root, 'game');

  await assert.rejects(startGameServer({
    directory,
    port: blocker.address().port,
    host: '127.0.0.1',
    service: { syncOnWrite: false, lsm: QUIET_LSM, tsdb: QUIET_TSDB },
  }), (error) => {
    assert.equal(error.code, 'EADDRINUSE');
    return true;
  });
  await assertNoTemporaryArtifacts(root);

  const service = await GameService.open(directory, {
    syncOnWrite: false,
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
  });
  t.after(() => service.close().catch(() => undefined));
  await service.createPlayer('recovered', { gold: 25 });
  assert.equal((await service.requirePlayer('recovered')).gold, 25);
  await service.close();

  const reopened = await GameService.open(directory, {
    syncOnWrite: false,
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
  });
  t.after(() => reopened.close().catch(() => undefined));
  assert.equal((await reopened.requirePlayer('recovered')).gold, 25);
  await reopened.close();
  await assertNoTemporaryArtifacts(root);
});
