import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

import { formatCsv, formatTable } from '../src/cli/aegis-cli.mjs';
import { encodeBatchRequest } from '../src/rpc/rpc-server.mjs';
import { deriveKeyScrypt } from '../src/security/envelope-crypto.mjs';
import { hashPassword, RBAC } from '../src/security/rbac.mjs';
import { loadTlsOptions } from '../src/security/tls.mjs';
import { Governance } from '../src/server/governance.mjs';
import { HTTPServer } from '../src/server/http-server.mjs';
import {
  encodeCommand,
  encodeRESP,
  RESPParser,
} from '../src/server/resp-codec.mjs';
import { RESPServer } from '../src/server/resp-server.mjs';

const FAST_SCRYPT = Object.freeze({ N: 512, r: 8, p: 1 });
const TOKEN_SECRET = Buffer.alloc(32, 0x2c);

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

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function assertScryptInputOwnership(t, invoke) {
  const original = crypto.scrypt;
  const entered = deferred();
  const release = deferred();
  let argumentsSeen;
  crypto.scrypt = (secret, salt, keyLength, _options, callback) => {
    argumentsSeen = { secret, salt };
    entered.resolve();
    release.promise.then(() => callback(null, Buffer.alloc(keyLength, 0x5a)));
  };
  syncBuiltinESMExports();
  t.after(() => {
    crypto.scrypt = original;
    syncBuiltinESMExports();
  });

  const secret = Buffer.from('original-password');
  const salt = Buffer.from('original-salt-16');
  const expectedSecret = Buffer.from(secret);
  const expectedSalt = Buffer.from(salt);
  const pending = invoke(secret, salt);
  await entered.promise;
  secret.fill(0x41);
  salt.fill(0x42);
  release.resolve();
  await pending;
  assert.deepEqual(Buffer.from(argumentsSeen.secret), expectedSecret);
  assert.deepEqual(Buffer.from(argumentsSeen.salt), expectedSalt);
}

test('RESP and RPC encoders handle collections above the argument-spread limit', () => {
  const count = 140_000;
  const values = Array.from({ length: count }, (_, index) => `v${index}`);
  const parserOptions = { maxBufferLength: 32 * 1024 * 1024, maxArrayLength: count };

  const arrayResult = new RESPParser(parserOptions).push(encodeRESP(values));
  assert.equal(arrayResult.length, 1);
  assert.equal(arrayResult[0].length, count);
  assert.equal(arrayResult[0][0].toString(), 'v0');
  assert.equal(arrayResult[0].at(-1).toString(), `v${count - 1}`);

  const setResult = new RESPParser(parserOptions).push(encodeRESP(new Set(values), 3));
  assert.equal(setResult[0].size, count);
  assert.ok([...setResult[0]].some((value) => value.toString() === `v${count - 1}`));

  const pairs = values.map((value, index) => [value, index]);
  const mapResult = new RESPParser(parserOptions).push(encodeRESP(new Map(pairs), 3));
  assert.equal(mapResult[0].size, count);
  const lastEntry = [...mapResult[0]].find(([key]) => key.toString() === `v${count - 1}`);
  assert.equal(lastEntry[1], count - 1);

  const commandResult = new RESPParser(parserOptions).push(encodeCommand(values));
  assert.equal(commandResult[0].length, count);
  assert.equal(commandResult[0].at(-1).toString(), `v${count - 1}`);

  const operations = values.map((value) => ({ type: 'put', key: value, value: '' }));
  const batch = encodeBatchRequest(operations);
  assert.equal(batch.readUInt32BE(0), count);
  assert.ok(batch.subarray(-32).includes(Buffer.from(`v${count - 1}`)));
});

test('RESP dotted passwords and session tokens work through AUTH and complete HELLO options', async (t) => {
  const rbac = new RBAC({ scrypt: FAST_SCRYPT, tokenSecret: TOKEN_SECRET });
  await rbac.createUser('writer', 'correct.horse.battery', [], { permissions: ['kv:write'] });
  const server = new RESPServer(memoryStore(), { rbac });
  t.after(() => server.close());
  const client = {
    protocol: 2,
    session: null,
    token: null,
    multi: false,
    channels: new Set(),
    patterns: new Set(),
    queue: [],
  };

  const result = await server._execute(client, [
    Buffer.from('AUTH'), Buffer.from('writer'), Buffer.from('correct.horse.battery'),
  ], false);
  assert.equal(result.value, 'OK');
  assert.equal(client.session.sub, 'writer');
  assert.equal(rbac.verifySession(client.token).sub, 'writer');

  const hello = await server._execute(client, [
    Buffer.from('HELLO'), Buffer.from('3'),
    Buffer.from('SETNAME'), Buffer.from('writer-client'),
    Buffer.from('AUTH'), Buffer.from('writer'), Buffer.from('correct.horse.battery'),
  ], false);
  assert.equal([...hello].find(([key]) => key.toString() === 'proto')[1], 3);
  assert.equal(client.name, 'writer-client');
  assert.equal(client.session.sub, 'writer');

  const token = client.token;
  client.session = null;
  client.token = null;
  const tokenResult = await server._execute(client, [Buffer.from('AUTH'), Buffer.from(token)], false);
  assert.equal(tokenResult.value, 'OK');
  assert.equal(client.token, token);
  assert.equal(client.session.sub, 'writer');
});

