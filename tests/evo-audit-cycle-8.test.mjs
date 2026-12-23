import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { formatTable } from '../src/cli/aegis-cli.mjs';
import {
  FrameDecoder,
  MIN_FRAME_SIZE,
  OP_PING,
  encodeFrame,
} from '../src/rpc/protocol.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { RPCServer } from '../src/rpc/rpc-server.mjs';
import {
  RESPError,
  RESPParser,
  encodeCommand,
} from '../src/server/resp-codec.mjs';
import { RESPServer } from '../src/server/resp-server.mjs';
import { HTTPServer } from '../src/server/http-server.mjs';
import { SlowQueryLog } from '../src/server/governance.mjs';
import {
  AuditLog,
  RBAC,
  SessionTokenManager,
  canonicalJSON,
  matchesKeyPattern,
} from '../src/security/rbac.mjs';

const FAST_SCRYPT = Object.freeze({ N: 512, r: 8, p: 1 });
const TOKEN_SECRET = Buffer.alloc(32, 0x38);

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
    async *scan(startKey, endKey, options = {}) {
      const prefix = options.prefix === undefined ? null : Buffer.from(options.prefix);
      const entries = [...values].map(([key, value]) => [Buffer.from(key, 'base64'), value]);
      entries.sort(([left], [right]) => Buffer.compare(left, right));
      if (options.reverse) entries.reverse();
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

async function accessWithWriter() {
  const rbac = new RBAC({ scrypt: FAST_SCRYPT, tokenSecret: TOKEN_SECRET });
  await rbac.createUser('writer', 'correct-password', [], {
    permissions: ['kv:read', 'kv:write'],
  });
  const token = await rbac.authenticate('writer', 'correct-password');
  return { rbac, token };
}

class RESPTestClient {
  constructor(socket) {
    this.socket = socket;
    this.parser = new RESPParser();
    this.values = [];
    this.waiters = [];
    socket.on('data', (chunk) => {
      for (const value of this.parser.push(chunk)) {
        const waiter = this.waiters.shift();
        if (waiter === undefined) this.values.push(value);
        else waiter(value);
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
    return new RESPTestClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for RESP response'));
      }, 1500);
      const waiter = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      this.waiters.push(waiter);
    });
  }

  call(...args) {
    const response = this.next();
    this.socket.write(encodeCommand(args));
    return response;
  }

  close() {
    this.socket.destroy();
  }
}

async function connectRaw(port) {
  const socket = net.createConnection({ port, host: '127.0.0.1' });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  return socket;
}

function waitForSocketClose(socket, timeoutMs = 1500) {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new Error('Socket did not close before the test deadline'));
    }, timeoutMs);
    const onClose = () => {
      cleanup();
      resolve();
    };
    const onError = () => undefined;
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('close', onClose);
      socket.off('error', onError);
    };
    socket.once('close', onClose);
    socket.on('error', onError);
  });
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(5);
  }
}

test('RBAC wildcard matching is linear-time and preserves escapes and UTF-16 semantics', () => {
  const hostilePattern = `${'*a'.repeat(24)}b`;
  assert.equal(matchesKeyPattern(hostilePattern, `${'a'.repeat(40)}c`), false);
  assert.equal(matchesKeyPattern(hostilePattern, `${'a'.repeat(40)}b`), true);
  assert.equal(matchesKeyPattern('a\\*b', 'a*b'), true);
  assert.equal(matchesKeyPattern('a\\?b', 'a?b'), true);
  assert.equal(matchesKeyPattern('abc\\', 'abc\\'), true);
  assert.equal(matchesKeyPattern('?', '😀'), false);
  assert.equal(matchesKeyPattern('??', '😀'), true);
  assert.equal(matchesKeyPattern('line*', 'line\nbreak'), true);
  assert.equal(matchesKeyPattern('literal/[x]', 'literal/[x]'), true);
});

