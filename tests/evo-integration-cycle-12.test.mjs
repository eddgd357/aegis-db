import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { GameService } from '../examples/game-backend/game-service.mjs';
import { AegisEngine } from '../src/engine/index.mjs';
import { RPCClient, RPCRemoteError } from '../src/rpc/rpc-client.mjs';
import { MIN_FRAME_SIZE } from '../src/rpc/protocol.mjs';
import {
  AuditFileWriter,
  RBAC,
  verifyAuditFile,
} from '../src/security/rbac.mjs';
import { Governance } from '../src/server/governance.mjs';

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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c12-${name}-`));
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

test('HTTP releases governance capacity when a client disconnects during asynchronous admission', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'http-aborted-admission');
  const engine = await AegisEngine.open(join(root, 'engine'), ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  const governance = new Governance({ loadShedding: { maxInFlight: 1 } });
  const admissionStarted = deferred();
  const finishAdmission = deferred();
  const admissionReturned = deferred();
  const admit = governance.admit.bind(governance);
  let gateAdmission = true;
  governance.admit = async (...args) => {
    if (gateAdmission) {
      gateAdmission = false;
      admissionStarted.resolve();
      await finishAdmission.promise;
    }
    const decision = await admit(...args);
    admissionReturned.resolve();
    return decision;
  };
  const http = await engine.startHTTP({ port: 0, governance });
  const socket = net.createConnection({ port: http.port, host: '127.0.0.1' });
  t.after(() => socket.destroy());
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write('PUT /api/v1/kv/aborted HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 8\r\n\r\n');
  await admissionStarted.promise;
  socket.destroy();
  await waitFor(() => http.stats().http.inFlight === 0, 'aborted HTTP request did not finish');
  finishAdmission.resolve();
  await admissionReturned.promise;

  await waitFor(
    () => governance.stats().loadShedding.inFlight === 0,
    'aborted HTTP request leaked its governance reservation',
  );
  const healthy = await request(http.port, 'PUT', '/api/v1/kv/healthy', { value: 'available' });
  assert.equal(healthy.status, 200);
  assert.equal((await engine.get('healthy')).toString(), 'available');
  assert.equal(governance.stats().loadShedding.inFlight, 0);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});


test('game close drains a social transaction queued in the same turn and persists it through reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'game-queued-social-close');
  const directory = join(root, 'game');
  let game = await GameService.open(directory, {
    syncOnWrite: false,
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
  });
  t.after(() => game.close().catch(() => undefined));
  await game.createPlayer('alice', { gold: 10 });
  await game.createPlayer('bob', { gold: 10 });

  const creatingGuild = game.createGuild('closing-guild', { name: 'Closing Guild' });
  const closing = game.close();
  await Promise.all([creatingGuild, closing]);
  assert.equal(game.closed, true);
  assert.equal(game.engine.store.closed, true);

  game = await GameService.open(directory, {
    syncOnWrite: false,
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
  });
  assert.equal((await game.requireGuild('closing-guild')).name, 'Closing Guild');
  assert.equal((await game.requirePlayer('alice')).gold, 10);
  await game.close();
  await assertNoTemporaryArtifacts(root);
});


test('RPC oversized scans fail without corrupting LSM state or later requests and close', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'rpc-bounded-scan');
  const directory = join(root, 'engine');
  let engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  const maxFrameSize = MIN_FRAME_SIZE + 256;
  await engine.startRPC({ port: 0, maxFrameSize });
  const client = new RPCClient({
    port: engine.rpc.port,
    maxFrameSize,
    retries: 0,
    requestTimeout: 5000,
  });
  t.after(() => client.close());

  for (let index = 0; index < 3; index += 1) {
    await client.put(`scan:${index}`, Buffer.alloc(80, index + 1));
  }
  await assert.rejects(client.scan({ prefix: 'scan:' }), (error) => {
    assert.ok(error instanceof RPCRemoteError);
    assert.equal(error.remoteCode, 'RESPONSE_TOO_LARGE');
    return true;
  });
  assert.equal((await client.ping('healthy')).toString(), 'healthy');
  const first = await client.scan({ prefix: 'scan:', limit: 1 });
  assert.equal(first.length, 1);
  assert.equal(first[0][0].toString(), 'scan:0');
  assert.deepEqual(first[0][1], Buffer.alloc(80, 1));
  assert.equal((await client.get('scan:2')).equals(Buffer.alloc(80, 3)), true);

  await client.close();
  await engine.close();
  engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  assert.deepEqual(await engine.get('scan:1'), Buffer.alloc(80, 2));
  assert.equal(engine.rpc, null);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});


test('unified CDC retention failure preserves writes and replays outbox events before checkpoint', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'cdc-retention-checkpoint');
  const directory = join(root, 'engine');
  const options = { ...ENGINE_OPTIONS, cdc: { maxEntries: 2, syncOnWrite: false } };
  let engine = await AegisEngine.open(directory, options);
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('first', 'one');
  await engine.put('second', 'two');
  engine.cdc.createConsumer('cycle12').commit(1);
  const beforeEvents = engine.cdc.read();
  const beforeLog = await fs.readFile(engine.cdc.filePath);
  const beforeState = await fs.readFile(engine.cdc.statePath);
  const beforeOffsets = await fs.readFile(engine.cdc.offsetsPath);
  const beforeMetrics = engine.cdc.metrics;
  const rewrite = engine.cdc._rewriteEvents;
  engine.cdc._rewriteEvents = function injectRetentionFailure() {
    throw new Error('Cycle 12 unified retention failure');
  };

  const rejectedSequence = await engine.put('rejected-event', 'stored');
  engine.cdc._rewriteEvents = rewrite;
  assert.equal(engine.store.lastSequence, rejectedSequence);
  assert.equal((await engine.get('rejected-event')).toString(), 'stored');
  assert.deepEqual(engine.cdc.read(), beforeEvents);
  assert.deepEqual(engine.cdc.metrics, beforeMetrics);
  assert.deepEqual(await fs.readFile(engine.cdc.filePath), beforeLog);
  assert.deepEqual(await fs.readFile(engine.cdc.statePath), beforeState);
  assert.deepEqual(await fs.readFile(engine.cdc.offsetsPath), beforeOffsets);
  assert.equal(engine.stats().cdcPendingOutbox, 1);

  const retrySequence = await engine.put('retry-event', 'retained');
  assert.deepEqual(engine.cdc.read().map((event) => [event.lsn, event.key, event.metadata.sequence]), [
    [3, 'rejected-event', rejectedSequence],
    [4, 'retry-event', retrySequence],
  ]);
  assert.equal(engine.cdc.metrics.trimmed, 2);
  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  await engine.close();

  engine = await AegisEngine.open(checkpoint.directory, options);
  assert.equal((await engine.get('rejected-event')).toString(), 'stored');
  assert.equal((await engine.get('retry-event')).toString(), 'retained');
  assert.equal(engine.store.lastSequence, checkpoint.sequence);
  assert.deepEqual(engine.cdc.read().map((event) => [event.lsn, event.key]), [
    [3, 'rejected-event'],
    [4, 'retry-event'],
  ]);
  const consumer = engine.cdc.createConsumer('cycle12');
  assert.equal(consumer.offset, 1);
  assert.deepEqual(consumer.poll().map((event) => event.lsn), [3, 4]);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});


test('audit write and close failures propagate without breaking authenticated engine recovery', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'audit-authenticated-recovery');
  const path = join(root, 'audit.ndjson');
  let writer = await AuditFileWriter.open(path, { sync: false });
  t.after(() => writer.close().catch(() => undefined));
  const rbac = new RBAC({
    auditLog: writer,
    scrypt: { N: 512, r: 8, p: 1 },
    tokenSecret: Buffer.alloc(32, 0x12),
  });
  await rbac.createUser('alice', 'correct-password', [], { permissions: ['kv:read', 'kv:write'] });
  const handle = writer._handle;
  const write = handle.write.bind(handle);
  let failWrite = true;
  handle.write = async (...args) => {
    if (failWrite) {
      failWrite = false;
      await write(args[0], args[1], Math.min(13, args[2]), args[3]);
      throw new Error('Cycle 12 integrated audit write failure');
    }
    return write(...args);
  };

  await assert.rejects(
    rbac.authenticate('alice', 'correct-password'),
    /Cycle 12 integrated audit write failure/u,
  );
  assert.equal(writer.sequence, 0);
  assert.equal((await fs.stat(path)).size, 0);
  assert.equal(await verifyAuditFile(path), true);

  const token = await rbac.authenticate('alice', 'correct-password');
  assert.equal(writer.sequence, 1);
  assert.equal(writer.lastEntry.action, 'auth.login');
  assert.equal(writer.lastEntry.outcome, 'success');
  const engine = await AegisEngine.open(join(root, 'engine'), { ...ENGINE_OPTIONS, rbac });
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('secure', 'available', token);
  assert.equal((await engine.get('secure', { token })).toString(), 'available');
  await engine.close();

  const close = handle.close.bind(handle);
  let failClose = true;
  handle.close = async () => {
    if (failClose) {
      failClose = false;
      throw new Error('Cycle 12 integrated audit close failure');
    }
    return close();
  };
  await assert.rejects(writer.close(), /Cycle 12 integrated audit close failure/u);
  assert.equal(writer.closed, false);
  await writer.close();
  assert.equal(writer.closed, true);
  assert.equal(await verifyAuditFile(path), true);

  writer = await AuditFileWriter.open(path, { sync: false });
  assert.equal(writer.sequence, 1);
  assert.equal(writer.entries.length, 1);
  assert.equal(writer.entries[0].actor, 'alice');
  await writer.append({ action: 'recovery.complete', outcome: 'success' });
  await writer.close();
  assert.equal(await verifyAuditFile(path), true);
  await assertNoTemporaryArtifacts(root);
});
