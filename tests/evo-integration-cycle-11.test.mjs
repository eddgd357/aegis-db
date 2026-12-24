import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as immediate } from 'node:timers/promises';

import { GameService } from '../examples/game-backend/game-service.mjs';
import { startGameServer } from '../examples/game-backend/server.mjs';
import { AegisEngine } from '../src/engine/index.mjs';
import { QueryExecutor } from '../src/query/executor.mjs';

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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c11-${name}-`));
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

/** @param {number} port @param {string} query */
function sqlRequest(port, query) {
  return request(port, 'POST', '/api/v1/sql', { query });
}

test('HTTP SQL mutations preserve constraints across executor races and recover after rejection', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'http-sql-mutation-races');
  const directory = join(root, 'engine');
  let engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  const http = await engine.startHTTP({ port: 0 });

  assert.equal((await sqlRequest(http.port,
    'CREATE TABLE cycle11_users (id INT PRIMARY KEY, email TEXT)')).status, 200);
  await new QueryExecutor(engine.store).createIndex('cycle11_users', 'email', { unique: true });

  const primaryRace = await Promise.all([
    sqlRequest(http.port, "INSERT INTO cycle11_users VALUES (1, 'first@example.test')"),
    sqlRequest(http.port, "INSERT INTO cycle11_users VALUES (1, 'second@example.test')"),
  ]);
  assert.deepEqual(primaryRace.map((result) => result.status).sort(), [200, 400]);
  const primaryError = primaryRace.find((result) => result.status === 400);
  assert.equal(primaryError.body.code, 'SQL_QUERY_ERROR');
  assert.match(primaryError.body.error, /Duplicate primary key/u);

  const uniqueRace = await Promise.all([
    sqlRequest(http.port, "INSERT INTO cycle11_users VALUES (2, 'shared@example.test')"),
    sqlRequest(http.port, "INSERT INTO cycle11_users VALUES (3, 'shared@example.test')"),
  ]);
  assert.deepEqual(uniqueRace.map((result) => result.status).sort(), [200, 400]);
  const uniqueError = uniqueRace.find((result) => result.status === 400);
  assert.equal(uniqueError.body.code, 'SQL_QUERY_ERROR');
  assert.match(uniqueError.body.error, /Unique index constraint/u);

  const afterFailure = await sqlRequest(http.port,
    "INSERT INTO cycle11_users VALUES (4, 'after@example.test')");
  assert.equal(afterFailure.status, 200);
  assert.equal(afterFailure.body.affectedRows, 1);
  const selected = await sqlRequest(http.port, 'SELECT id, email FROM cycle11_users ORDER BY id');
  assert.equal(selected.status, 200);
  assert.equal(selected.body.rowCount, 3);
  assert.equal(selected.body.rows[0].id, 1);
  assert.equal(selected.body.rows.at(-1).id, 4);
  assert.ok(selected.body.rows.some((row) => row.id === 2 || row.id === 3));
  assert.equal((await request(http.port, 'GET', '/readyz')).status, 200);

  await engine.close();
  engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  const reopened = await new QueryExecutor(engine.store).execute(
    'SELECT id, email FROM cycle11_users ORDER BY id',
  );
  assert.deepEqual(reopened.rows, selected.body.rows);
  await assert.rejects(new QueryExecutor(engine.store).execute(
    "INSERT INTO cycle11_users VALUES (5, 'shared@example.test')",
  ), /Unique index constraint/u);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('HTTP propagates exact SQL and PromQL errors without poisoning later aggregate queries', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'query-error-recovery');
  const engine = await AegisEngine.open(join(root, 'engine'), ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  const http = await engine.startHTTP({ port: 0 });
  await engine.ingest('cycle11_extremes', { host: 'positive' }, 1000, Number.MAX_VALUE);
  await engine.ingest('cycle11_extremes', { host: 'negative' }, 1000, -Number.MAX_VALUE);

  const rounded = await sqlRequest(http.port,
    'SELECT round(1e308, 2) AS scaled, round(1, -400) AS coarse');
  assert.equal(rounded.status, 200);
  assert.deepEqual(rounded.body.rows, [{ scaled: 1e308, coarse: 0 }]);
  const invalidRound = await sqlRequest(http.port, 'SELECT round(1, 0.5)');
  assert.equal(invalidRound.status, 400);
  assert.equal(invalidRound.body.code, 'SQL_QUERY_ERROR');
  assert.match(invalidRound.body.error, /safe integer/u);

  const invalidArity = await request(http.port, 'POST', '/api/v1/promql/query', {
    query: 'time(1)', time: 1000,
  });
  assert.equal(invalidArity.status, 400);
  assert.equal(invalidArity.body.code, 'PROMQL_QUERY_ERROR');
  assert.match(invalidArity.body.error, /expects no arguments/u);
  const overflow = await request(http.port, 'POST', '/api/v1/promql/query', {
    query: '1e999', time: 1000,
  });
  assert.equal(overflow.status, 400);
  assert.equal(overflow.body.code, 'PROMQL_SYNTAX_ERROR');
  assert.match(overflow.body.error, /finite range/u);

  for (const query of ['avg(cycle11_extremes)', 'quantile(0.5, cycle11_extremes)']) {
    const result = await request(http.port, 'POST', '/api/v1/promql/query', { query, time: 1000 });
    assert.equal(result.status, 200);
    assert.equal(result.body.data.resultType, 'vector');
    assert.equal(Number(result.body.data.result[0].value[1]), 0);
  }
  assert.equal((await request(http.port, 'GET', '/readyz')).status, 200);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('CDC state failure preserves committed writes and replays rejected events through reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'cdc-insert-rollback');
  const directory = join(root, 'engine');
  const options = { ...ENGINE_OPTIONS, cdc: true };
  let engine = await AegisEngine.open(directory, options);
  t.after(() => engine.close().catch(() => undefined));
  assert.equal(await engine.put('before', 'durable'), 1);
  const eventsBefore = engine.cdc.read();
  const logBefore = await fs.readFile(engine.cdc.filePath);
  const stateBefore = await fs.readFile(engine.cdc.statePath);
  const metricsBefore = engine.cdc.metrics;

  const writeState = engine.cdc._writeState;
  engine.cdc._writeState = function injectStateFailure() {
    throw new Error('Cycle 11 integrated CDC state failure');
  };
  const rejectedSequence = await engine.put('versioned', 'rejected');
  engine.cdc._writeState = writeState;
  assert.equal(engine.store.lastSequence, rejectedSequence);
  assert.equal((await engine.get('versioned')).toString(), 'rejected');
  assert.deepEqual(engine.cdc.read(), eventsBefore);
  assert.deepEqual(engine.cdc.metrics, metricsBefore);
  assert.deepEqual(await fs.readFile(engine.cdc.filePath), logBefore);
  assert.deepEqual(await fs.readFile(engine.cdc.statePath), stateBefore);
  assert.equal(engine.stats().cdcPendingOutbox, 1);
  assert.equal(engine.stats().cdcDrainErrors, 1);

  const recoveredSequence = await engine.put('versioned', 'recovered');
  const eventsAfter = engine.cdc.read();
  assert.equal(eventsAfter.length, 3);
  assert.deepEqual(eventsAfter.slice(1).map((event) => [event.lsn, event.value, event.metadata.sequence]), [
    [2, 'rejected', rejectedSequence],
    [3, 'recovered', recoveredSequence],
  ]);
  assert.equal(eventsAfter.every((event) => event.key !== 'versioned' || event.transactionId === undefined), true);
  const lastSequence = engine.store.lastSequence;
  await engine.close();

  engine = await AegisEngine.open(directory, options);
  assert.equal(engine.store.lastSequence, lastSequence);
  assert.equal((await engine.get('versioned')).toString(), 'recovered');
  assert.deepEqual(engine.cdc.read(), eventsAfter);
  assert.equal(engine.cdc.nextLSN, 4);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('coordinated checkpoint keeps CDC direct events consumer cursors and the LSM watermark aligned', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'checkpoint-cdc-watermark');
  const options = { ...ENGINE_OPTIONS, cdc: true };
  let engine = await AegisEngine.open(join(root, 'engine'), options);
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('captured', 'lsm-one');
  engine.cdc.put('direct-before', { retained: true }, { timestamp: 10 });
  const replay = engine.cdc.createConsumer('cycle11-replay');
  const capped = engine.cdc.createConsumer('cycle11-capped');
  replay.commit(2);
  capped.commit(2);

  const flushStarted = deferred();
  const finishFlush = deferred();
  const flush = engine.tsdb._flush.bind(engine.tsdb);
  let holdFlush = true;
  engine.tsdb._flush = async (...args) => {
    if (holdFlush) {
      holdFlush = false;
      flushStarted.resolve();
      await finishFlush.promise;
    }
    return flush(...args);
  };
  const checkpointPromise = engine.checkpoint(join(root, 'checkpoint'));
  await flushStarted.promise;
  const afterSequence = await engine.put('after-watermark', 'lsm-two');
  engine.cdc.put('direct-after', { retained: true }, { timestamp: 20 });
  capped.commit(4);
  finishFlush.resolve();
  const checkpoint = await checkpointPromise;
  assert.equal(checkpoint.sequence, 2);
  assert.equal(afterSequence, 3);
  await engine.close();

  engine = await AegisEngine.open(checkpoint.directory, options);
  assert.equal((await engine.get('captured')).toString(), 'lsm-one');
  assert.equal(await engine.get('after-watermark'), null);
  assert.equal(engine.store.lastSequence, 2);
  assert.deepEqual(engine.cdc.read().map((event) => [event.lsn, event.key]), [
    [1, 'captured'],
    [2, 'direct-before'],
    [4, 'direct-after'],
  ]);
  assert.equal(engine.cdc.lastLSN, 4);
  assert.equal(engine.cdc.nextLSN, 5);
  const restoredReplay = engine.cdc.createConsumer('cycle11-replay');
  const restoredCapped = engine.cdc.createConsumer('cycle11-capped');
  assert.equal(restoredReplay.offset, 2);
  assert.deepEqual(restoredReplay.poll().map((event) => [event.lsn, event.key]), [[4, 'direct-after']]);
  assert.equal(restoredCapped.offset, 4);
  assert.deepEqual(restoredCapped.poll(), []);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('game social save failures roll back HTTP mutations and close drains the retry queue', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'game-social-recovery');
  const directory = join(root, 'game');
  const demo = await startGameServer({
    directory,
    port: 0,
    service: { syncOnWrite: false, lsm: QUIET_LSM, tsdb: QUIET_TSDB },
  });
  t.after(() => demo.close().catch(() => undefined));
  for (const id of ['alice', 'bob', 'carol']) {
    assert.equal((await request(demo.server.port, 'POST', '/api/players', { id, gold: 10 })).status, 201);
  }

  const graph = demo.service.engine.graph;
  const save = graph.save.bind(graph);
  let failNextSave = true;
  graph.save = async (...args) => {
    if (failNextSave) {
      failNextSave = false;
      throw new Error('Cycle 11 social persistence failure');
    }
    return save(...args);
  };
  const failed = await request(demo.server.port, 'POST', '/api/friends', {
    playerId: 'alice', friendId: 'carol',
  });
  assert.equal(failed.status, 500);
  assert.equal(failed.body.code, 'INTERNAL_ERROR');
  assert.deepEqual((await request(demo.server.port, 'GET', '/api/players/alice/friends')).body.friends, []);
  assert.equal(graph.hasEdge('friend:alice:carol'), false);

  const retry = await request(demo.server.port, 'POST', '/api/friends', {
    playerId: 'alice', friendId: 'carol',
  });
  assert.equal(retry.status, 201);
  assert.equal(retry.body.created, true);
  assert.deepEqual((await request(demo.server.port, 'GET', '/api/players/alice/friends')).body.friends, ['carol']);

  const saveStarted = deferred();
  const finishSave = deferred();
  let holdNextSave = true;
  graph.save = async (...args) => {
    if (holdNextSave) {
      holdNextSave = false;
      saveStarted.resolve();
      await finishSave.promise;
    }
    return save(...args);
  };
  const creatingGuild = demo.service.createGuild('cycle11-guild', { name: 'Cycle 11 Guild' });
  await saveStarted.promise;
  let closeSettled = false;
  const closing = demo.close().then(() => { closeSettled = true; });
  await immediate();
  assert.equal(closeSettled, false);
  assert.equal(demo.service.engine.store.closed, false);
  finishSave.resolve();
  await Promise.all([creatingGuild, closing]);
  assert.equal(demo.service.closed, true);
  assert.equal(demo.service.engine.store.closed, true);

  const reopened = await GameService.open(directory, {
    syncOnWrite: false,
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
  });
  t.after(() => reopened.close().catch(() => undefined));
  assert.deepEqual(await reopened.getFriends('alice'), ['carol']);
  assert.equal((await reopened.requireGuild('cycle11-guild')).name, 'Cycle 11 Guild');
  await reopened.close();
  await assertNoTemporaryArtifacts(root);
});