test('concurrent user creation cannot overwrite an existing identity or retain a deleted role', async () => {
  const rbac = new RBAC({ scrypt: FAST_SCRYPT, tokenSecret: TOKEN_SECRET });
  rbac.createRole('reader', ['kv:read']);
  const results = await Promise.allSettled([
    rbac.createUser('alice', 'same-password', ['reader']),
    rbac.createUser('alice', 'same-password', ['reader']),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.equal(rejected.reason.code, 'DUPLICATE_USER');
  assert.equal(rbac.users.length, 1);
  assert.equal(await rbac.verifyPassword('alice', 'same-password'), true);

  rbac.createRole('temporary', ['kv:read']);
  const pending = rbac.createUser('bob', 'password', ['temporary']);
  assert.equal(rbac.deleteRole('temporary'), true);
  await assert.rejects(pending, /Unknown role: temporary/);
  assert.equal(rbac.getUser('bob'), undefined);
});

test('audit JSON rejects sparse and over-deep input without corrupting chain state', () => {
  assert.throws(() => canonicalJSON(new Array(1)), /sparse/);
  assert.throws(() => canonicalJSON({ value: undefined }), /only JSON values/);
  let deep = {};
  for (let index = 0; index < 128; index += 1) deep = { nested: deep };
  assert.throws(() => canonicalJSON(deep), /nesting depth limit/);

  const audit = new AuditLog();
  assert.throws(() => audit.append({ action: 'bad', details: new Array(1) }), /sparse/);
  assert.equal(audit.sequence, 0);
  assert.equal(audit.verify(), true);
  const entry = audit.append({ action: 'good', details: { retained: true } });
  assert.equal(entry.sequence, 1);
  assert.equal(audit.verify(), true);
});

test('session issuance rejects expiration arithmetic outside the safe timestamp range', () => {
  const manager = new SessionTokenManager({ secret: TOKEN_SECRET });
  assert.throws(() => manager.issueToken('alice', {
    now: Number.MAX_SAFE_INTEGER - 1,
    ttlMs: 2,
  }), /safe timestamp range/);
  assert.throws(() => manager.issueToken('alice', { now: 0.5 }), /safe milliseconds/);
  const token = manager.issueToken('alice', {
    now: Number.MAX_SAFE_INTEGER - 1,
    ttlMs: 1,
  });
  assert.equal(manager.verifyToken(token, { now: Number.MAX_SAFE_INTEGER - 1 }).sub, 'alice');
});

test('slow-query tags preserve prototype-named keys as own data properties', () => {
  const log = new SlowQueryLog({ thresholdMs: 0 });
  const entry = log.record({
    query: 'SELECT 1',
    durationMs: 1,
    tags: JSON.parse('{"__proto__":"safe","constructor":"also-safe"}'),
  });
  assert.equal(Object.getPrototypeOf(entry.tags), Object.prototype);
  assert.equal(Object.hasOwn(entry.tags, '__proto__'), true);
  assert.equal(entry.tags.__proto__, 'safe');
  assert.equal(entry.tags.constructor, 'also-safe');
  assert.equal({}.polluted, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(entry.tags)), JSON.parse(
    '{"__proto__":"safe","constructor":"also-safe"}',
  ));
});

test('RESP revalidates persisted sessions after revocation and enforces queue bounds', async (t) => {
  const { rbac, token } = await accessWithWriter();
  const server = new RESPServer(memoryStore(), { rbac, maxQueuedCommands: 2 });
  await server.listen(0);
  const client = await RESPTestClient.connect(server.port);
  t.after(async () => {
    client.close();
    await server.close();
  });

  assert.equal(String(await client.call('AUTH', token)), 'OK');
  assert.equal(String(await client.call('SET', 'key', 'value')), 'OK');
  assert.equal(rbac.revokeToken(token), true);
  const denied = await client.call('GET', 'key');
  assert.ok(denied instanceof RESPError);
  assert.match(denied.message, /^NOAUTH/);
  const staleLogin = await client.call('AUTH', token);
  assert.match(staleLogin.message, /invalid session token/);

  const freshToken = await rbac.authenticate('writer', 'correct-password');
  assert.equal(String(await client.call('AUTH', freshToken)), 'OK');
  assert.equal(String(await client.call('MULTI')), 'OK');
  assert.equal(String(await client.call('PING')), 'QUEUED');
  assert.equal(String(await client.call('PING')), 'QUEUED');
  const overflow = await client.call('PING');
  assert.match(overflow.message, /too many queued commands/);
  assert.equal(String(await client.call('DISCARD')), 'OK');
  const missingArgument = await client.call('GET');
  assert.match(missingArgument.message, /wrong number of arguments/);
});

test('RPC revalidates authenticated connections after token revocation', async (t) => {
  const { rbac, token } = await accessWithWriter();
  const server = new RPCServer(memoryStore(), { rbac });
  await server.listen(0);
  const client = new RPCClient({
    port: server.port,
    authToken: token,
    poolSize: 1,
    retries: 0,
    requestTimeout: 1000,
  });
  t.after(async () => {
    await client.close();
    await server.close();
  });

  await client.put('key', 'value');
  assert.equal(rbac.revokeToken(token), true);
  await assert.rejects(client.get('key'), (error) => {
    assert.equal(error.remoteCode, 'AUTHENTICATION_FAILED');
    return true;
  });
  const freshToken = await rbac.authenticate('writer', 'correct-password');
  const healthy = new RPCClient({
    port: server.port,
    authToken: freshToken,
    poolSize: 1,
    retries: 0,
  });
  t.after(() => healthy.close());
  assert.equal((await healthy.get('key')).toString(), 'value');
});

test('RESP idle and partial-command deadlines close sockets and release client timers', async (t) => {
  const server = new RESPServer(memoryStore(), { idleTimeout: 100, frameTimeout: 60 });
  await server.listen(0);
  t.after(() => server.close());

  const idle = await connectRaw(server.port);
  const idleClient = [...server.clients][0];
  await waitForSocketClose(idle);
  await waitFor(() => server.clients.size === 0, 'RPC/RESP idle client was not removed');
  assert.equal(idleClient.frameTimer, null);
  assert.equal(server.clients.size, 0);

  const slow = await connectRaw(server.port);
  const received = [];
  slow.on('data', (chunk) => received.push(chunk));
  const slowClient = [...server.clients][0];
  slow.write('$5\r\nab');
  await delay(20);
  slow.write('c');
  assert.ok(slowClient.frameTimer !== null);
  await waitForSocketClose(slow);
  await waitFor(() => server.clients.size === 0, 'RESP slow client was not removed');
  assert.match(Buffer.concat(received).toString(), /Command assembly timed out/);
  assert.equal(slowClient.frameTimer, null);
  assert.equal(server.clients.size, 0);
  await server.close();
});

test('RPC idle and partial-frame deadlines emit one protocol error and clean up', async (t) => {
  const server = new RPCServer(memoryStore(), { idleTimeout: 100, frameTimeout: 60 });
  await server.listen(0);
  t.after(() => server.close());

  const idle = await connectRaw(server.port);
  await waitForSocketClose(idle);
  await waitFor(() => server.clients.size === 0, 'RPC/RESP idle client was not removed');
  assert.equal(server.clients.size, 0);

  const slow = await connectRaw(server.port);
  const decoder = new FrameDecoder();
  const frames = [];
  slow.on('data', (chunk) => frames.push(...decoder.push(chunk)));
  const slowClient = [...server.clients][0];
  const frame = encodeFrame(91, OP_PING, 'fragmented');
  slow.write(frame.subarray(0, 8));
  await delay(20);
  slow.write(frame.subarray(8, 10));
  assert.ok(slowClient.frameTimer !== null);
  await waitForSocketClose(slow);
  await waitFor(() => server.clients.size === 0, 'RPC slow client was not removed');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].error, true);
  assert.match(frames[0].payload.toString(), /frame assembly timed out/);
  assert.equal(slowClient.frameTimer, null);
  assert.equal(server.clients.size, 0);
  await server.close();
});

