import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as immediate } from 'node:timers/promises';

import { AegisEngine, ColumnFileManager } from '../src/engine/index.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { AuthenticationError, RBAC } from '../src/security/rbac.mjs';
import {
  RESPParser,
  encodeCommand,
} from '../src/server/resp-codec.mjs';

const quietLSM = {
  backgroundFlush: false,
  backgroundCompaction: false,
};

async function fixture(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-unified-'));
  const engines = new Set();
  const clients = new Set();
  t.after(async () => {
    for (const client of clients) await client.close();
    for (const engine of engines) await engine.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    engines,
    clients,
    async open(name = 'db', options = {}) {
      const engine = await AegisEngine.open(join(directory, name), {
        lsm: quietLSM,
        tsdb: { syncOnWrite: false },
        ...options,
      });
      engines.add(engine);
      return engine;
    },
    rpc(options) {
      const client = new RPCClient({ requestTimeout: 2000, retryDelay: 5, ...options });
      clients.add(client);
      return client;
    },
    async resp(port) {
      const client = await RESPTestClient.connect(port);
      clients.add(client);
      return client;
    },
  };
}

class RESPTestClient {
  constructor(socket) {
    this.socket = socket;
    this.parser = new RESPParser();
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

  static async connect(port) {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return new RESPTestClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.resolve === wrappedResolve);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for RESP response'));
      }, 2000);
      const wrappedResolve = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      this.waiters.push({ resolve: wrappedResolve, reject });
    });
  }

  async call(...args) {
    const reply = this.next();
    this.socket.write(encodeCommand(args));
    return reply;
  }

  async close() {
    if (!this.socket.destroyed) this.socket.destroy();
  }
}

async function httpRequest(server, method, path, body, token) {
  const headers = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) };
}

async function makeAccess() {
  const rbac = new RBAC({
    tokenSecret: 'unified-engine-test-secret-32-bytes',
    scrypt: { N: 1024, r: 8, p: 1 },
  });
  await rbac.createUser('reader', 'reader-password', [], { permissions: ['kv:read'] });
  await rbac.createUser('writer', 'writer-password', [], { permissions: ['kv:read', 'kv:write'] });
  return {
    rbac,
    readerToken: await rbac.authenticate('reader', 'reader-password'),
    writerToken: await rbac.authenticate('writer', 'writer-password'),
  };
}

test('HTTP, RESP, and RPC share one engine and one CDC-producing LSM store', async (t) => {
  const env = await fixture(t);
  const engine = await env.open('shared', { cdc: true });
  const http = await engine.startHTTP({ port: 0 });
  const respServer = await engine.startRESP({ port: 0 });
  const rpcServer = await engine.startRPC({ port: 0 });
  assert.equal(http.store, engine.store);
  assert.equal(respServer.store, engine.store);
  assert.equal(rpcServer.store, engine.store);
  assert.strictEqual(await engine.startHTTP(), http);

  const put = await httpRequest(http, 'PUT', '/api/v1/kv/shared', { value: 'from-http' });
  assert.equal(put.status, 200);
  const rpc = env.rpc({ port: rpcServer.port, poolSize: 1 });
  assert.equal((await rpc.get('shared')).toString(), 'from-http');

  await rpc.put('rpc-key', 'from-rpc');
  const httpGet = await httpRequest(http, 'GET', '/api/v1/kv/rpc-key');
  assert.equal(httpGet.status, 200);
  assert.equal(httpGet.body.value, 'from-rpc');

  const resp = await env.resp(respServer.port);
  assert.equal(String(await resp.call('SET', 'resp-key', 'from-resp')), 'OK');
  assert.equal(String(await resp.call('GET', 'resp-key')), 'from-resp');
  const respRecord = JSON.parse((await rpc.get('resp-key')).toString());
  assert.equal(Buffer.from(respRecord.d, 'base64').toString(), 'from-resp');

  await engine.store.writeBatch([
    { type: 'put', key: 'batch-a', value: 'a' },
    { type: 'put', key: 'batch-b', value: 'b' },
  ]);
  assert.equal((await rpc.get('batch-b')).toString(), 'b');
  assert.deepEqual(engine.cdc.read().map((event) => event.key), [
    'shared', 'rpc-key', 'resp-key', 'batch-a', 'batch-b',
  ]);

  const stats = engine.stats();
  assert.equal(stats.state, 'open');
  assert.equal(stats.servers.http.listening, true);
  assert.equal(stats.servers.resp.listening, true);
  assert.equal(stats.servers.rpc.listening, true);
  assert.equal(stats.cdc.size, 5);
  assert.equal(stats.search.documents, 0);
  assert.equal(stats.graph.vertices, 0);
  assert.equal(stats.vectors.dimension, 3);

  await engine.stopServers();
  assert.equal(http.server.listening, false);
  assert.equal(respServer.server.listening, false);
  assert.equal(rpcServer.server.listening, false);
  assert.equal(engine.http, null);
  assert.equal(engine.resp, null);
  assert.equal(engine.rpc, null);
  await rpc.close();
  await resp.close();
});

