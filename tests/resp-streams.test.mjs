import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RESPError, RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';
import { RESPServer } from '../src/server/resp-server.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';

const STORE_OPTIONS = {
  backgroundFlush: false,
  backgroundCompaction: false,
};

class TestClient {
  constructor(socket) {
    this.socket = socket;
    this.parser = new RESPParser();
    this.values = [];
    this.waiters = [];
    socket.on('data', (chunk) => {
      for (const value of this.parser.push(chunk)) {
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve(value);
        else this.values.push(value);
      }
    });
    socket.on('error', () => undefined);
  }

  static async connect(port) {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return new TestClient(socket);
  }

  next(timeout = 3000) {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.resolve === wrappedResolve);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for RESP reply'));
      }, timeout);
      const wrappedResolve = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      this.waiters.push({ resolve: wrappedResolve, reject });
    });
  }

  call(...args) {
    const reply = this.next();
    this.socket.write(encodeCommand(args.map((arg) => typeof arg === 'number' || typeof arg === 'bigint'
      ? String(arg)
      : arg)));
    return reply;
  }

  close() {
    this.socket.destroy();
  }
}

async function setup(t, options = {}) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-resp-streams-'));
  const store = await LSMStore.open(directory, STORE_OPTIONS);
  const server = new RESPServer(store, options);
  await server.listen(0, '127.0.0.1');
  const clients = new Set();
  t.after(async () => {
    for (const client of clients) client.close();
    await server.close();
    if (!store.closed) await store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    store,
    server,
    async client() {
      const client = await TestClient.connect(server.port);
      clients.add(client);
      return client;
    },
  };
}

function text(value) {
  return Buffer.isBuffer(value) ? value.toString() : value;
}

function ids(entries) {
  return entries.map((entry) => entry[0].toString());
}

function streamIDs(reply) {
  return reply.map(([, entries]) => ids(entries));
}

function assertError(reply, pattern) {
  assert.ok(reply instanceof RESPError, `expected RESPError, received ${reply}`);
  assert.match(reply.message, pattern);
}

function mapEntry(map, key) {
  for (const [candidate, value] of map) {
    if (text(candidate) === key) return value;
  }
  return undefined;
}

test('XADD auto-generates monotonic IDs and validates explicit IDs and field pairs', async (t) => {
  let now = 1000;
  const env = await setup(t, { now: () => now });
  const client = await env.client();

  assert.deepEqual(await client.call('XADD', 'events', '*', 'kind', 'first'), Buffer.from('1000-0'));
  assert.deepEqual(await client.call('XADD', 'events', '*', 'kind', 'second'), Buffer.from('1000-1'));
  now = 900;
  assert.deepEqual(await client.call('XADD', 'events', '*', 'kind', 'clock-backwards'), Buffer.from('1000-2'));
  now = 1001;
  assert.deepEqual(await client.call('XADD', 'events', '*', 'kind', 'next-ms'), Buffer.from('1001-0'));
  assert.deepEqual(await client.call('XADD', 'events', '1001-1', 'kind', 'explicit'), Buffer.from('1001-1'));
  assertError(await client.call('XADD', 'events', '1001-1', 'kind', 'duplicate'), /^ERR .*equal or smaller/);
  assertError(await client.call('XADD', 'events', '1000-999', 'kind', 'old'), /^ERR .*equal or smaller/);
  assertError(await client.call('XADD', 'events', '0-0', 'kind', 'zero'), /^ERR .*greater than 0-0/);
  assertError(await client.call('XADD', 'events', '1001-*', 'kind', 'partial'), /^ERR Invalid stream ID/);
  assertError(await client.call('XADD', 'events', '*', 'field-without-value'), /wrong number of arguments/);
  assert.equal(await client.call('XLEN', 'events'), 5);

  const binaryField = Buffer.from([0, 255, 1]);
  const binaryValue = Buffer.from([13, 10, 0, 254]);
  assert.deepEqual(await client.call('XADD', 'events', '*', binaryField, binaryValue), Buffer.from('1001-2'));
  const entries = await client.call('XRANGE', 'events', '1001-2', '1001-2');
  assert.deepEqual(entries, [[Buffer.from('1001-2'), [binaryField, binaryValue]]]);

  now = 0;
  assert.deepEqual(await client.call('XADD', 'zero-time', '*', 'f', 'v'), Buffer.from('0-1'));
});

