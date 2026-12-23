import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as immediate } from 'node:timers/promises';

import { AegisEngine } from '../src/engine/index.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { RBAC, TokenError } from '../src/security/rbac.mjs';
import { RESPError, RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';

const QUIET_LSM = Object.freeze({
  backgroundFlush: false,
  backgroundCompaction: false,
  syncOnWrite: false,
});
const QUIET_TSDB = Object.freeze({ syncOnWrite: false });
const ENGINE_OPTIONS = Object.freeze({ lsm: QUIET_LSM, tsdb: QUIET_TSDB });
const FAST_SCRYPT = Object.freeze({ N: 512, r: 8, p: 1 });
const cliPath = fileURLToPath(new URL('../src/cli/aegis-cli.mjs', import.meta.url));

async function fixture(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c8-${name}-`));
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
    assert.equal(entry.name.includes('.checkpoint-tmp'), false, `stale checkpoint staging: ${entry.name}`);
    assert.equal(entry.name.includes('.backup-tmp'), false, `stale backup staging: ${entry.name}`);
    assert.equal(entry.name.endsWith('.tmp'), false, `stale temporary file: ${entry.name}`);
    if (entry.isDirectory()) await assertNoTemporaryArtifacts(join(directory, entry.name));
  }
}

async function request(server, method, path, body, { token, tenant } = {}) {
  const headers = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (tenant !== undefined) {
    headers['x-tenant-id'] = tenant;
    headers['x-client-id'] = 'cycle-8-integration';
  }
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text.length === 0 ? null : JSON.parse(text),
  };
}

class RESPClient {
  constructor(socket) {
    this.socket = socket;
    this.parser = new RESPParser();
    this.values = [];
    this.waiters = [];
    socket.on('data', (chunk) => {
      for (const value of this.parser.push(chunk)) {
        const waiter = this.waiters.shift();
        if (waiter === undefined) this.values.push(value);
        else {
          clearTimeout(waiter.timer);
          waiter.resolve(value);
        }
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('RESP socket closed'));
      }
    });
  }

  static async connect(port) {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return new RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a RESP reply'));
      }, 5000);
      this.waiters.push(waiter);
    });
  }

  call(...args) {
    const reply = this.next();
    this.socket.write(encodeCommand(args));
    return reply;
  }

  close() {
    this.socket.destroy();
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('RESP client closed'));
    }
  }
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('revoked sessions fail across local HTTP RESP and RPC facades and fresh login recovers', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'session-revocation');
  const rbac = new RBAC({ scrypt: FAST_SCRYPT, tokenSecret: Buffer.alloc(32, 0x48) });
  await rbac.createUser('writer', 'correct-password', [], {
    permissions: ['kv:read', 'kv:write'],
  });
  const staleToken = await rbac.authenticate('writer', 'correct-password');
  const engine = await AegisEngine.open(join(root, 'engine'), { ...ENGINE_OPTIONS, rbac, cdc: true });
  let rpc = null;
  let resp = null;
  t.after(async () => {
    resp?.close();
    await rpc?.close();
    await engine.close().catch(() => undefined);
  });
  const http = await engine.startHTTP({ port: 0 });
  await engine.startRESP({ port: 0 });
  const rpcServer = await engine.startRPC({ port: 0 });
  rpc = new RPCClient({
    port: rpcServer.port,
    authToken: staleToken,
    poolSize: 1,
    retries: 0,
    requestTimeout: 2000,
  });
  resp = await RESPClient.connect(engine.resp.port);

  await rpc.put('rpc-key', 'shared-value');
  assert.equal(String(await resp.call('AUTH', staleToken)), 'OK');
  assert.equal(String(await resp.call('SET', 'resp-key', 'shared-value')), 'OK');
  assert.equal(String(await resp.call('GET', 'resp-key')), 'shared-value');
  const beforeRevocation = await request(http, 'GET', '/api/v1/kv/rpc-key', undefined, { token: staleToken });
  assert.equal(beforeRevocation.status, 200);
  assert.equal(beforeRevocation.body.value, 'shared-value');

  assert.equal(rbac.revokeToken(staleToken), true);
  await assert.rejects(engine.get('rpc-key', { token: staleToken }), TokenError);
  const deniedHTTP = await request(http, 'GET', '/api/v1/kv/rpc-key', undefined, { token: staleToken });
  assert.equal(deniedHTTP.status, 401);
  assert.equal(deniedHTTP.body.code, 'UNAUTHORIZED');
  const deniedRESP = await resp.call('GET', 'resp-key');
  assert.ok(deniedRESP instanceof RESPError);
  assert.match(deniedRESP.message, /^NOAUTH/u);
  await assert.rejects(rpc.get('rpc-key'), (error) => {
    assert.equal(error.remoteCode, 'AUTHENTICATION_FAILED');
    return true;
  });

  const freshToken = await rbac.authenticate('writer', 'correct-password');
  await rpc.authenticate(freshToken);
  assert.equal((await rpc.get('rpc-key')).toString(), 'shared-value');
  assert.equal(String(await resp.call('AUTH', freshToken)), 'OK');
  assert.equal(String(await resp.call('GET', 'resp-key')), 'shared-value');
  const recoveredHTTP = await request(http, 'PUT', '/api/v1/kv/rpc-key', { value: 'fresh-value' }, { token: freshToken });
  assert.equal(recoveredHTTP.status, 200);
  assert.equal((await engine.get('rpc-key', freshToken)).toString(), 'fresh-value');
  assert.equal(engine.cdc.read().length, 3);
  assert.equal((await request(http, 'GET', '/healthz')).status, 200);

  resp.close();
  resp = null;
  await rpc.close();
  rpc = null;
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('engine close drains an in-flight RPC commit before closing persistent components', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'rpc-close-drain');
  const directory = join(root, 'engine');
  const engine = await AegisEngine.open(directory, {
    ...ENGINE_OPTIONS,
    search: false,
    graph: false,
    vectors: false,
    rtree: false,
  });
  const handlerStarted = deferred();
  const finishHandler = deferred();
  let rpc = new RPCClient({ port: 0, poolSize: 1, retries: 0, requestTimeout: 5000 });
  t.after(async () => {
    finishHandler.resolve();
    await rpc.close();
    await engine.close().catch(() => undefined);
  });
  const server = await engine.startRPC({ port: 0, gracefulTimeout: 2000 });
  rpc = new RPCClient({ port: server.port, poolSize: 1, retries: 0, requestTimeout: 5000 });
  server.registerHandler(90, async (payload) => {
    handlerStarted.resolve();
    await finishHandler.promise;
    assert.equal(engine.store.closed, false, 'storage closed before the active handler completed');
    await engine.store.put('drained-key', payload);
    return Buffer.from('committed');
  });

  const active = rpc.request(90, Buffer.from('durable-value'));
  await handlerStarted.promise;
  const closing = engine.close();
  await immediate();
  assert.equal(engine.closing, true);
  assert.equal(engine.store.closed, false);
  assert.equal(server.server.listening, false);
  finishHandler.resolve();
  assert.equal((await active).toString(), 'committed');
  await closing;
  assert.equal(server.clients.size, 0);
  assert.equal(engine.store.closed, true);
  await rpc.close();
  await assertNoTemporaryArtifacts(root);

  const reopened = await AegisEngine.open(directory, {
    ...ENGINE_OPTIONS,
    search: false,
    graph: false,
    vectors: false,
    rtree: false,
  });
  t.after(() => reopened.close().catch(() => undefined));
  assert.equal((await reopened.get('drained-key')).toString(), 'durable-value');
  await reopened.close();
  await assertNoTemporaryArtifacts(root);
});

test('column writer failure during close propagates without temporary files and still releases storage', async (t) => {
  const root = await fixture(t, 'writer-close-error');
  const directory = join(root, 'engine');
  const engine = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  await engine.put('durable-key', 'durable-value');
  await engine.writeColumnFile('complete.agcf', { id: 'int32' }, [{ id: 7 }]);
  const reader = await engine.openColumnFile('complete.agcf');
  const writer = await engine.createColumnWriter('incomplete.agcf', { id: 'int32' });
  writer.addRow({ id: 1 });
  writer.addRow({ id: 2 ** 40 });

  await assert.rejects(engine.close(), /int32|range|integer/iu);
  assert.equal(engine.closed, true);
  assert.equal(engine.columns.closed, true);
  assert.equal(engine.columns.stats().writers, 0);
  assert.equal(reader.closed, true);
  assert.equal(engine.store.closed, true);
  assert.equal(engine.tsdb.stats().closed, true);
  await assert.rejects(fs.stat(join(engine.paths.columns, 'incomplete.agcf')), { code: 'ENOENT' });
  await assertNoTemporaryArtifacts(root);

  const reopened = await AegisEngine.open(directory, ENGINE_OPTIONS);
  t.after(() => reopened.close().catch(() => undefined));
  assert.equal((await reopened.get('durable-key')).toString(), 'durable-value');
  const restoredReader = await reopened.openColumnFile('complete.agcf');
  assert.deepEqual(await restoredReader.scan(), [{ id: 7 }]);
  await reopened.close();
  assert.equal(restoredReader.closed, true);
  await assertNoTemporaryArtifacts(root);
});

test('one-shot CLI failures release both stores for immediate writes and persistent reopen', async (t) => {
  const root = await fixture(t, 'cli-failure-cleanup');
  const directory = join(root, 'data');
  const initial = await runCli(['--data', directory, '--exec', '.put before failure']);
  assert.equal(initial.code, 0, initial.stderr);

  const failed = await runCli(['--data', directory, '--exec', 'SELECT * FROM missing_table;']);
  assert.equal(failed.code, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /Unknown table/u);
  const retry = await runCli(['--data', directory, '--exec', '.put after recovered']);
  assert.equal(retry.code, 0, retry.stderr);
  const read = await runCli(['--data', directory, '--format', 'json', '--exec', '.get after']);
  assert.equal(read.code, 0, read.stderr);
  assert.deepEqual(JSON.parse(read.stdout), { key: 'after', value: 'recovered' });

  const store = await LSMStore.open(directory, QUIET_LSM);
  const tsdb = await TSDB.open(join(directory, 'tsdb'), QUIET_TSDB);
  t.after(async () => {
    await tsdb.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  assert.equal((await store.get('before')).toString(), 'failure');
  assert.equal((await store.get('after')).toString(), 'recovered');
  await store.put('direct', 'lock-released');
  await tsdb.close();
  await store.close();
  await assertNoTemporaryArtifacts(root);
});

test('governance rejection preserves CDC and checkpoint state while other tenants keep working', async (t) => {
  const root = await fixture(t, 'governance-recovery');
  const directory = join(root, 'engine');
  const options = {
    ...ENGINE_OPTIONS,
    cdc: true,
    search: false,
    graph: false,
    vectors: false,
    rtree: false,
  };
  const engine = await AegisEngine.open(directory, options);
  t.after(() => engine.close().catch(() => undefined));
  const http = await engine.startHTTP({
    port: 0,
    governance: {
      clock: () => 0,
      rateLimit: { capacity: 1, refillRatePerSecond: 0.001 },
      slowQuery: { thresholdMs: 0 },
    },
  });

  const accepted = await request(http, 'PUT', '/api/v1/kv/governed', { value: 'accepted' }, { tenant: 'tenant-a' });
  assert.equal(accepted.status, 200);
  const rejected = await request(http, 'PUT', '/api/v1/kv/governed', { value: 'rejected' }, { tenant: 'tenant-a' });
  assert.equal(rejected.status, 429);
  assert.equal(rejected.body.code, 'RATE_LIMITED');
  assert.equal(rejected.headers.get('retry-after'), '1000');
  assert.equal(engine.cdc.read().length, 1);
  assert.equal((await engine.get('governed')).toString(), 'accepted');

  const isolated = await request(http, 'GET', '/api/v1/kv/governed', undefined, { tenant: 'tenant-b' });
  assert.equal(isolated.status, 200);
  assert.equal(isolated.body.value, 'accepted');
  const query = await request(http, 'POST', '/api/v1/sql', { query: 'SELECT 1 AS ok' }, { tenant: 'tenant-c' });
  assert.equal(query.status, 200);
  assert.deepEqual(query.body.rows, [{ ok: 1 }]);
  assert.equal(http.governance.slowQueries.size, 1);
  assert.equal(http.governance.loadShedder.inFlight, 0);
  const metrics = await fetch(`http://127.0.0.1:${http.port}/metrics`, {
    headers: { 'x-tenant-id': 'tenant-metrics', 'x-client-id': 'cycle-8-integration' },
  });
  assert.equal(metrics.status, 200);
  const exposition = await metrics.text();
  assert.match(exposition, /aegis_governance_rate_limited_total 1/u);
  assert.match(exposition, /aegis_governance_in_flight 1/u);
  assert.equal(http.governance.loadShedder.inFlight, 0);

  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  assert.ok(checkpoint.files.includes('engine.json'));
  await engine.close();
  await assertNoTemporaryArtifacts(root);

  const reopened = await AegisEngine.open(checkpoint.directory, options);
  t.after(() => reopened.close().catch(() => undefined));
  assert.equal((await reopened.get('governed')).toString(), 'accepted');
  assert.equal(reopened.cdc.read().length, 1);
  await reopened.close();
  await assertNoTemporaryArtifacts(root);
});
