import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  CliError,
  formatCliResult,
  formatTable,
  main,
} from '../src/cli/aegis-cli.mjs';
import {
  FrameDecoder,
  MIN_FRAME_SIZE,
  OP_PING,
  encodeFrame,
} from '../src/rpc/protocol.mjs';
import { RPCClient, RPCRemoteError } from '../src/rpc/rpc-client.mjs';
import { RPCServer } from '../src/rpc/rpc-server.mjs';
import { HTTPServer } from '../src/server/http-server.mjs';
import { encodeCommand, RESPParser } from '../src/server/resp-codec.mjs';
import { RESPServer } from '../src/server/resp-server.mjs';
import { Governance, RateLimiter } from '../src/server/governance.mjs';
import {
  AuditFileWriter,
  AuthenticationError,
  RBAC,
  verifyAuditFile,
} from '../src/security/rbac.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';

const FAST_SCRYPT = Object.freeze({ N: 512, r: 8, p: 1 });
const TOKEN_SECRET = Buffer.alloc(32, 0x12);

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
    return new RESPClient(socket);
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
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('close', onClose);
      socket.off('error', onError);
    };
    const onError = () => undefined;
    socket.once('close', onClose);
    socket.on('error', onError);
  });
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 1500;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(5);
  }
}

async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-cycle-12-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('password changes invalidate an authentication already past password verification', async () => {
  const rbac = new RBAC({ scrypt: FAST_SCRYPT, tokenSecret: TOKEN_SECRET });
  await rbac.createUser('alice', 'old-password', [], { permissions: ['kv:read'] });
  const originalVerify = rbac.verifyPassword;
  const verifying = deferred();
  const release = deferred();
  rbac.verifyPassword = async function gatedVerify(...args) {
    const result = await originalVerify.apply(this, args);
    verifying.resolve();
    await release.promise;
    return result;
  };

  const staleLogin = rbac.authenticate('alice', 'old-password');
  await verifying.promise;
  await rbac.changePassword('alice', 'new-password');
  release.resolve();
  await assert.rejects(staleLogin, AuthenticationError);
  rbac.verifyPassword = originalVerify;
  const fresh = await rbac.authenticate('alice', 'new-password');
  assert.equal(rbac.verifySession(fresh).sub, 'alice');
  await assert.rejects(rbac.authenticate('alice', 'old-password'), AuthenticationError);
});

test('audit append failures roll back partial records and preserve later chain writes', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'audit.ndjson');
  const writer = await AuditFileWriter.open(path, { sync: false });
  t.after(() => writer.close().catch(() => undefined));
  await writer.append({ action: 'first', details: { text: '你好' } });
  const original = await fs.readFile(path, 'utf8');
  const handle = writer._handle;
  const originalWrite = handle.write.bind(handle);
  let injected = false;
  handle.write = async (buffer, offset, length, position) => {
    if (injected) return originalWrite(buffer, offset, length, position);
    injected = true;
    await originalWrite(buffer, offset, Math.min(17, length), position);
    throw new Error('injected partial audit write');
  };

  await assert.rejects(writer.append({ action: 'partial' }), /injected partial audit write/);
  assert.equal(await fs.readFile(path, 'utf8'), original);
  assert.equal(writer.sequence, 1);
  await writer.append({ action: 'after-failure' });
  assert.equal(writer.sequence, 2);
  assert.equal(await writer.verify(), true);
  assert.equal(await verifyAuditFile(path), true);
});

test('an audit rollback failure poisons later appends instead of extending a corrupt chain', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'audit.ndjson');
  const writer = await AuditFileWriter.open(path, { sync: false });
  t.after(() => writer.close().catch(() => undefined));
  await writer.append({ action: 'first' });
  const handle = writer._handle;
  const originalWrite = handle.write.bind(handle);
  handle.write = async (buffer, offset, length, position) => {
    await originalWrite(buffer, offset, Math.min(9, length), position);
    throw new Error('injected write failure');
  };
  handle.truncate = async () => { throw new Error('injected rollback failure'); };

  await assert.rejects(writer.append({ action: 'unrecoverable' }), AggregateError);
  await assert.rejects(writer.append({ action: 'must-not-write' }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /could not be rolled back/);
    return true;
  });
  assert.equal(writer.sequence, 1);
});

test('audit close failures retain a retryable handle', async (t) => {
  const directory = await temporaryDirectory(t);
  const writer = await AuditFileWriter.open(join(directory, 'audit.ndjson'), { sync: false });
  await writer.append({ action: 'durable' });
  const handle = writer._handle;
  const originalClose = handle.close.bind(handle);
  let attempts = 0;
  handle.close = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('injected audit close failure');
    return originalClose();
  };

  await assert.rejects(writer.close(), /injected audit close failure/);
  assert.equal(writer.closed, false);
  await writer.close();
  assert.equal(writer.closed, true);
  assert.equal(attempts, 2);
  await writer.close();
  assert.equal(attempts, 2);
});