test('XLEN, XRANGE, and XREVRANGE implement bounds, exclusivity, ordering, and COUNT', async (t) => {
  const env = await setup(t);
  const client = await env.client();
  for (const id of ['1-0', '1-1', '2-0', '3-5']) {
    await client.call('XADD', 'stream', id, 'id', id);
  }

  assert.equal(await client.call('XLEN', 'stream'), 4);
  assert.equal(await client.call('XLEN', 'missing'), 0);
  const all = await client.call('XRANGE', 'stream', '-', '+');
  assert.deepEqual(ids(all), ['1-0', '1-1', '2-0', '3-5']);
  assert.deepEqual(all[1], [Buffer.from('1-1'), [Buffer.from('id'), Buffer.from('1-1')]]);
  assert.deepEqual(ids(await client.call('XRANGE', 'stream', '1', '2')), ['1-0', '1-1', '2-0']);
  assert.deepEqual(ids(await client.call('XRANGE', 'stream', '(1-1', '(3-5')), ['2-0']);
  assert.deepEqual(ids(await client.call('XRANGE', 'stream', '-', '+', 'COUNT', 2)), ['1-0', '1-1']);
  assert.deepEqual(await client.call('XRANGE', 'stream', '-', '+', 'COUNT', 0), []);
  assert.deepEqual(ids(await client.call('XREVRANGE', 'stream', '+', '-')), ['3-5', '2-0', '1-1', '1-0']);
  assert.deepEqual(ids(await client.call('XREVRANGE', 'stream', '+', '-', 'COUNT', 2)), ['3-5', '2-0']);
  assert.deepEqual(ids(await client.call('XREVRANGE', 'stream', '(3-5', '(1-0')), ['2-0', '1-1']);
  assert.deepEqual(await client.call('XRANGE', 'stream', '4', '+'), []);
  assert.deepEqual(await client.call('XRANGE', 'missing', '-', '+'), []);
  assert.deepEqual(await client.call('XREVRANGE', 'missing', '+', '-'), []);

  assertError(await client.call('XRANGE', 'stream', '-', '+', 'COUNT', -1), /^ERR COUNT/);
  assertError(await client.call('XRANGE', 'stream', '-', '+', 'LIMIT', 1), /^ERR syntax error/);
  assertError(await client.call('XRANGE', 'stream', 'bad', '+'), /^ERR Invalid stream ID/);
  assertError(await client.call('XREVRANGE', 'stream', '+'), /wrong number of arguments/);
});

test('XREAD performs non-blocking snapshot reads with per-stream IDs and COUNT', async (t) => {
  const env = await setup(t);
  const client = await env.client();
  for (const id of ['1-0', '2-0', '3-0']) await client.call('XADD', 'a', id, 'stream', 'a');
  for (const id of ['5-0', '6-0']) await client.call('XADD', 'b', id, 'stream', 'b');

  const fromZero = await client.call('XREAD', 'STREAMS', 'a', 'b', '0-0', '5-0');
  assert.deepEqual(fromZero.map(([key]) => text(key)), ['a', 'b']);
  assert.deepEqual(streamIDs(fromZero), [['1-0', '2-0', '3-0'], ['6-0']]);

  const counted = await client.call('XREAD', 'COUNT', 2, 'STREAMS', 'a', 'b', '0-0', '5-0');
  assert.deepEqual(streamIDs(counted), [['1-0', '2-0'], ['6-0']]);
  const incremental = await client.call('XREAD', 'STREAMS', 'a', 'b', '2-0', '6-0');
  assert.deepEqual(incremental.map(([key]) => text(key)), ['a']);
  assert.deepEqual(streamIDs(incremental), [['3-0']]);
  assert.equal(await client.call('XREAD', 'STREAMS', 'a', 'b', '3-0', '6-0'), null);
  assert.equal(await client.call('XREAD', 'STREAMS', 'missing', '0-0'), null);

  await client.call('HELLO', 3);
  const map = await client.call('XREAD', 'COUNT', 1, 'STREAMS', 'a', 'b', '0-0', '0-0');
  assert.ok(map instanceof Map);
  assert.deepEqual(ids(mapEntry(map, 'a')), ['1-0']);
  assert.deepEqual(ids(mapEntry(map, 'b')), ['5-0']);
  assert.equal(await client.call('XREAD', 'STREAMS', 'a', '3-0'), null);
  await client.call('HELLO', 2);

  await client.call('XADD', 'a', '4-0', 'stream', 'a');
  assert.deepEqual(streamIDs(await client.call('XREAD', 'STREAMS', 'a', '3-0')), [['4-0']]);
  assertError(await client.call('XREAD', 'COUNT', 0, 'STREAMS', 'a', '0-0'), /^ERR COUNT/);
  assertError(await client.call('XREAD', 'BLOCK', 1, 'STREAMS', 'a', '0-0'), /^ERR syntax error/);
  assertError(await client.call('XREAD', 'STREAMS', 'a', 'b', '0-0'), /^ERR syntax error/);
  assertError(await client.call('XREAD', 'STREAMS', 'a', '$'), /^ERR Invalid stream ID/);
});