test('password hashing snapshots binary passwords and salts before asynchronous scrypt', async (t) => {
  await assertScryptInputOwnership(t, (secret, salt) => hashPassword(secret, {
    ...FAST_SCRYPT,
    salt,
  }));
});

test('envelope scrypt snapshots binary key material and salts before asynchronous work', async (t) => {
  await assertScryptInputOwnership(t, (secret, salt) => deriveKeyScrypt(secret, {
    ...FAST_SCRYPT,
    salt,
  }));
});

test('synchronous governance checks restore QPS reservations on rejection and failure', () => {
  const governance = new Governance({
    quota: { maxQps: 2 },
    rateLimit: {
      maxBuckets: 1,
      tokenBucket: { capacity: 2, refillRatePerSecond: 0 },
    },
    clock: () => 0,
  });
  assert.equal(governance.checkRequest({ tenant: 'a', client: 'one' }).allowed, true);
  assert.equal(governance.checkRequest({ tenant: 'a', client: 'two' }).allowed, false);
  assert.equal(governance.quotas.stats().admitted, 1);
  assert.equal(governance.checkRequest({ tenant: 'a', client: 'one' }).allowed, true);
  assert.equal(governance.quotas.stats().admitted, 2);

  const failure = new Governance({ quota: { maxQps: 1 }, clock: () => 0 });
  failure.rateLimiter.consumeWithDetails = () => { throw new Error('injected rate failure'); };
  assert.throws(() => failure.checkRequest({ tenant: 'a', client: 'one' }), /injected rate failure/);
  assert.equal(failure.quotas.stats().admitted, 0);
});

test('CLI table and CSV output sanitize headings and cells', () => {
  const controlPattern = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
  const table = formatTable(['name\u001b', 'value'], [['safe\u0007', 'line\n\u0085end']]);
  assert.doesNotMatch(table, controlPattern);
  assert.match(table, /name\\x1b/u);
  assert.match(table, /safe\\x07/u);
  assert.match(table, /line\\n\\x85end/u);

  const csv = formatCsv(['name\u001b', 'value'], [['safe\u0007', 'line\n\u0085end'], ['x"y', 'a,b']]);
  assert.doesNotMatch(csv, controlPattern);
  assert.equal(csv.split('\n').length, 3);
  assert.match(csv, /name\\x1b,value/u);
  assert.ok(csv.includes('"x""y","a,b"'));
});

test('HTTP body close rejects pending reads and removes every body listener', async (t) => {
  const server = new HTTPServer(null);
  t.after(() => server.close());
  const request = new EventEmitter();
  request.headers = {};
  request.resumed = 0;
  request.resume = () => { request.resumed += 1; };

  const pending = server._readBody(request);
  request.emit('close');
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'REQUEST_ABORTED');
    assert.match(error.message, /closed before completion/u);
    return true;
  });
  assert.equal(request.resumed, 1);
  for (const event of ['data', 'end', 'aborted', 'error', 'close']) {
    assert.equal(request.listenerCount(event), 0, event);
  }
});

test('HTTP close drains accepted storage work before returning', async (t) => {
  const store = memoryStore();
  const entered = deferred();
  const release = deferred();
  const originalPut = store.put;
  store.put = async (...args) => {
    entered.resolve();
    await release.promise;
    return originalPut(...args);
  };
  const server = new HTTPServer(store);
  await server.listen(0);
  t.after(async () => {
    release.resolve();
    await server.close();
  });

  const request = fetch(`http://127.0.0.1:${server.port}/api/v1/kv/key`, {
    method: 'PUT',
    headers: { 'content-type': 'text/plain' },
    body: 'value',
  }).catch((error) => error);
  await entered.promise;
  let closed = false;
  const closing = server.close().then(() => { closed = true; });
  await delay(30);
  assert.equal(closed, false);
  assert.equal(server._requests.size, 1);

  release.resolve();
  await closing;
  assert.equal(closed, true);
  assert.equal(server._requests.size, 0);
  await request;
  assert.equal((await store.get('key')).toString(), 'value');
});

test('TLS booleans and HTTP CORS values fail at configuration time', () => {
  for (const name of ['requestCert', 'rejectUnauthorized']) {
    assert.throws(() => loadTlsOptions({ key: 'key', cert: 'cert', [name]: 'false' }), {
      name: 'TypeError',
      message: `tls.${name} must be a boolean`,
    });
  }
  const options = loadTlsOptions({
    key: 'key', cert: 'cert', requestCert: false, rejectUnauthorized: false,
  });
  assert.equal(options.requestCert, false);
  assert.equal(options.rejectUnauthorized, false);
  assert.throws(() => new HTTPServer(null, { corsOrigin: 'bad\r\nX-Injected: yes' }), TypeError);
});