test('CDC mirrors direct puts, atomic batches, deletes, binary values, and event listeners exactly once', async (t) => {
  const env = await fixture(t);
  const engine = await env.open('cdc', { cdc: { syncOnWrite: false } });
  const emitted = [];
  const unsubscribe = engine.onCDC((event) => emitted.push(event));

  const firstSequence = await engine.store.put('alpha', 'one');
  const batchSequence = await engine.writeBatch([
    { type: 'put', key: 'beta', value: 'two' },
    { type: 'delete', key: 'alpha' },
    { type: 'put', key: 'gamma', value: 'three' },
  ]);
  await engine.delete('beta');
  await engine.store.put(Buffer.from([0xff]), Buffer.from([0xfe, 0xfd]));

  const events = engine.cdc.read();
  assert.deepEqual(events.map((event) => event.type), ['PUT', 'DELETE', 'PUT', 'PUT', 'DELETE', 'PUT']);
  assert.deepEqual(events.map((event) => event.key), ['alpha', 'alpha', 'beta', 'gamma', 'beta', '/w==']);
  assert.equal(events[0].value, 'one');
  assert.equal(events[0].metadata.sequence, firstSequence);
  assert.equal(events[0].metadata.batchSize, 1);
  assert.deepEqual(events.slice(1, 4).map((event) => event.metadata.sequence), [
    batchSequence, batchSequence, batchSequence,
  ]);
  assert.deepEqual(events.slice(1, 4).map((event) => event.metadata.batchIndex), [0, 1, 2]);
  assert.equal(events.at(-1).value, '/v0=');
  assert.equal(events.at(-1).metadata.keyEncoding, 'base64');
  assert.equal(events.at(-1).metadata.valueEncoding, 'base64');
  assert.deepEqual(emitted, events);
  assert.equal(new Set(events.map((event) => event.lsn)).size, events.length);

  unsubscribe();
  await engine.put('after-unsubscribe', 'not-observed');
  assert.equal(emitted.length, events.length);
});