test('XDEL counts unique existing entries and preserves the stream last ID', async (t) => {
  const env = await setup(t, { now: () => 10 });
  const client = await env.client();
  for (const id of ['1-0', '2-0', '3-0']) await client.call('XADD', 'stream', id, 'f', id);

  assert.equal(await client.call('XDEL', 'stream', '2-0', '2', '99-0'), 1);
  assert.equal(await client.call('XLEN', 'stream'), 2);
  assert.equal(await client.call('XDEL', 'missing', '1-0'), 0);
  assert.equal(await client.call('XDEL', 'stream', '1-0', '3-0'), 2);
  assert.equal(await client.call('XLEN', 'stream'), 0);
  assert.equal(await client.call('EXISTS', 'stream'), 1);
  assert.deepEqual(await client.call('XRANGE', 'stream', '-', '+'), []);
  assert.deepEqual(await client.call('XADD', 'stream', '*', 'f', 'after-delete'), Buffer.from('10-0'));
  assertError(await client.call('XADD', 'stream', '3-0', 'f', 'old-last-id'), /equal or smaller/);
  assertError(await client.call('XDEL', 'stream', 'invalid'), /^ERR Invalid stream ID/);
  assert.deepEqual(ids(await client.call('XRANGE', 'stream', '-', '+')), ['10-0']);
});

test('stream commands enforce WRONGTYPE against every existing Redis data type', async (t) => {
  const env = await setup(t);
  const client = await env.client();
  await client.call('SET', 'string', 'value');
  await client.call('HSET', 'hash', 'field', 'value');
  await client.call('RPUSH', 'list', 'value');
  await client.call('ZADD', 'zset', 1, 'member');

  for (const key of ['string', 'hash', 'list', 'zset']) {
    assertError(await client.call('XLEN', key), /^WRONGTYPE/);
    assertError(await client.call('XRANGE', key, '-', '+'), /^WRONGTYPE/);
    assertError(await client.call('XREVRANGE', key, '+', '-'), /^WRONGTYPE/);
    assertError(await client.call('XREAD', 'STREAMS', key, '0-0'), /^WRONGTYPE/);
    assertError(await client.call('XADD', key, '*', 'f', 'v'), /^WRONGTYPE/);
    assertError(await client.call('XDEL', key, '1-0'), /^WRONGTYPE/);
  }

  await client.call('XADD', 'stream', '1-0', 'f', 'v');
  for (const args of [
    ['GET', 'stream'],
    ['INCR', 'stream'],
    ['HGET', 'stream', 'f'],
    ['HSET', 'stream', 'f', 'v'],
    ['LLEN', 'stream'],
    ['LPUSH', 'stream', 'v'],
    ['ZCARD', 'stream'],
    ['ZADD', 'stream', 1, 'member'],
  ]) assertError(await client.call(...args), /^WRONGTYPE/);
});

test('stream commands participate in MULTI and EXEC', async (t) => {
  const env = await setup(t);
  const client = await env.client();
  assert.equal(await client.call('MULTI'), 'OK');
  assert.equal(await client.call('XADD', 'tx-stream', '1-0', 'f', 'v'), 'QUEUED');
  assert.equal(await client.call('XLEN', 'tx-stream'), 'QUEUED');
  assert.equal(await client.call('XREAD', 'STREAMS', 'tx-stream', '0-0'), 'QUEUED');
  const results = await client.call('EXEC');
  assert.deepEqual(results[0], Buffer.from('1-0'));
  assert.equal(results[1], 1);
  assert.deepEqual(ids(results[2][0][1]), ['1-0']);
});

