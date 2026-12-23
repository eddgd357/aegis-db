import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LSMStore } from '../src/storage/lsm-store.mjs';
import {
  RESPError,
  RESPParser,
  RESPProtocolError,
  encodeCommand,
  encodeRESP,
  simpleString,
} from '../src/server/resp-codec.mjs';
import { RESPServer } from '../src/server/resp-server.mjs';

const quietOptions = {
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

  write(args) {
    this.socket.write(encodeCommand(args.map((arg) => typeof arg === 'number' || typeof arg === 'bigint'
      ? String(arg)
      : arg)));
  }

  call(...args) {
    const reply = this.next();
    this.write(args);
    return reply;
  }

  raw(data) {
    const reply = this.next();
    this.socket.write(data);
    return reply;
  }

  close() {
    this.socket.destroy();
  }
}

async function setup(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-resp-'));
  const store = await LSMStore.open(directory, quietOptions);
  const server = new RESPServer(store);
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

function mapValue(map, key) {
  for (const [candidate, value] of map) {
    if (Buffer.isBuffer(candidate) && candidate.toString() === key) return value;
    if (candidate === key) return value;
  }
  return undefined;
}

function strings(values) {
  return values.map((value) => Buffer.isBuffer(value) ? value.toString() : value);
}

test('codec handles byte-wise partial frames, binary bulks, inline commands, and pipelining', () => {
  const parser = new RESPParser();
  const binary = Buffer.from([0, 13, 10, 255, 1]);
  const frames = Buffer.concat([
    encodeCommand(['SET', Buffer.from([0, 255]), binary]),
    Buffer.from('PING\r\n'),
    encodeCommand(['ECHO', 'next']),
  ]);
  const decoded = [];
  for (const byte of frames) decoded.push(...parser.push(Buffer.from([byte])));
  assert.equal(decoded.length, 3);
  assert.deepEqual(decoded[0].slice(0, 2), [Buffer.from('SET'), Buffer.from([0, 255])]);
  assert.deepEqual(decoded[0][2], binary);
  assert.deepEqual(decoded[1], [Buffer.from('PING')]);
  assert.deepEqual(decoded[2], [Buffer.from('ECHO'), Buffer.from('next')]);
  assert.equal(parser.bufferedBytes, 0);

  assert.deepEqual(parser.push(Buffer.from('\r\nPING one\r\nPING two\r\n')), [
    [Buffer.from('PING'), Buffer.from('one')],
    [Buffer.from('PING'), Buffer.from('two')],
  ]);
});

test('codec round-trips RESP2 and RESP3 values, errors, maps, sets, nulls, booleans, and doubles', () => {
  const parser = new RESPParser();
  const values = [
    simpleString('OK'),
    new RESPError('ERR example'),
    42,
    9007199254740993n,
    Buffer.from('bulk'),
    null,
    true,
    false,
    1.25,
    Number.POSITIVE_INFINITY,
    new Map([[Buffer.from('key'), Buffer.from('value')], [Buffer.from('n'), 2]]),
    new Set([Buffer.from('a'), Buffer.from('b')]),
    [1, null, Buffer.from('nested')],
  ];
  const decoded = parser.push(Buffer.concat(values.map((value) => encodeRESP(value, 3))));
  assert.equal(decoded[0], 'OK');
  assert.ok(decoded[1] instanceof RESPError);
  assert.equal(decoded[1].message, 'ERR example');
  assert.equal(decoded[2], 42);
  assert.equal(decoded[3], 9007199254740993n);
  assert.deepEqual(decoded[4], Buffer.from('bulk'));
  assert.equal(decoded[5], null);
  assert.equal(decoded[6], true);
  assert.equal(decoded[7], false);
  assert.equal(decoded[8], 1.25);
  assert.equal(decoded[9], Number.POSITIVE_INFINITY);
  assert.deepEqual(decoded[10], values[10]);
  assert.deepEqual(decoded[11], values[11]);
  assert.deepEqual(decoded[12], values[12]);

  assert.equal(encodeRESP(null, 2).toString(), '$-1\r\n');
  assert.equal(encodeRESP(null, 3).toString(), '_\r\n');
  assert.equal(encodeRESP(true, 2).toString(), ':1\r\n');
  assert.equal(encodeRESP(true, 3).toString(), '#t\r\n');
  assert.equal(encodeRESP(new Map([['a', 1]]), 2).toString(), '*2\r\n$1\r\na\r\n:1\r\n');
  assert.equal(encodeRESP(new Set(['a']), 3).toString(), '~1\r\n$1\r\na\r\n');
});

test('codec strictly rejects oversized, malformed, and over-deep frames without retaining payloads', () => {
  assert.throws(() => new RESPParser({ maxBulkLength: 4 }).push('$5\r\n'), RESPProtocolError);
  assert.throws(() => new RESPParser({ maxArrayLength: 2 }).push('*3\r\n'), RESPProtocolError);
  assert.throws(() => new RESPParser({ maxArrayLength: 1 }).push('%2\r\n'), RESPProtocolError);
  assert.throws(() => new RESPParser({ maxDepth: 2 }).push(
    '*1\r\n*1\r\n*1\r\n:1\r\n',
  ), RESPProtocolError);
  assert.throws(() => new RESPParser().push('$3\r\nabcd\r\n'), RESPProtocolError);
  assert.throws(() => new RESPParser().push('#maybe\r\n'), RESPProtocolError);
  assert.throws(() => new RESPParser({ maxLineLength: 8 }).push('PING 123456789\r\n'), RESPProtocolError);
  const parser = new RESPParser({ maxBulkLength: 4 });
  assert.throws(() => parser.push('$999999999999999\r\n'), /Bulk length limit|Invalid bulk length/);
  assert.equal(parser.bufferedBytes, 0);
});

test('connection, metadata, client names, and database administration work over TCP', async (t) => {
  const env = await setup(t);
  const client = await env.client();
  assert.equal(await client.call('PING'), 'PONG');
  assert.deepEqual(await client.call('PING', 'hello'), Buffer.from('hello'));
  assert.deepEqual(await client.call('ECHO', Buffer.from([0, 255])), Buffer.from([0, 255]));
  assert.equal(await client.raw('PING\r\n'), 'PONG');
  assert.equal(await client.call('CLIENT', 'SETNAME', 'worker-1'), 'OK');
  assert.deepEqual(await client.call('CLIENT', 'GETNAME'), Buffer.from('worker-1'));
  assert.ok(await client.call('CLIENT', 'ID') >= 1);

  const hello3 = await client.call('HELLO', 3);
  assert.ok(hello3 instanceof Map);
  assert.equal(mapValue(hello3, 'proto'), 3);
  assert.equal(mapValue(hello3, 'server').toString(), 'aegis-db');
  const hello2 = await client.call('HELLO', 2);
  assert.ok(Array.isArray(hello2));
  assert.equal(await client.call('SET', 'admin:key', 'value'), 'OK');
  assert.equal(await client.call('DBSIZE'), 1);
  const info = await client.call('INFO');
  assert.match(info.toString(), /# Server/);
  assert.ok(await client.call('COMMAND', 'COUNT') >= 50);
  assert.equal(await client.call('FLUSHDB'), 'OK');
  assert.equal(await client.call('DBSIZE'), 0);

  const protocolError = await client.call('HELLO', 4);
  assert.ok(protocolError instanceof RESPError);
  assert.match(protocolError.message, /^NOPROTO/);
  assert.equal(await client.call('QUIT'), 'OK');
});

test('string and generic key commands support binary data, options, integer math, scans, and type errors', async (t) => {
  const env = await setup(t);
  const client = await env.client();
  const binaryKey = Buffer.from([0, 255, 1]);
  const binaryValue = Buffer.from([0, 13, 10, 255]);
  assert.equal(await client.call('SET', binaryKey, binaryValue), 'OK');
  assert.deepEqual(await client.call('GET', binaryKey), binaryValue);
  assert.equal(await client.call('SET', 'conditional', 'first', 'NX'), 'OK');
  assert.equal(await client.call('SET', 'conditional', 'second', 'NX'), null);
  assert.equal(await client.call('SET', 'missing', 'value', 'XX'), null);
  assert.equal(await client.call('SET', 'conditional', 'second', 'XX'), 'OK');
  assert.deepEqual(await client.call('GET', 'conditional'), Buffer.from('second'));

  assert.equal(await client.call('MSET', 'a', '1', 'b', '2'), 'OK');
  assert.deepEqual(await client.call('MGET', 'a', 'absent', 'b'), [
    Buffer.from('1'), null, Buffer.from('2'),
  ]);
  assert.equal(await client.call('INCR', 'counter'), 1);
  assert.equal(await client.call('INCRBY', 'counter', 9), 10);
  assert.equal(await client.call('DECR', 'counter'), 9);
  assert.equal(await client.call('DECRBY', 'counter', 4), 5);
  assert.equal(await client.call('APPEND', 'counter', '5'), 2);
  assert.deepEqual(await client.call('GET', 'counter'), Buffer.from('55'));
  assert.equal(await client.call('STRLEN', 'counter'), 2);
  assert.equal(await client.call('STRLEN', 'none'), 0);
  assert.equal(await client.call('EXISTS', 'a', 'a', 'none'), 2);
  assert.equal(await client.call('DEL', 'a', 'a', 'none', 'b'), 2);
  assert.equal(await client.call('EXISTS', 'a', 'b'), 0);

  await client.call('MSET', 'scan:a', '1', 'scan:b', '2', 'other', '3');
  assert.deepEqual(strings(await client.call('KEYS', 'scan:*')).sort(), ['scan:a', 'scan:b']);
  const scan = await client.call('SCAN', 0, 'MATCH', 'scan:*', 'COUNT', 100);
  assert.equal(scan[0].toString(), '0');
  assert.deepEqual(strings(scan[1]).sort(), ['scan:a', 'scan:b']);
  const wrongType = await client.call('INCR', 'conditional');
  assert.ok(wrongType instanceof RESPError);
  assert.match(wrongType.message, /not an integer/);
});

test('TTL expiration, persist, and conditional expiration semantics are enforced', async (t) => {
  const env = await setup(t);
  const client = await env.client();
  assert.equal(await client.call('SET', 'short', 'value', 'PX', 45), 'OK');
  const ttl = await client.call('TTL', 'short');
  assert.ok(ttl === 0 || ttl === 1);
  assert.equal(await client.call('PERSIST', 'short'), 1);
  assert.equal(await client.call('TTL', 'short'), -1);
  assert.equal(await client.call('PERSIST', 'short'), 0);
  assert.equal(await client.call('EXPIRE', 'short', 10), 1);
  assert.ok(await client.call('TTL', 'short') > 0);
  assert.equal(await client.call('SET', 'gone', 'value', 'PX', 30), 'OK');
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(await client.call('GET', 'gone'), null);
  assert.equal(await client.call('TTL', 'gone'), -2);
  assert.equal(await client.call('EXPIRE', 'gone', 10), 0);
  assert.equal(await client.call('EXPIRE', 'short', 0), 1);
  assert.equal(await client.call('EXISTS', 'short'), 0);
});

test('hash commands preserve fields and values and remove empty hashes', async (t) => {
  const env = await setup(t);
  const client = await env.client();
  assert.equal(await client.call('HSET', 'hash', 'a', '1', 'b', '2'), 2);
  assert.equal(await client.call('HSET', 'hash', 'a', 'updated'), 0);
  assert.deepEqual(await client.call('HGET', 'hash', 'a'), Buffer.from('updated'));
  assert.deepEqual(await client.call('HMGET', 'hash', 'a', 'missing', 'b'), [
    Buffer.from('updated'), null, Buffer.from('2'),
  ]);
  assert.deepEqual(strings(await client.call('HGETALL', 'hash')), ['a', 'updated', 'b', '2']);
  assert.equal(await client.call('HEXISTS', 'hash', 'a'), 1);
  assert.equal(await client.call('HLEN', 'hash'), 2);
  assert.equal(await client.call('HDEL', 'hash', 'a', 'absent'), 1);
  assert.equal(await client.call('HDEL', 'hash', 'b'), 1);
  assert.equal(await client.call('EXISTS', 'hash'), 0);

  await client.call('HSET', 'hash3', 'field', 'value');
  await client.call('HELLO', 3);
  const map = await client.call('HGETALL', 'hash3');
  assert.ok(map instanceof Map);
  assert.deepEqual(mapValue(map, 'field'), Buffer.from('value'));
});

test('list commands implement push/pop ordering, optional counts, ranges, and empty-key deletion', async (t) => {
  const env = await setup(t);
  const client = await env.client();
  assert.equal(await client.call('RPUSH', 'list', 'b', 'c'), 2);
  assert.equal(await client.call('LPUSH', 'list', 'a', 'zero'), 4);
  assert.deepEqual(strings(await client.call('LRANGE', 'list', 0, -1)), ['zero', 'a', 'b', 'c']);
  assert.deepEqual(strings(await client.call('LRANGE', 'list', 1, 2)), ['a', 'b']);
  assert.equal(await client.call('LLEN', 'list'), 4);
  assert.deepEqual(await client.call('LPOP', 'list'), Buffer.from('zero'));
  assert.deepEqual(await client.call('RPOP', 'list'), Buffer.from('c'));
  assert.deepEqual(strings(await client.call('LPOP', 'list', 2)), ['a', 'b']);
  assert.equal(await client.call('EXISTS', 'list'), 0);
  assert.deepEqual(await client.call('RPOP', 'missing', 2), []);
});

test('sorted sets support scores, rank and reverse ranges, score ranges, limits, and removal', async (t) => {
  const env = await setup(t);
  const client = await env.client();
  assert.equal(await client.call('ZADD', 'zset', 2, 'b', 1, 'a', 3, 'c'), 3);
  assert.equal(await client.call('ZCARD', 'zset'), 3);
  assert.deepEqual(await client.call('ZSCORE', 'zset', 'b'), Buffer.from('2'));
  assert.equal(await client.call('ZSCORE', 'zset', 'missing'), null);
  assert.deepEqual(strings(await client.call('ZRANGE', 'zset', 0, -1)), ['a', 'b', 'c']);
  assert.deepEqual(strings(await client.call('ZREVRANGE', 'zset', 0, 1)), ['c', 'b']);
  assert.deepEqual(strings(await client.call('ZRANGE', 'zset', 0, 0, 'WITHSCORES')), ['a', '1']);
  assert.deepEqual(strings(await client.call('ZRANGEBYSCORE', 'zset', '(1', '+inf')), ['b', 'c']);
  assert.deepEqual(strings(await client.call('ZRANGEBYSCORE', 'zset', '-inf', '+inf', 'LIMIT', 1, 1)), ['b']);
  assert.deepEqual(strings(await client.call('ZRANGEBYSCORE', 'zset', '-inf', '+inf', 'WITHSCORES', 'LIMIT', 0, 2)), [
    'a', '1', 'b', '2',
  ]);
  assert.equal(await client.call('ZADD', 'zset', 'NX', 9, 'a'), 0);
  assert.deepEqual(await client.call('ZSCORE', 'zset', 'a'), Buffer.from('1'));
  assert.equal(await client.call('ZADD', 'zset', 'INCR', 2, 'a'), 3);
  assert.equal(await client.call('ZREM', 'zset', 'a', 'b', 'missing'), 2);
  assert.equal(await client.call('ZREM', 'zset', 'c'), 1);
  assert.equal(await client.call('EXISTS', 'zset'), 0);
});

test('transactions queue commands, execute atomically, return per-command errors, and discard cleanly', async (t) => {
  const env = await setup(t);
  const first = await env.client();
  const second = await env.client();
  await first.call('SET', 'tx', '1');
  assert.equal(await first.call('MULTI'), 'OK');
  assert.equal(await first.call('SET', 'tx', '2'), 'QUEUED');
  assert.equal(await first.call('INCR', 'tx'), 'QUEUED');
  assert.deepEqual(await second.call('GET', 'tx'), Buffer.from('1'));
  const executed = await first.call('EXEC');
  assert.equal(executed[0], 'OK');
  assert.equal(executed[1], 3);
  assert.deepEqual(await second.call('GET', 'tx'), Buffer.from('3'));

  assert.equal(await first.call('MULTI'), 'OK');
  assert.equal(await first.call('SET', 'discarded', 'yes'), 'QUEUED');
  assert.equal(await first.call('DISCARD'), 'OK');
  assert.equal(await first.call('GET', 'discarded'), null);
  assert.equal(await first.call('MULTI'), 'OK');
  assert.equal(await first.call('LPUSH', 'tx', 'bad'), 'QUEUED');
  assert.equal(await first.call('GET', 'tx'), 'QUEUED');
  const withError = await first.call('EXEC');
  assert.ok(withError[0] instanceof RESPError);
  assert.match(withError[0].message, /^WRONGTYPE/);
  assert.deepEqual(withError[1], Buffer.from('3'));
});

test('pub/sub delivers direct and pattern messages across clients and unsubscribes cleanly', async (t) => {
  const env = await setup(t);
  const subscriber = await env.client();
  const publisher = await env.client();
  assert.deepEqual(await subscriber.call('SUBSCRIBE', 'sports'), [
    Buffer.from('subscribe'), Buffer.from('sports'), 1,
  ]);
  assert.deepEqual(await subscriber.call('PSUBSCRIBE', 'news.*'), [
    Buffer.from('psubscribe'), Buffer.from('news.*'), 2,
  ]);
  assert.equal(await publisher.call('PUBLISH', 'sports', 'goal'), 1);
  assert.deepEqual(await subscriber.next(), [Buffer.from('message'), Buffer.from('sports'), Buffer.from('goal')]);
  assert.equal(await publisher.call('PUBLISH', 'news.tech', 'launch'), 1);
  assert.deepEqual(await subscriber.next(), [
    Buffer.from('pmessage'), Buffer.from('news.*'), Buffer.from('news.tech'), Buffer.from('launch'),
  ]);
  assert.deepEqual(await subscriber.call('UNSUBSCRIBE', 'sports'), [
    Buffer.from('unsubscribe'), Buffer.from('sports'), 1,
  ]);
  assert.equal(await publisher.call('PUBLISH', 'sports', 'ignored'), 0);
  assert.deepEqual(await subscriber.call('PUNSUBSCRIBE'), [
    Buffer.from('punsubscribe'), Buffer.from('news.*'), 0,
  ]);
  assert.equal(await publisher.call('PUBLISH', 'news.tech', 'ignored'), 0);
});

test('200 pipelined commands retain order and complete on one real socket', async (t) => {
  const env = await setup(t);
  const client = await env.client();
  const commands = [];
  for (let index = 0; index < 100; index += 1) commands.push(['SET', `pipe:${index}`, `value:${index}`]);
  for (let index = 0; index < 100; index += 1) commands.push(['GET', `pipe:${index}`]);
  const replies = [];
  for (let index = 0; index < commands.length; index += 1) replies.push(client.next());
  client.socket.write(Buffer.concat(commands.map((args) => encodeCommand(args))));
  const values = await Promise.all(replies);
  for (let index = 0; index < 100; index += 1) assert.equal(values[index], 'OK');
  for (let index = 0; index < 100; index += 1) {
    assert.deepEqual(values[100 + index], Buffer.from(`value:${index}`));
  }
});

test('all data structures and absolute expiration survive LSMStore reopen', async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-resp-reopen-'));
  let store = await LSMStore.open(directory, quietOptions);
  let server = new RESPServer(store);
  await server.listen(0, '127.0.0.1');
  let client = await TestClient.connect(server.port);
  t.after(async () => {
    client.close();
    await server.close();
    if (!store.closed) await store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  await client.call('SET', 'persistent:string', 'value');
  await client.call('HSET', 'persistent:hash', 'field', 'hash-value');
  await client.call('RPUSH', 'persistent:list', 'a', 'b');
  await client.call('ZADD', 'persistent:zset', 1.5, 'member');
  await client.call('SET', 'persistent:expired', 'gone', 'PX', 30);
  await new Promise((resolve) => setTimeout(resolve, 60));
  client.close();
  await server.close();
  await store.close();

  store = await LSMStore.open(directory, quietOptions);
  server = new RESPServer(store);
  await server.listen(0, '127.0.0.1');
  client = await TestClient.connect(server.port);
  assert.deepEqual(await client.call('GET', 'persistent:string'), Buffer.from('value'));
  assert.deepEqual(await client.call('HGET', 'persistent:hash', 'field'), Buffer.from('hash-value'));
  assert.deepEqual(strings(await client.call('LRANGE', 'persistent:list', 0, -1)), ['a', 'b']);
  assert.deepEqual(await client.call('ZSCORE', 'persistent:zset', 'member'), Buffer.from('1.5'));
  assert.equal(await client.call('GET', 'persistent:expired'), null);
  await client.call('SET', 'after:reopen', 'works');
  assert.deepEqual(await client.call('GET', 'after:reopen'), Buffer.from('works'));
});
