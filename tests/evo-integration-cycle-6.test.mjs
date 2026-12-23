import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as immediate } from 'node:timers/promises';

import { BPlusTree } from '../src/btree/btree.mjs';
import { CDCLog } from '../src/cdc/cdc-log.mjs';
import { AegisEngine } from '../src/engine/index.mjs';
import {
  BACKUP_MANIFEST,
  createFullBackup,
  createIncrementalBackup,
  restoreBackup,
  verifyBackup,
} from '../src/ops/backup.mjs';
import { RPCClient, RPCRemoteError } from '../src/rpc/rpc-client.mjs';
import { RPCRequestError } from '../src/rpc/rpc-server.mjs';
import { crc32c } from '../src/storage/crc32.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import { GameService } from '../examples/game-backend/game-service.mjs';

const QUIET_LSM = Object.freeze({
  backgroundFlush: false,
  backgroundCompaction: false,
  syncOnWrite: false,
});
const QUIET_TSDB = Object.freeze({ syncOnWrite: false });

async function fixture(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c6-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

async function assertNoTemporaryArtifacts(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    assert.equal(entry.name.includes('.backup-tmp'), false, `stale staging directory: ${entry.name}`);
    assert.equal(entry.name.endsWith('.tmp'), false, `stale temporary file: ${entry.name}`);
    if (entry.isDirectory()) await assertNoTemporaryArtifacts(join(directory, entry.name));
  }
}

test('failed unified-engine startup closes acquired components and releases their directories', async (t) => {
  const root = await fixture(t, 'failed-open');
  const store = await LSMStore.open(join(root, 'source-lsm'), QUIET_LSM);
  const tsdb = await TSDB.open(join(root, 'source-tsdb'), QUIET_TSDB);
  const btree = await BPlusTree.open(join(root, 'source-btree.agb'));
  const cdc = await CDCLog.open({ directory: join(root, 'source-cdc'), syncOnWrite: false });
  t.after(async () => {
    await cdc.close().catch(() => undefined);
    await tsdb.close().catch(() => undefined);
    await btree.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });

  const events = [];
  for (const [name, resource] of Object.entries({ store, tsdb, btree, cdc })) {
    const close = resource.close.bind(resource);
    resource.close = async () => {
      events.push(name);
      await close();
    };
  }
  const engineDirectory = join(root, 'engine');

  await assert.rejects(AegisEngine.open(engineDirectory, {
    store,
    tsdb,
    btree,
    cdc,
    search: false,
    vectors: false,
    crypto: { key: Buffer.alloc(1) },
  }), /exactly 32 bytes/u);
  assert.deepEqual(events, ['cdc', 'tsdb', 'btree', 'store']);
  assert.equal(store.closed, true);
  assert.equal(tsdb.stats().closed, true);
  assert.equal(btree.closed, true);
  assert.equal(cdc.closed, true);

  const reopened = await LSMStore.open(join(root, 'source-lsm'), QUIET_LSM);
  await reopened.put('after-failed-open', 'lock-released');
  assert.equal((await reopened.get('after-failed-open')).toString(), 'lock-released');
  await reopened.close();
  await assertNoTemporaryArtifacts(root);
});