test('tenant token and sliding-window budgets roll back after downstream client rejection', () => {
  for (const kind of ['tokenBucket', 'slidingWindow']) {
    const limiter = new RateLimiter({
      [kind]: kind === 'tokenBucket'
        ? { capacity: 2, refillRatePerSecond: 0 }
        : { limit: 2, windowMs: 1000 },
      maxBuckets: 1,
      clock: () => 0,
    });
    assert.equal(limiter.allow({ tenant: 'a', client: 'one' }), true, kind);
    const denied = limiter.check({ tenant: 'a', client: 'two' });
    assert.equal(denied.allowed, false, kind);
    assert.equal(denied.scope, kind === 'tokenBucket' ? 'client:token' : 'client:window', kind);
    assert.equal(denied.reason, 'rate_limit_tracking_capacity', kind);
    assert.equal(limiter.allow({ tenant: 'a', client: 'one' }), true, kind);
  }
});

test('governance restores QPS quota when combined rate admission fails', async () => {
  const governance = new Governance({
    quota: { maxQps: 2 },
    rateLimit: {
      maxBuckets: 1,
      tokenBucket: { capacity: 2, refillRatePerSecond: 0 },
    },
    clock: () => 0,
  });
  const admitted = await governance.admit({ tenant: 'a', client: 'one' });
  assert.equal(admitted.allowed, true);
  admitted.finish({ neutral: true });
  const denied = await governance.admit({ tenant: 'a', client: 'two' });
  assert.equal(denied.allowed, false);
  assert.equal(denied.code, 'RATE_LIMITED');
  const recovered = await governance.admit({ tenant: 'a', client: 'one' });
  assert.equal(recovered.allowed, true);
  recovered.finish({ neutral: true });
});

test('RESP pauses inbound chunks while serialized command work is pending', async (t) => {
  const store = memoryStore();
  const entered = deferred();
  const release = deferred();
  const originalPut = store.put;
  store.put = async (...args) => {
    entered.resolve();
    await release.promise;
    return originalPut(...args);
  };
  const server = new RESPServer(store);
  await server.listen(0);
  const client = await RESPClient.connect(server.port);
  t.after(async () => {
    client.close();
    await server.close();
  });

  const response = client.call('SET', 'key', 'value');
  await entered.promise;
  const internal = [...server.clients][0];
  assert.equal(internal.socket.isPaused(), true);
  release.resolve();
  assert.equal(String(await response), 'OK');
  await waitFor(() => !internal.socket.isPaused(), 'RESP socket did not resume');
  assert.equal((await client.call('GET', 'key')).toString(), 'value');
});

test('RESP large list pushes avoid argument-spread overflow and preserve ordering', async (t) => {
  const store = memoryStore();
  const server = new RESPServer(store);
  t.after(() => server.close());
  const client = { multi: false, channels: new Set(), patterns: new Set(), rbac: null };
  const count = 140_000;
  const args = [Buffer.from('LPUSH'), Buffer.from('large')];
  for (let index = 0; index < count; index += 1) args.push(Buffer.from(`v${index}`));

  assert.equal(await server._execute(client, args, false), count);
  const first = await server._execute(client, [Buffer.from('LRANGE'), Buffer.from('large'), Buffer.from('0'), Buffer.from('0')], false);
  const last = await server._execute(client, [Buffer.from('LRANGE'), Buffer.from('large'), Buffer.from('-1'), Buffer.from('-1')], false);
  assert.equal(first[0].toString(), `v${count - 1}`);
  assert.equal(last[0].toString(), 'v0');
});

test('RESP disconnects clients whose encoded output exceeds the write-buffer ceiling', async (t) => {
  const server = new RESPServer(memoryStore(), { maxWriteBufferBytes: 64 });
  await server.listen(0);
  t.after(() => server.close());
  const slow = await connectRaw(server.port);
  slow.on('error', () => undefined);
  slow.write(encodeCommand(['ECHO', 'x'.repeat(128)]));
  await waitForSocketClose(slow);
  await waitFor(() => server.clients.size === 0, 'RESP output-limited client was not removed');

  const healthy = await RESPClient.connect(server.port);
  t.after(() => healthy.close());
  assert.equal(await healthy.call('PING'), 'PONG');
});

test('RPC scan accumulation stops at the configured frame payload limit', async (t) => {
  const store = memoryStore();
  for (let index = 0; index < 3; index += 1) await store.put(`k${index}`, Buffer.alloc(100, index + 1));
  const maxFrameSize = MIN_FRAME_SIZE + 256;
  const server = new RPCServer(store, { maxFrameSize });
  await server.listen(0);
  const client = new RPCClient({ port: server.port, maxFrameSize, retries: 0 });
  t.after(async () => {
    await client.close();
    await server.close();
  });

  await assert.rejects(client.scan(), (error) => {
    assert.ok(error instanceof RPCRemoteError);
    assert.equal(error.remoteCode, 'RESPONSE_TOO_LARGE');
    return true;
  });
  assert.equal((await client.ping('healthy')).toString(), 'healthy');
});