test('RBAC is enforced consistently over HTTP, RESP, RPC, and local facade calls', async (t) => {
  const env = await fixture(t);
  const { rbac, readerToken, writerToken } = await makeAccess();
  const engine = await env.open('secure', { rbac, cdc: true });
  const http = await engine.startHTTP({ port: 0 });
  const respServer = await engine.startRESP({ port: 0 });
  const rpcServer = await engine.startRPC({ port: 0 });

  assert.equal((await httpRequest(http, 'PUT', '/api/v1/kv/secure-key', { value: 'x' })).status, 401);
  const readerWrite = await httpRequest(http, 'PUT', '/api/v1/kv/secure-key', { value: 'x' }, readerToken);
  assert.equal(readerWrite.status, 403);
  assert.equal(readerWrite.body.code, 'PERMISSION_DENIED');
  assert.equal((await httpRequest(http, 'PUT', '/api/v1/kv/secure-key', { value: 'x' }, writerToken)).status, 200);
  assert.equal((await httpRequest(http, 'GET', '/api/v1/kv/secure-key', undefined, readerToken)).body.value, 'x');

  const resp = await env.resp(respServer.port);
  assert.match(String(await resp.call('SET', 'resp-secure', 'no')), /NOAUTH/u);
  assert.equal(String(await resp.call('AUTH', readerToken)), 'OK');
  assert.match(String(await resp.call('SET', 'resp-secure', 'no')), /Permission kv:write denied/u);
  assert.equal(String(await resp.call('AUTH', 'writer', 'writer-password')), 'OK');
  assert.equal(String(await resp.call('SET', 'resp-secure', 'yes')), 'OK');
  assert.equal(String(await resp.call('GET', 'resp-secure')), 'yes');

  const anonymous = env.rpc({ port: rpcServer.port, poolSize: 1 });
  await assert.rejects(anonymous.get('secure-key'), (error) => {
    assert.equal(error.remoteCode, 'AUTHENTICATION_FAILED');
    return true;
  });
  const reader = env.rpc({ port: rpcServer.port, poolSize: 2, authToken: readerToken });
  await assert.rejects(reader.put('rpc-denied', 'x'), (error) => {
    assert.equal(error.remoteCode, 'PERMISSION_DENIED');
    return true;
  });
  const writer = env.rpc({ port: rpcServer.port, poolSize: 2 });
  await writer.authenticate(writerToken);
  await writer.put('rpc-secure', 'yes');
  assert.equal((await writer.get('rpc-secure')).toString(), 'yes');
  assert.equal((await writer.get('secure-key')).toString(), 'x');

  await assert.rejects(engine.get('secure-key'), AuthenticationError);
  assert.equal((await engine.get('secure-key', { token: readerToken })).toString(), 'x');
  await assert.rejects(engine.put('local-denied', 'x', { token: readerToken }), /Permission kv:write denied/u);
  assert.equal(engine.authorize(readerToken, 'kv:read', 'secure-key'), true);
  assert.equal(engine.authorize(readerToken, 'kv:write', 'secure-key'), false);
  assert.equal(engine.cdc.read().length, 3);
});

test('clean reopen and coordinated checkpoints recover every persistent component', async (t) => {
  const env = await fixture(t);
  const options = { cdc: true, btree: true, vector: { dimension: 2 } };
  const engine = await env.open('persistent', options);
  await engine.put('durable', 'lsm-value');
  await engine.btree.put('durable', 'btree-value');
  await engine.tsdb.ingest('temperature', { room: 'lab' }, 1000, 21.5);
  engine.search.addDocument('doc-1', 'persistent unified search', { rank: 1 });
  engine.graph.addVertex('vertex-1', 'Person', { name: 'Ada' });
  engine.vectors.add('vector-1', [1, 0], { kind: 'test' });
  engine.rtree.insert([0, 51, 0, 51], { name: 'Greenwich' });
  await engine.writeColumnFile('metrics.agcf', { id: 'int32', value: 'float64' }, [
    { id: 1, value: 21.5 },
    { id: 2, value: 22.5 },
  ]);
  const reader = await engine.openColumnFile('metrics.agcf');
  const checkpoint = join(env.directory, 'checkpoint');
  const snapshot = await engine.checkpoint(checkpoint);
  assert.equal(snapshot.sequence, engine.store.lastSequence);
  assert.ok(snapshot.files.includes('engine.json'));
  assert.ok(snapshot.files.includes('lsm/CURRENT'));
  await engine.close();
  assert.equal(reader.closed, true);

  for (const [index, directory] of [join(env.directory, 'persistent'), checkpoint].entries()) {
    const recovered = await AegisEngine.open(directory, {
      lsm: quietLSM,
      tsdb: { syncOnWrite: false },
      ...options,
    });
    env.engines.add(recovered);
    assert.equal((await recovered.get('durable')).toString(), 'lsm-value');
    assert.equal((await recovered.btree.get('durable')).toString(), 'btree-value');
    assert.deepEqual(recovered.tsdb.query([], 0, 2000)[0].samples, [{ timestamp: 1000, value: 21.5 }]);
    assert.equal(recovered.search.search('unified')[0].id, 'doc-1');
    assert.equal(recovered.graph.getVertex('vertex-1').properties.name, 'Ada');
    assert.equal(recovered.vectors.search([1, 0], 1)[0].id, 'vector-1');
    assert.equal(recovered.rtree.search([0, 51, 0, 51])[0].name, 'Greenwich');
    assert.deepEqual(recovered.cdc.read().map((event) => event.key), ['durable']);
    const columns = await recovered.openColumnFile('metrics.agcf');
    assert.deepEqual(await columns.scan(), [{ id: 1, value: 21.5 }, { id: 2, value: 22.5 }]);
    await recovered.close();
    assert.equal(columns.closed, true);
  }
});