test('unified shutdown preserves the first server error while draining checkpoints and closing every component', async (t) => {
  const root = await fixture(t, 'close-order');
  const directory = join(root, 'engine');
  const options = { lsm: QUIET_LSM, tsdb: QUIET_TSDB, btree: true, cdc: true };
  const engine = await AegisEngine.open(directory, options);
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('before-close', 'durable');
  const http = await engine.startHTTP({ port: 0 });
  const resp = await engine.startRESP({ port: 0 });
  const rpc = await engine.startRPC({ port: 0 });

  const events = [];
  const checkpointStarted = deferred();
  const finishCheckpoint = deferred();
  const checkpoint = engine.store.checkpoint.bind(engine.store);
  engine.store.checkpoint = async (destination) => {
    events.push('checkpoint:start');
    checkpointStarted.resolve();
    await finishCheckpoint.promise;
    const result = await checkpoint(destination);
    events.push('checkpoint:end');
    return result;
  };
  const pendingCheckpoint = engine.checkpoint(join(root, 'checkpoint'));
  await checkpointStarted.promise;

  const failure = new Error('injected HTTP close failure');
  const closeHTTP = http.close.bind(http);
  http.close = async () => {
    events.push('http');
    await closeHTTP();
    throw failure;
  };
  for (const [name, resource] of Object.entries({ resp, rpc })) {
    const close = resource.close.bind(resource);
    resource.close = async () => {
      events.push(name);
      await close();
    };
  }
  for (const [name, resource] of Object.entries({
    columns: engine.columns,
    cdc: engine.cdc,
    tsdb: engine.tsdb,
    btree: engine.btree,
    store: engine.store,
  })) {
    const close = resource.close.bind(resource);
    resource.close = async () => {
      events.push(name);
      await close();
    };
  }

  const closing = engine.close();
  await immediate();
  assert.equal(engine.store.closed, false);
  finishCheckpoint.resolve();
  await assert.rejects(closing, (error) => error === failure);
  await pendingCheckpoint;
  assert.equal(engine.closed, true);
  assert.equal(http.server.listening, false);
  assert.equal(resp.server.listening, false);
  assert.equal(rpc.server.listening, false);
  assert.equal(engine.cdc.closed, true);
  assert.equal(engine.tsdb.stats().closed, true);
  assert.equal(engine.btree.closed, true);
  assert.equal(engine.store.closed, true);
  assert.deepEqual(events.slice(0, 4), ['checkpoint:start', 'http', 'resp', 'rpc']);
  assert.ok(events.indexOf('checkpoint:end') < events.indexOf('columns'));
  assert.deepEqual(events.slice(-5), ['columns', 'cdc', 'tsdb', 'btree', 'store']);

  const reopened = await AegisEngine.open(directory, options);
  t.after(() => reopened.close().catch(() => undefined));
  assert.equal((await reopened.get('before-close')).toString(), 'durable');
  await assertNoTemporaryArtifacts(root);
});

