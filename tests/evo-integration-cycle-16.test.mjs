import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { AegisEngine } from '../src/engine/index.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { RPCServer } from '../src/rpc/rpc-server.mjs';
import { RBAC } from '../src/security/rbac.mjs';
import { Governance } from '../src/server/governance.mjs';
import { RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';
import { RESPServer } from '../src/server/resp-server.mjs';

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
const FAST_SCRYPT = Object.freeze({ N: 512, r: 8, p: 1 });
const LARGE_FRAME_BYTES = 64 * 1024 * 1024;

/** @param {import('node:test').TestContext} t @param {string} name */
async function fixture(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c16-${name}-`));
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

function memoryStore() {
  const values = new Map();
  let sequence = 0;
  const id = (key) => Buffer.from(key).toString('base64');
  return {
    async get(key) {
      const value = values.get(id(key));
      return value === undefined ? null : Buffer.from(value);
    },
    async put(key, value) {
      values.set(id(key), Buffer.from(value));
      return ++sequence;
    },
    async delete(key) {
      values.delete(id(key));
      return ++sequence;
    },
    async writeBatch(operations) {
      for (const operation of operations) {
        if (operation.type === 'put') values.set(id(operation.key), Buffer.from(operation.value));
        else values.delete(id(operation.key));
      }
      return ++sequence;
    },
    async *scan(_start, _end, options = {}) {
      const prefix = options.prefix === undefined ? null : Buffer.from(options.prefix);
      const entries = [...values].map(([key, value]) => [Buffer.from(key, 'base64'), value]);
      entries.sort(([left], [right]) => Buffer.compare(left, right));
      let emitted = 0;
      for (const [key, value] of entries) {
        if (prefix !== null && !key.subarray(0, prefix.length).equals(prefix)) continue;
        if (options.limit !== undefined && emitted >= options.limit) break;
        emitted += 1;
        yield [key, Buffer.from(value)];
      }
    },
    stats() {
      return {
        closed: false,
        lastSequence: sequence,
        memory: { activeEntries: values.size, immutableEntries: 0, totalBytes: 0 },
      };
    },
  };
}

class RESPClient {
  /** @param {net.Socket} socket @param {object} [parserOptions] */
  constructor(socket, parserOptions = {}) {
    this.socket = socket;
    this.parser = new RESPParser(parserOptions);
    this.values = [];
    this.waiters = [];
    this.closed = false;
    socket.on('data', (chunk) => {
      for (const value of this.parser.push(chunk)) {
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve(value);
        else this.values.push(value);
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.closed = true;
      for (const waiter of this.waiters.splice(0)) waiter.reject(new Error('RESP socket closed'));
    });
  }

  /** @param {number} port @param {object} [parserOptions] */
  static async connect(port, parserOptions = {}) {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return new RESPClient(socket, parserOptions);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.resolve === wrappedResolve);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for RESP reply'));
      }, 30000);
      const wrappedResolve = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      this.waiters.push({ resolve: wrappedResolve, reject });
    });
  }

  callArgs(args) {
    const reply = this.next();
    this.socket.write(encodeCommand(args));
    return reply;
  }

  call(...args) {
    return this.callArgs(args.map((argument) => (
      typeof argument === 'number' || typeof argument === 'bigint' ? String(argument) : argument
    )));
  }

  close() {
    this.socket.destroy();
  }
}

/** @param {number} port @param {string} method @param {string} path @param {unknown} [body] @param {object} [extraHeaders] */
async function request(port, method, path, body, extraHeaders = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      connection: 'close',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) };
}

test('RESP and RPC transport oversized collections without changing stored values', { timeout: 60000 }, async (t) => {
  const store = memoryStore();
  const respServer = new RESPServer(store, { idleTimeout: 0, frameTimeout: 0 });
  const rpcServer = new RPCServer(store, {
    idleTimeout: 0,
    frameTimeout: 0,
    maxFrameSize: LARGE_FRAME_BYTES,
    maxPayloadSize: LARGE_FRAME_BYTES,
    maxWriteBufferBytes: LARGE_FRAME_BYTES,
  });
  await respServer.listen(0);
  await rpcServer.listen(0);
  const resp = await RESPClient.connect(respServer.port, {
    maxArrayLength: 200000,
    maxBufferLength: LARGE_FRAME_BYTES,
  });
  const rpc = new RPCClient({
    port: rpcServer.port,
    poolSize: 1,
    requestTimeout: 30000,
    retries: 0,
    maxFrameSize: LARGE_FRAME_BYTES,
    maxPayloadSize: LARGE_FRAME_BYTES,
    socketHighWaterMark: LARGE_FRAME_BYTES,
  });
  t.after(async () => {
    resp.close();
    await rpc.close();
    await Promise.allSettled([respServer.close(), rpcServer.close()]);
  });

  const count = 140000;
  const operations = Array.from({ length: count }, (_, index) => ({
    type: 'put', key: `rpc-${index}`, value: `value-${index}`,
  }));
  assert.equal(await rpc.batch(operations), 1);
  assert.equal((await rpc.get('rpc-0')).toString(), 'value-0');
  assert.equal((await rpc.get(`rpc-${count - 1}`)).toString(), `value-${count - 1}`);

  const pairs = Array.from({ length: count / 2 }, (_, index) => [`resp-${index}`, `value-${index}`]).flat();
  assert.equal(await resp.callArgs(['MSET', ...pairs]), 'OK');
  const keys = Array.from({ length: count / 2 }, (_, index) => `resp-${index}`);
  const replies = await resp.callArgs(['MGET', ...keys]);
  assert.equal(replies.length, count / 2);
  assert.equal(replies[0].toString(), 'value-0');
  assert.equal(replies.at(-1).toString(), `value-${count / 2 - 1}`);
});

test('dotted passwords authenticate RESP while HTTP and RPC share the same persistent engine', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'cross-protocol-auth');
  const rbac = new RBAC({ scrypt: FAST_SCRYPT, tokenSecret: Buffer.alloc(32, 0x2c) });
  const password = 'correct.horse.battery';
  await rbac.createUser('writer', password, [], { permissions: ['kv:read', 'kv:write'] });
  const engine = await AegisEngine.open(join(root, 'engine'), { ...ENGINE_OPTIONS, rbac });
  const http = await engine.startHTTP({ port: 0 });
  const respServer = await engine.startRESP({ port: 0 });
  const rpcServer = await engine.startRPC({ port: 0 });
  const resp = await RESPClient.connect(respServer.port);
  const rpc = new RPCClient({
    port: rpcServer.port,
    poolSize: 1,
    authToken: await rbac.authenticate('writer', password),
    requestTimeout: 5000,
    retries: 0,
  });
  t.after(async () => {
    resp.close();
    await rpc.close();
    await engine.close().catch(() => undefined);
  });

  const token = await rbac.authenticate('writer', password);
  assert.equal((await request(http.port, 'PUT', '/api/v1/kv/http-key', { value: 'from-http' }, {
    authorization: `Bearer ${token}`,
  })).status, 200);
  assert.equal((await rpc.get('http-key')).toString(), 'from-http');
  await rpc.put('rpc-key', 'from-rpc');
  assert.equal((await request(http.port, 'GET', '/api/v1/kv/rpc-key', undefined, {
    authorization: `Bearer ${token}`,
  })).body.value, 'from-rpc');

  assert.equal(await resp.call('AUTH', 'writer', password), 'OK');
  assert.equal(await resp.call('SET', 'resp-key', 'from-resp'), 'OK');
  assert.equal((await resp.call('GET', 'resp-key')).toString(), 'from-resp');
  const typed = JSON.parse((await rpc.get('resp-key')).toString());
  assert.equal(Buffer.from(typed.d, 'base64').toString(), 'from-resp');

  const hello = await resp.call(
    'HELLO', '3', 'SETNAME', 'cycle16-writer', 'AUTH', 'writer', password,
  );
  assert.ok(hello instanceof Map);
  assert.equal([...hello].find(([key]) => key.toString() === 'proto')[1], 3);
  assert.equal((await resp.call('CLIENT', 'GETNAME')).toString(), 'cycle16-writer');
  assert.equal(await resp.call('SET', 'hello-key', 'complete-options'), 'OK');
  assert.equal((await resp.call('GET', 'hello-key')).toString(), 'complete-options');

  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('HTTP governance rolls back rejected and failed admissions before checkpoint reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'governance-rollback');
  const delegate = new Governance({
    quota: { maxQps: 2 },
    rateLimit: {
      maxBuckets: 1,
      tokenBucket: { capacity: 1, refillRatePerSecond: 0 },
    },
    clock: () => 0,
  });
  const governance = {
    quotas: delegate.quotas,
    shouldGovern: (path) => delegate.shouldGovern(path),
    check: (context) => delegate.checkRequest(context),
    recordQuery: (...args) => delegate.recordQuery(...args),
    stats: () => delegate.stats(),
    prometheus: () => delegate.prometheus(),
  };
  let engine = await AegisEngine.open(join(root, 'engine'), ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  const http = await engine.startHTTP({ port: 0, governance });
  const put = (tenant, client, key) => request(http.port, 'PUT', `/api/v1/kv/${key}`, { value: key }, {
    'x-tenant-id': tenant,
    'x-client-id': client,
  });

  assert.equal((await put('main', 'one', 'allowed-first')).status, 200);
  assert.equal(delegate.quotas.stats().admitted, 1);
  const rejected = await put('main', 'two', 'rejected-rate');
  assert.equal(rejected.status, 429);
  assert.equal(delegate.quotas.stats().admitted, 1);

  delegate.rateLimiter.reset();
  assert.equal((await put('main', 'two', 'allowed-after-rejection')).status, 200);
  assert.equal(delegate.quotas.stats().admitted, 2);

  const consume = delegate.rateLimiter.consumeWithDetails;
  delegate.rateLimiter.consumeWithDetails = () => { throw new Error('injected rate failure'); };
  const failed = await put('failure', 'one', 'rejected-failure');
  assert.equal(failed.status, 500);
  assert.equal(failed.body.code, 'INTERNAL_ERROR');
  assert.equal(delegate.quotas.stats().admitted, 2);
  delegate.rateLimiter.consumeWithDetails = consume;
  delegate.rateLimiter.reset();
  assert.equal((await put('failure', 'one', 'allowed-after-failure')).status, 200);
  assert.equal(delegate.quotas.stats().admitted, 3);

  assert.equal(await engine.store.get('rejected-rate'), null);
  assert.equal(await engine.store.get('rejected-failure'), null);
  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  await engine.close();

  engine = await AegisEngine.open(checkpoint.directory, ENGINE_OPTIONS);
  for (const key of ['allowed-first', 'allowed-after-rejection', 'allowed-after-failure']) {
    assert.equal((await engine.get(key)).toString(), key);
  }
  assert.equal(await engine.get('rejected-rate'), null);
  assert.equal(await engine.get('rejected-failure'), null);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('interrupted HTTP request bodies reject without ghost writes or close hangs', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'interrupted-body');
  let engine = await AegisEngine.open(join(root, 'engine'), ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  const http = await engine.startHTTP({ port: 0 });
  const aborted = deferred();
  let observedError = null;
  const readBody = http._readBody.bind(http);
  http._readBody = async (incoming) => {
    try {
      return await readBody(incoming);
    } catch (error) {
      if (error?.code === 'REQUEST_ABORTED') {
        observedError = error;
        aborted.resolve();
      }
      throw error;
    }
  };
  let abortedWrites = 0;
  const put = engine.store.put.bind(engine.store);
  engine.store.put = async (key, value, options) => {
    if (Buffer.from(key).toString() === 'aborted') abortedWrites += 1;
    return put(key, value, options);
  };

  const socket = net.createConnection({ port: http.port, host: '127.0.0.1' });
  t.after(() => socket.destroy());
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write([
    'PUT /api/v1/kv/aborted HTTP/1.1',
    'Host: 127.0.0.1',
    'Content-Type: application/json',
    'Content-Length: 128',
    'Connection: close',
    '',
    '{"value":"incomplete',
  ].join('\r\n'));
  await delay(20);
  socket.destroy();
  await aborted.promise;
  assert.equal(observedError.code, 'REQUEST_ABORTED');
  assert.equal(abortedWrites, 0);
  assert.equal(await engine.store.get('aborted'), null);
  for (let attempt = 0; http._requests.size > 0 && attempt < 500; attempt += 1) await delay(10);
  assert.equal(http._requests.size, 0);

  assert.equal((await request(http.port, 'PUT', '/api/v1/kv/healthy', { value: 'written' })).status, 200);
  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  await engine.close();
  engine = await AegisEngine.open(checkpoint.directory, ENGINE_OPTIONS);
  assert.equal(await engine.get('aborted'), null);
  assert.equal((await engine.get('healthy')).toString(), 'written');
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('engine close drains accepted HTTP storage work before closing components', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'ordered-shutdown');
  let engine = await AegisEngine.open(join(root, 'engine'), ENGINE_OPTIONS);
  const entered = deferred();
  const release = deferred();
  const originalPut = engine.store.put.bind(engine.store);
  engine.store.put = async (key, value, options) => {
    if (Buffer.from(key).toString() === 'drained') {
      entered.resolve();
      await release.promise;
    }
    return originalPut(key, value, options);
  };
  t.after(async () => {
    release.resolve();
    await engine.close().catch(() => undefined);
  });
  const http = await engine.startHTTP({ port: 0 });
  const events = [];
  const closeHTTP = http.close.bind(http);
  http.close = async () => {
    events.push('http-start');
    await closeHTTP();
    events.push('http-end');
  };
  const closeTSDB = engine.tsdb.close.bind(engine.tsdb);
  engine.tsdb.close = async () => {
    events.push('tsdb-close');
    await closeTSDB();
  };
  const closeStore = engine.store.close.bind(engine.store);
  engine.store.close = async () => {
    events.push('store-close');
    await closeStore();
  };

  await engine.tsdb.ingest('shutdown_metric', { host: 'local' }, 1000, 42);
  const pending = request(http.port, 'PUT', '/api/v1/kv/drained', { value: 'persisted' })
    .catch((error) => ({ status: 0, error }));
  await entered.promise;
  let closed = false;
  const closing = engine.close().then(() => { closed = true; });
  await delay(30);
  assert.equal(closed, false);
  assert.equal(engine.store.closed, false);
  assert.equal(engine.tsdb.stats().closed, false);
  assert.deepEqual(events, ['http-start']);

  release.resolve();
  await closing;
  await pending;
  assert.equal(closed, true);
  assert.ok(events.indexOf('http-end') < events.indexOf('tsdb-close'));
  assert.ok(events.indexOf('http-end') < events.indexOf('store-close'));
  assert.equal(engine.store.closed, true);
  assert.equal(engine.tsdb.stats().closed, true);

  engine = await AegisEngine.open(join(root, 'engine'), ENGINE_OPTIONS);
  assert.equal((await engine.get('drained')).toString(), 'persisted');
  assert.deepEqual(engine.tsdb.query([], 0, 1000)[0].samples, [{ timestamp: 1000, value: 42 }]);
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('invalid TLS configuration rolls back partial protocol startup without temporary artifacts', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'tls-startup-rollback');
  const engine = await AegisEngine.open(join(root, 'engine'), ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));

  await assert.rejects(engine.startServers({
    http: { port: 0 },
    resp: {
      port: 0,
      tls: { key: 'test-key', cert: 'test-cert', requestCert: 'false' },
    },
    rpc: { port: 0 },
  }), { name: 'TypeError', message: 'tls.requestCert must be a boolean' });
  assert.equal(engine.state, 'open');
  assert.equal(engine.http, null);
  assert.equal(engine.resp, null);
  assert.equal(engine.rpc, null);
  assert.deepEqual(engine.servers, { http: null, resp: null, rpc: null });

  await engine.startServers({ http: { port: 0 }, rpc: { port: 0 } });
  assert.equal(engine.http.server.listening, true);
  assert.equal(engine.rpc.server.listening, true);
  await engine.put('after-startup-rollback', 'usable');
  await engine.stopServers();
  assert.equal((await engine.get('after-startup-rollback')).toString(), 'usable');
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});