test('managed crypto, column writers, checkpoints, and lifecycle validation work end to end', async (t) => {
  const env = await fixture(t);
  const engine = await env.open('features', {
    crypto: { keyId: 'test-key', key: Buffer.alloc(32, 7) },
  });
  assert.ok(engine.columns instanceof ColumnFileManager);
  const encrypted = engine.crypto.encrypt('secret', { context: 'test' });
  assert.notEqual(encrypted.toString(), 'secret');
  assert.equal(engine.crypto.decrypt(encrypted, { expectedContext: 'test' }).toString(), 'secret');

  const writer = await engine.createColumnWriter('pending.agcf', { id: 'int32' });
  writer.addRows([{ id: 1 }, { id: 2 }]);
  const nonEmpty = join(env.directory, 'non-empty');
  await fs.mkdir(nonEmpty);
  await fs.writeFile(join(nonEmpty, 'keep'), 'x');
  await assert.rejects(engine.checkpoint(nonEmpty), /must be empty/u);
  await assert.rejects(engine.startServer('unknown'), /Unknown server protocol/u);

  await engine.close();
  assert.equal(writer.finished, true);
  assert.equal(engine.closed, true);
  assert.equal(engine.stats().state, 'closed');
  assert.throws(() => engine.checkpoint(join(env.directory, 'after-close')), /closed/u);
  await assert.rejects(engine.put('closed', 'x'), /closed/u);
  await engine.close();

  const reopened = await AegisEngine.open(join(env.directory, 'features'), { lsm: quietLSM });
  env.engines.add(reopened);
  const columns = await reopened.openColumnFile('pending.agcf');
  assert.deepEqual(await columns.scan(), [{ id: 1 }, { id: 2 }]);
});

test('shutdown closes live protocol clients and resources and permits immediate reopen', async (t) => {
  const env = await fixture(t);
  const engine = await env.open('shutdown', { cdc: true, btree: true });
  const http = await engine.startHTTP({ port: 0 });
  const respServer = await engine.startRESP({ port: 0 });
  const rpcServer = await engine.startRPC({ port: 0, gracefulTimeout: 50 });
  const resp = await env.resp(respServer.port);
  const rpc = env.rpc({ port: rpcServer.port, poolSize: 1 });
  await rpc.ping();
  assert.equal(String(await resp.call('PING')), 'PONG');
  const reader = await engine.openColumnFile('missing.agcf').catch(() => null);
  assert.equal(reader, null);

  const closing = engine.close();
  assert.strictEqual(engine.close(), closing);
  await closing;
  await immediate();
  assert.equal(http.server.listening, false);
  assert.equal(respServer.server.listening, false);
  assert.equal(rpcServer.server.listening, false);
  assert.equal(http.sockets.size, 0);
  assert.equal(respServer.clients.size, 0);
  assert.equal(rpcServer.clients.size, 0);
  assert.equal(resp.closed, true);
  assert.equal(engine.store.closed, true);
  assert.equal(engine.tsdb.stats().closed, true);
  assert.equal(engine.btree.closed, true);
  assert.equal(engine.cdc.closed, true);
  assert.equal(engine.columns.closed, true);

  const reopened = await AegisEngine.open(join(env.directory, 'shutdown'), {
    lsm: quietLSM,
    tsdb: { syncOnWrite: false },
    cdc: true,
    btree: true,
  });
  env.engines.add(reopened);
  await reopened.put('after-reopen', 'ok');
  assert.equal((await reopened.get('after-reopen')).toString(), 'ok');
  await rpc.close();
});