test('RPC and HTTP expose structured component errors without poisoning later requests', async (t) => {
  const root = await fixture(t, 'protocol-errors');
  const engine = await AegisEngine.open(join(root, 'engine'), {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    search: false,
    vectors: false,
    rtree: false,
  });
  const rpcServer = await engine.startRPC({ port: 0 });
  const http = await engine.startHTTP({ port: 0 });
  const client = new RPCClient({ port: rpcServer.port, poolSize: 1, retries: 0 });
  t.after(async () => {
    await client.close();
    await engine.close();
  });
  rpcServer.registerHandler(99, async () => {
    throw new RPCRequestError('deliberate handler failure', 'EXPECTED_FAILURE');
  });

  await assert.rejects(client.request(99), (error) => {
    assert.ok(error instanceof RPCRemoteError);
    assert.equal(error.code, 'ERR_RPC_REMOTE');
    assert.equal(error.remoteCode, 'EXPECTED_FAILURE');
    assert.equal(error.opCode, 99);
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal((await client.ping()).toString(), 'PONG');
  await client.put('healthy', 'yes');
  assert.equal((await client.get('healthy')).toString(), 'yes');

  const malformed = await fetch(`http://127.0.0.1:${http.port}/api/v1/sql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'SELECT FROM' }),
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).code, 'SQL_SYNTAX_ERROR');

  const get = engine.store.get.bind(engine.store);
  engine.store.get = async () => { throw new Error('injected storage failure'); };
  const failed = await fetch(`http://127.0.0.1:${http.port}/api/v1/kv/healthy`);
  assert.equal(failed.status, 500);
  const body = await failed.json();
  assert.equal(body.code, 'INTERNAL_ERROR');
  assert.equal(JSON.stringify(body).includes('injected storage failure'), false);
  engine.store.get = get;
  const recovered = await fetch(`http://127.0.0.1:${http.port}/api/v1/kv/healthy`);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).value, 'yes');
  await assertNoTemporaryArtifacts(root);
});

test('restore replay failures propagate and clean staging before an independent retry', async (t) => {
  const root = await fixture(t, 'restore-cleanup');
  const store = await LSMStore.open(join(root, 'source'), QUIET_LSM);
  const recoveredStores = new Set();
  t.after(async () => {
    for (const recovered of recoveredStores) await recovered.close().catch(() => undefined);
    await store.close();
  });
  await store.put('full-key', 'full-value');
  const full = await createFullBackup(store, null, join(root, 'full'));
  await store.put('incremental-key', 'incremental-value');
  const firstIncremental = await createIncrementalBackup(store, null, full.directory, join(root, 'incremental-1'));
  await store.put('later-key', 'later-value');
  const incremental = await createIncrementalBackup(
    store, null, firstIncremental.directory, join(root, 'incremental-2'),
  );
  const manifestPath = join(incremental.directory, BACKUP_MANIFEST);
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const append = manifest.files.find((entry) => entry.mode === 'append');
  assert.ok(append, 'the growing WAL should produce an append payload');
  append.offset += 1;
  append.size += 1;
  const { manifestChecksum, ...body } = manifest;
  const canonical = Buffer.from(JSON.stringify(body), 'utf8');
  manifest.manifestChecksum = {
    sha256: createHash('sha256').update(canonical).digest('hex'),
    crc32c: crc32c(canonical).toString(16).padStart(8, '0'),
  };
  assert.ok(manifestChecksum);
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  assert.equal((await verifyBackup(incremental.directory)).valid, true);

  const destination = join(root, 'failed-restore');
  await assert.rejects(restoreBackup(incremental.directory, destination), /Incremental offset mismatch/u);
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
  await assertNoTemporaryArtifacts(root);

  const restored = await restoreBackup(full.directory, join(root, 'restored-full'));
  const recovered = await LSMStore.open(restored.lsmDir, QUIET_LSM);
  recoveredStores.add(recovered);
  assert.equal((await recovered.get('full-key')).toString(), 'full-value');
  assert.equal(await recovered.get('incremental-key'), null);
  assert.equal((await verifyBackup(full.directory)).valid, true);
});

test('game-service close drains queued graph and telemetry work before reopening persistent state', async (t) => {
  const root = await fixture(t, 'game-close');
  const directory = join(root, 'game');
  let timestamp = 1000;
  const options = { syncOnWrite: false, now: () => ++timestamp };
  const game = await GameService.open(directory, options);
  t.after(() => game.close().catch(() => undefined));
  await game.createPlayer('alice');
  await game.createPlayer('bob');

  const saveStarted = deferred();
  const finishSave = deferred();
  const save = game.engine.graph.save.bind(game.engine.graph);
  game.engine.graph.save = async (path) => {
    saveStarted.resolve();
    await finishSave.promise;
    return save(path);
  };
  const friending = game.addFriend('alice', 'bob');
  const telemetry = game.connect('alice', { latencyMs: 25 });
  await saveStarted.promise;
  let closed = false;
  const closing = game.close().then(() => { closed = true; });
  await immediate();
  assert.equal(closed, false);
  finishSave.resolve();
  await Promise.all([friending, telemetry, closing]);
  assert.equal(game.closed, true);
  assert.equal(game.engine.store.closed, true);

  const reopened = await GameService.open(directory, options);
  t.after(() => reopened.close().catch(() => undefined));
  assert.deepEqual(await reopened.getFriends('alice'), ['bob']);
  const summary = await reopened.getTelemetry({ end: timestamp, windowMs: 1000 });
  assert.equal(summary.latencySamples, 1);
  assert.equal(summary.averageLatencyMs, 25);
  assert.equal(summary.onlinePlayers, 0);
  await assertNoTemporaryArtifacts(root);
});