test('RPC disconnects slow clients at the write-buffer ceiling and aborts in-flight work', async (t) => {
  const server = new RPCServer(memoryStore(), { maxWriteBufferBytes: 64 });
  await server.listen(0);
  t.after(() => server.close());
  const socket = await connectRaw(server.port);
  socket.on('error', () => undefined);
  socket.write(encodeFrame(1, OP_PING, Buffer.alloc(128)));
  await waitForSocketClose(socket);
  await waitFor(() => server.clients.size === 0, 'RPC output-limited client was not removed');

  const client = new RPCClient({ port: server.port, retries: 0 });
  t.after(() => client.close());
  assert.equal((await client.ping('ok')).toString(), 'ok');
});

test('SSE slow-client cleanup destroys backlogged responses without creating a timer', async () => {
  const server = new HTTPServer(null, { sseMaxBufferBytes: 16 });
  const request = new EventEmitter();
  request.socket = new EventEmitter();
  const response = new EventEmitter();
  response.destroyed = false;
  response.writable = true;
  response.writableEnded = false;
  response.writableLength = 0;
  response.writeHead = () => response;
  response.write = (text) => {
    if (!text.startsWith('event: metrics')) return true;
    response.writableLength = 128;
    return false;
  };
  response.end = () => { response.writableEnded = true; };
  response.destroy = () => {
    response.destroyed = true;
    response.emit('close');
  };

  server._serveEvents(request, response);
  assert.equal(response.destroyed, true);
  assert.equal(server.sseClients.size, 0);
  assert.equal(request.listenerCount('aborted'), 0);
  assert.equal(request.socket.listenerCount('close'), 0);
  assert.equal(response.listenerCount('close'), 0);
  await server.close();
});

test('CLI table output escapes terminal controls and deeply nested results fail cleanly', () => {
  const output = formatTable(['value'], [[`safe\u001b]2;title\u0007\n\tend`]]);
  assert.doesNotMatch(output, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u);
  assert.match(output, /\\x1b/);
  assert.match(output, /\\x07/);
  assert.match(output, /\\n\\tend/);

  let deep = 'leaf';
  for (let index = 0; index < 130; index += 1) deep = { nested: deep };
  assert.throws(() => formatCliResult({ data: deep }, 'json'), (error) => (
    error instanceof CliError && /128 levels/.test(error.message)
  ));
  const shared = { value: 1 };
  assert.deepEqual(JSON.parse(formatCliResult({ data: { left: shared, right: shared } }, 'json')), {
    left: { value: 1 }, right: { value: 1 },
  });
});

test('CLI one-shot commands return failure when database close fails', async (t) => {
  const directory = await temporaryDirectory(t);
  const stdout = { write() {} };
  let stderr = '';
  const originalClose = TSDB.prototype.close;
  t.mock.method(TSDB.prototype, 'close', async function closeWithFailure() {
    await originalClose.call(this);
    throw new Error('injected CLI close failure');
  });

  const code = await main(['--data', directory, '--exec', '.stats'], {
    stdout,
    stderr: { write(text) { stderr += text; } },
  });
  assert.equal(code, 1);
  assert.match(stderr, /injected CLI close failure/);
});

test('audit open and verification stream multi-byte records across read chunks', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'audit.ndjson');
  const writer = await AuditFileWriter.open(path, { sync: false });
  const multibyte = `${'测'.repeat(70_000)}🙂é`;
  await writer.append({ action: 'wide', details: { note: multibyte } });
  for (let index = 0; index < 300; index += 1) {
    await writer.append({ action: 'entry', details: { index, text: `记录-${index}` } });
  }
  await writer.append({ action: 'wide-again', details: { note: multibyte } });
  await writer.close();
  const fileSize = (await fs.stat(path)).size;

  assert.equal(await verifyAuditFile(path), true);
  assert.equal(await verifyAuditFile(join(directory, 'missing.ndjson')), false);

  const reopened = await AuditFileWriter.open(path, { sync: false });
  t.after(() => reopened.close().catch(() => undefined));
  assert.equal(reopened.sequence, 302);
  assert.equal(reopened.size, 302);
  assert.equal(reopened.entries.at(-1).details.note, multibyte);
  assert.equal(reopened.entries[0].details.note, multibyte);

  const before = reopened.latestHash;
  await reopened.append({ action: 'after-reopen' });
  assert.equal(reopened.latestHash !== before, true);
  assert.equal(reopened.entries.at(-1).previousHash, before);
  assert.ok((await fs.stat(path)).size > fileSize);
  assert.equal(await reopened.verify(), true);
  assert.equal(await verifyAuditFile(path), true);
});

test('audit streaming verification rejects deep-file truncation without full reads', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'audit.ndjson');
  const writer = await AuditFileWriter.open(path, { sync: false });
  for (let index = 0; index < 400; index += 1) {
    await writer.append({ action: 'entry', details: { index, filler: 'x'.repeat(256) } });
  }
  await writer.close();
  const bytes = await fs.readFile(path);
  const truncated = bytes.subarray(0, bytes.length - 40);
  await fs.writeFile(path, truncated);

  assert.equal(await verifyAuditFile(path), false);
  await assert.rejects(AuditFileWriter.open(path), /partial record/);
});