test('stream RBAC enforces kv read/write permissions for every XREAD key', async (t) => {
  const checks = [];
  const rbac = {
    verifySession(token) {
      if (token !== 'valid-session') throw new Error('invalid token');
      return { sub: 'stream-user' };
    },
    async authenticate() {
      return 'valid-session';
    },
    assertAuthorized(username, permission, key) {
      checks.push({ username, permission, key });
      if (!key.startsWith('allowed:')) throw new Error(`NOPERM ${permission} denied for ${key}`);
    },
  };
  const env = await setup(t, { rbac });
  const client = await env.client();
  assertError(await client.call('XLEN', 'allowed:a'), /^NOAUTH/);
  assert.equal(await client.call('AUTH', 'valid-session'), 'OK');

  assert.deepEqual(await client.call('XADD', 'allowed:a', '1-0', 'f', 'v'), Buffer.from('1-0'));
  assert.deepEqual(await client.call('XADD', 'allowed:b', '2-0', 'f', 'v'), Buffer.from('2-0'));
  assert.equal(await client.call('XLEN', 'allowed:a'), 1);
  assert.deepEqual(ids(await client.call('XRANGE', 'allowed:a', '-', '+')), ['1-0']);
  assert.deepEqual(ids(await client.call('XREVRANGE', 'allowed:a', '+', '-')), ['1-0']);
  const reply = await client.call('XREAD', 'COUNT', 1, 'STREAMS', 'allowed:a', 'allowed:b', '0-0', '0-0');
  assert.deepEqual(streamIDs(reply), [['1-0'], ['2-0']]);
  assert.equal(await client.call('XDEL', 'allowed:a', '1-0'), 1);

  for (const args of [
    ['XLEN', 'secret:a'],
    ['XRANGE', 'secret:a', '-', '+'],
    ['XREVRANGE', 'secret:a', '+', '-'],
    ['XREAD', 'STREAMS', 'allowed:a', 'secret:a', '0-0', '0-0'],
    ['XADD', 'secret:a', '*', 'f', 'v'],
    ['XDEL', 'secret:a', '1-0'],
  ]) assertError(await client.call(...args), /^NOPERM/);

  const read = await client.call('XREAD', 'STREAMS', 'allowed:a', 'allowed:b', '0-0', '0-0');
  assert.deepEqual(streamIDs(read), [[], ['2-0']].filter((entry) => entry.length > 0));
  assert.ok(checks.some((check) => check.permission === 'kv:write' && check.key === 'allowed:a'));
  assert.ok(checks.some((check) => check.permission === 'kv:read' && check.key === 'allowed:a'));
  assert.ok(checks.some((check) => check.permission === 'kv:read' && check.key === 'allowed:b'));
  assert.ok(checks.every((check) => check.username === 'stream-user'));
});

test('stream entries, binary fields, deletions, and last ID survive LSMStore reopen', async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-resp-streams-reopen-'));
  let store = await LSMStore.open(directory, STORE_OPTIONS);
  let server = new RESPServer(store, { now: () => 50 });
  await server.listen(0, '127.0.0.1');
  let client = await TestClient.connect(server.port);
  t.after(async () => {
    client.close();
    await server.close();
    if (!store.closed) await store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const binary = Buffer.from([0, 255, 13, 10]);
  await client.call('XADD', 'durable', '10-0', 'first', 'one');
  await client.call('XADD', 'durable', '10-1', 'deleted', 'yes');
  await client.call('XADD', 'durable', '10-2', binary, binary);
  assert.equal(await client.call('XDEL', 'durable', '10-1'), 1);
  client.close();
  await server.close();
  await store.close();

  store = await LSMStore.open(directory, STORE_OPTIONS);
  server = new RESPServer(store, { now: () => 1 });
  await server.listen(0, '127.0.0.1');
  client = await TestClient.connect(server.port);
  assert.equal(await client.call('XLEN', 'durable'), 2);
  const entries = await client.call('XRANGE', 'durable', '-', '+');
  assert.deepEqual(ids(entries), ['10-0', '10-2']);
  assert.deepEqual(entries[1][1], [binary, binary]);
  assert.deepEqual(await client.call('XADD', 'durable', '*', 'after', 'reopen'), Buffer.from('10-3'));
  assertError(await client.call('XADD', 'durable', '10-2', 'old', 'id'), /equal or smaller/);
  assert.deepEqual(streamIDs(await client.call('XREAD', 'STREAMS', 'durable', '10-2')), [['10-3']]);
});