test('RPC server rejects oversized frames without corrupting later connections', async (t) => {
  const store = memoryStore();
  const server = new RPCServer(store, { maxFrameSize: MIN_FRAME_SIZE + 8 });
  await server.listen(0);
  t.after(() => server.close());

  const socket = await connectRaw(server.port);
  const decoder = new FrameDecoder();
  const frames = [];
  socket.on('data', (chunk) => frames.push(...decoder.push(chunk)));
  socket.write(encodeFrame(7, OP_PING, Buffer.alloc(32)));
  await waitForSocketClose(socket);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].error, true);
  assert.match(frames[0].payload.toString(), /frame limit/);

  const client = new RPCClient({
    port: server.port,
    maxFrameSize: MIN_FRAME_SIZE + 8,
    retries: 0,
  });
  t.after(() => client.close());
  assert.equal((await client.ping('ok')).toString(), 'ok');
});

test('HTTP bearer checks handle all token lengths and slow headers hit their deadline', async (t) => {
  const server = new HTTPServer(memoryStore(), {
    authToken: 'expected-secret',
    headersTimeout: 60,
    connectionsCheckingInterval: 10,
    requestTimeout: 1000,
  });
  await server.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;

  const valid = await fetch(`${base}/api/v1/stats`, {
    headers: { authorization: 'Bearer expected-secret' },
  });
  assert.equal(valid.status, 200);
  await valid.arrayBuffer();
  for (const credential of ['short', 'x'.repeat(128)]) {
    const response = await fetch(`${base}/api/v1/stats`, {
      headers: { authorization: `Bearer ${credential}` },
    });
    assert.equal(response.status, 401);
    await response.arrayBuffer();
  }

  const idleSocketCount = server.sockets.size;
  const slow = await connectRaw(server.port);
  const received = [];
  slow.on('data', (chunk) => received.push(chunk));
  slow.write('GET /api/v1/stats HTTP/1.1\r\nHost: localhost\r\n');
  await delay(20);
  slow.write('X-Slow: partial');
  await waitForSocketClose(slow);
  await waitFor(() => server.sockets.size === idleSocketCount, 'HTTP slow client was not removed');
  assert.match(Buffer.concat(received).toString(), /400 Bad Request|408 Request Timeout/);
  await waitFor(() => server.stats().http.inFlight === 0, 'HTTP requests remained in flight');
  await server.close();
});

test('CLI table formatting handles more rows than the argument-spread limit', () => {
  const values = Array.from({ length: 130_000 }, () => ['x']);
  values.push(['last-row']);
  const output = formatTable(['value'], values);
  assert.match(output, /last-row/);
  assert.equal(output.split('\n').length, values.length + 4);
});
