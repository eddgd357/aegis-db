import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { QueryExecutor } from '../src/query/executor.mjs';
import { GAME_PERMISSIONS, PERMISSIONS, RBAC } from '../src/security/rbac.mjs';
import { HTTPServer } from '../src/server/http-server.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';

const FAST_SCRYPT = Object.freeze({ N: 512, r: 8, p: 1 });
const TOKEN_SECRET = Buffer.alloc(32, 0x5a);

async function setup(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-rbac-isolation-'));
  const store = await LSMStore.open(join(directory, 'lsm'), {
    backgroundFlush: false,
    backgroundCompaction: false,
  });
  const tsdb = await TSDB.open(join(directory, 'tsdb'), { syncOnWrite: false });
  const executor = new QueryExecutor(store);
  await executor.execute('CREATE TABLE tenantA_users (id INT PRIMARY KEY, name TEXT NOT NULL)');
  await executor.execute('CREATE TABLE secret_users (id INT PRIMARY KEY, name TEXT NOT NULL)');
  await executor.execute("INSERT INTO tenantA_users (id, name) VALUES (1, 'Alice')");
  await executor.execute("INSERT INTO secret_users (id, name) VALUES (1, 'Hidden')");
  await tsdb.ingest('temperature', { room: 'lab' }, 1000, 20.5);
  await tsdb.ingest('temperature', { room: 'lab' }, 2000, 21.5);
  await tsdb.ingest('temperature', { room: 'lab' }, 3000, 22.5);

  const rbac = new RBAC({ scrypt: FAST_SCRYPT, tokenSecret: TOKEN_SECRET });
  rbac.createRole('tenant-reader', [{ permission: 'sql:query', keyPrefix: 'sql:table:tenantA_' }]);
  rbac.createRole('tenant-writer', [
    { permission: 'sql:query', keyPrefix: 'sql:table:tenantA_' },
    { permission: 'sql:write', keyPrefix: 'sql:table:tenantA_' },
  ]);
  rbac.createRole('prom-reader', ['tsdb:query']);
  rbac.createRole('ingest-only', ['tsdb:ingest']);
  rbac.createRole('observer', ['stats:read']);
  rbac.createRole('administrator', ['*']);
  const users = {
    sql: ['sql-user', ['tenant-reader']],
    writer: ['writer-user', ['tenant-writer']],
    prom: ['prom-user', ['prom-reader']],
    ingest: ['ingest-user', ['ingest-only']],
    stats: ['stats-user', ['observer']],
    zero: ['zero-user', []],
    admin: ['admin-user', ['administrator']],
  };
  const tokens = {};
  for (const [name, [username, roles]] of Object.entries(users)) {
    await rbac.createUser(username, `${username}-password`, roles);
    tokens[name] = await rbac.authenticate(username, `${username}-password`);
  }

  const server = new HTTPServer(store, { tsdb, rbac, sseIntervalMs: 20 });
  await server.listen(0, '127.0.0.1');
  t.after(async () => {
    await server.close();
    if (!store.closed) await store.close();
    await tsdb.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    store,
    tsdb,
    rbac,
    server,
    tokens,
    base: `http://127.0.0.1:${server.port}`,
  };
}

async function request(env, token, method, path, body) {
  const headers = {};
  if (token !== null) headers.authorization = `Bearer ${env.tokens[token] ?? token}`;
  const init = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${env.base}${path}`, init);
  const text = await response.text();
  return { response, data: text.length === 0 ? null : JSON.parse(text), text };
}

function assertDenied(result, permission, key) {
  assert.equal(result.response.status, 403);
  assert.equal(result.data.code, 'PERMISSION_DENIED');
  assert.equal(result.data.permission, permission);
  if (key !== undefined) assert.equal(result.data.key, key);
}

function assertNoAbsolutePaths(value, sensitivePaths = []) {
  if (typeof value === 'string') {
    assert.equal(isAbsolute(value), false, `absolute path leaked: ${value}`);
    assert.doesNotMatch(value, /[A-Za-z]:[\\/]/u);
    assert.doesNotMatch(value, /\\\\/u);
    for (const path of sensitivePaths) assert.equal(value.includes(path), false);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const child of Object.values(value)) assertNoAbsolutePaths(child, sensitivePaths);
}

async function readFirstEvent(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (!text.includes('\n\n')) {
      const next = await reader.read();
      if (next.done) break;
      text += decoder.decode(next.value, { stream: true });
    }
    return text;
  } finally {
    await reader.cancel();
  }
}

test('permission catalog preserves wildcard admin and game permissions while scopes require resources', async () => {
  assert.deepEqual(PERMISSIONS, [
    'kv:read', 'kv:write', 'sql:query', 'sql:write',
    'tsdb:query', 'tsdb:ingest', 'stats:read', 'admin:compact',
  ]);
  assert.deepEqual(GAME_PERMISSIONS, ['game:read', 'game:write', 'game:trade']);
  const access = new RBAC({ scrypt: FAST_SCRYPT, tokenSecret: TOKEN_SECRET });
  access.createRole('game-user', GAME_PERMISSIONS);
  access.createRole('tenant-user', [{ permission: 'sql:query', keyPrefix: 'sql:table:tenantA_' }]);
  access.createRole('administrator', '*');
  await access.createUser('game', 'password', ['game-user']);
  await access.createUser('tenant', 'password', ['tenant-user']);
  await access.createUser('root', 'password', ['administrator']);
  for (const permission of GAME_PERMISSIONS) assert.equal(access.authorize('game', permission), true);
  assert.equal(access.authorize('tenant', 'sql:query'), false);
  assert.equal(access.authorize('tenant', 'sql:query', 'sql:table:tenantA_users'), true);
  assert.equal(access.authorize('tenant', 'sql:query', 'sql:table:tenantA_orders'), true);
  assert.equal(access.authorize('tenant', 'sql:query', 'sql:table:secret_users'), false);
  assert.equal(access.authorize('tenant', 'sql:query', 'sql:table:other_tenantA_users'), false);
  for (const permission of ['sql:write', 'tsdb:query', 'stats:read']) {
    assert.equal(access.authorize('root', permission), true);
    assert.equal(access.authorize('root', permission, 'any:resource'), true);
  }
});

test('PromQL instant and range queries require tsdb:query rather than SQL or ingest grants', async (t) => {
  const env = await setup(t);
  const requests = [
    ['/api/v1/promql/query', { query: 'temperature', time: 3000 }, 'vector'],
    ['/api/v1/promql/query_range', {
      query: 'temperature', start: 1000, end: 3000, step: '1s',
    }, 'matrix'],
  ];
  for (const [path, body, resultType] of requests) {
    assertDenied(await request(env, 'sql', 'POST', path, body), 'tsdb:query');
    assertDenied(await request(env, 'ingest', 'POST', path, body), 'tsdb:query');
    const allowed = await request(env, 'prom', 'POST', path, body);
    assert.equal(allowed.response.status, 200);
    assert.equal(allowed.data.status, 'success');
    assert.equal(allowed.data.data.resultType, resultType);
  }
});

test('scoped SQL reads cover allowed tables and reject other tables in joins, CTEs, and subqueries', async (t) => {
  const env = await setup(t);
  const allowed = await request(env, 'sql', 'POST', '/api/v1/sql', {
    query: 'SELECT id, name FROM tenantA_users',
  });
  assert.equal(allowed.response.status, 200);
  assert.deepEqual(allowed.data.rows, [{ id: 1, name: 'Alice' }]);

  const cte = await request(env, 'sql', 'POST', '/api/v1/sql', {
    query: 'WITH visible AS (SELECT id FROM tenantA_users) SELECT id FROM visible',
  });
  assert.equal(cte.response.status, 200);
  assert.deepEqual(cte.data.rows, [{ id: 1 }]);

  for (const query of [
    'SELECT * FROM secret_users',
    'SELECT * FROM tenantA_users JOIN secret_users ON tenantA_users.id = secret_users.id',
    'SELECT (SELECT name FROM secret_users) FROM tenantA_users',
    'WITH hidden AS (SELECT id FROM secret_users) SELECT * FROM hidden',
    'SELECT * FROM tenantA_users WHERE id IN (SELECT id FROM secret_users)',
  ]) {
    assertDenied(await request(env, 'sql', 'POST', '/api/v1/sql', { query }), 'sql:query', 'sql:table:secret_users');
  }
  assertDenied(await request(env, 'sql', 'POST', '/api/v1/sql', { query: 'SELECT 1' }), 'sql:query');
});

test('SQL table resource encoding prevents delimiter collisions and preserves intuitive prefixes', async (t) => {
  const env = await setup(t);
  const executor = new QueryExecutor(env.store);
  await executor.execute('CREATE TABLE foo_bar (id INT PRIMARY KEY, secret TEXT NOT NULL)');
  await executor.execute('CREATE TABLE "foo.bar" (id INT PRIMARY KEY, secret TEXT NOT NULL)');
  await executor.execute('CREATE TABLE orders_2026 (id INT PRIMARY KEY, total INT NOT NULL)');
  await executor.execute("INSERT INTO foo_bar (id, secret) VALUES (1, 'underscore-only')");
  await executor.execute("INSERT INTO \"foo.bar\" (id, secret) VALUES (1, 'dot-only')");
  await executor.execute('INSERT INTO orders_2026 (id, total) VALUES (1, 99)');

  env.rbac.createRole('exact-foo-bar', [{ permission: 'sql:query', keyPattern: 'sql:table:foo_bar' }]);
  env.rbac.createRole('orders-prefix', [{ permission: 'sql:query', keyPrefix: 'sql:table:orders_' }]);
  await env.rbac.createUser('foo-user', 'foo-password', ['exact-foo-bar']);
  await env.rbac.createUser('orders-user', 'orders-password', ['orders-prefix']);
  const fooToken = await env.rbac.authenticate('foo-user', 'foo-password');
  const ordersToken = await env.rbac.authenticate('orders-user', 'orders-password');

  const okFoo = await request(env, fooToken, 'POST', '/api/v1/sql', { query: 'SELECT secret FROM foo_bar' });
  assert.equal(okFoo.response.status, 200);
  assert.deepEqual(okFoo.data.rows, [{ secret: 'underscore-only' }]);
  assertDenied(
    await request(env, fooToken, 'POST', '/api/v1/sql', { query: 'SELECT secret FROM "foo.bar"' }),
    'sql:query',
    'sql:table:foo.bar',
  );

  const okOrders = await request(env, ordersToken, 'POST', '/api/v1/sql', { query: 'SELECT total FROM orders_2026' });
  assert.equal(okOrders.response.status, 200);
  assert.deepEqual(okOrders.data.rows, [{ total: 99 }]);
});

test('DDL and DML require scoped sql:write and cannot smuggle additional statements', async (t) => {
  const env = await setup(t);
  assertDenied(await request(env, 'sql', 'POST', '/api/v1/sql', {
    query: "INSERT INTO tenantA_users (id, name) VALUES (2, 'Bob')",
  }), 'sql:write', 'sql:table:tenantA_users');
  assertDenied(await request(env, 'writer', 'POST', '/api/v1/sql', {
    query: 'DROP TABLE secret_users',
  }), 'sql:write', 'sql:table:secret_users');
  assertDenied(await request(env, 'writer', 'POST', '/api/v1/sql', {
    query: "INSERT INTO secret_users (id, name) VALUES (2, 'Exposed')",
  }), 'sql:write', 'sql:table:secret_users');

  for (const query of [
    "INSERT INTO tenantA_users (id, name) VALUES (2, 'Bob')",
    "UPDATE tenantA_users SET name = 'Robert' WHERE id = 2",
    'DELETE FROM tenantA_users WHERE id = 2',
    'CREATE TABLE tenantA_temporary (id INT PRIMARY KEY)',
    'DROP TABLE tenantA_temporary',
  ]) {
    const result = await request(env, 'writer', 'POST', '/api/v1/sql', { query });
    assert.equal(result.response.status, 200, `${query}: ${result.text}`);
  }

  for (const path of ['/api/v1/sql', '/api/v1/admin/explain']) {
    const smuggled = await request(env, 'writer', 'POST', path, {
      query: 'SELECT * FROM tenantA_users; DROP TABLE secret_users',
    });
    assert.equal(smuggled.response.status, 400);
    assert.equal(smuggled.data.code, 'SQL_SYNTAX_ERROR');
    const malformed = await request(env, 'writer', 'POST', path, { query: 'SELEC nope' });
    assert.equal(malformed.response.status, 400);
    assert.equal(malformed.data.code, 'SQL_SYNTAX_ERROR');
  }
  const secret = await new QueryExecutor(env.store).execute('SELECT * FROM secret_users');
  assert.deepEqual(secret.rows, [{ id: 1, name: 'Hidden' }]);
});

test('admin explain uses the underlying statement permission and table scope', async (t) => {
  const env = await setup(t);
  const explained = await request(env, 'sql', 'POST', '/api/v1/admin/explain', {
    query: 'SELECT name FROM tenantA_users WHERE id = 1',
  });
  assert.equal(explained.response.status, 200);
  assert.equal(explained.data.command, 'EXPLAIN');
  assertDenied(await request(env, 'sql', 'POST', '/api/v1/admin/explain', {
    query: 'SELECT * FROM secret_users',
  }), 'sql:query', 'sql:table:secret_users');
  assertDenied(await request(env, 'sql', 'POST', '/api/v1/admin/explain', {
    query: 'DROP TABLE tenantA_users',
  }), 'sql:write', 'sql:table:tenantA_users');
  assertDenied(await request(env, 'writer', 'POST', '/api/v1/admin/explain', {
    query: 'EXPLAIN DROP TABLE secret_users',
  }), 'sql:write', 'sql:table:secret_users');
  const writeExplained = await request(env, 'writer', 'POST', '/api/v1/admin/explain', {
    query: 'CREATE TABLE tenantA_explained (id INT PRIMARY KEY)',
  });
  assert.equal(writeExplained.response.status, 200);
  assert.match(writeExplained.data.plan, /CreateTable/u);
});

test('stats and events deny zero-permission users and redact paths for non-admin observers', async (t) => {
  const env = await setup(t);
  assertDenied(await request(env, 'zero', 'GET', '/api/v1/stats'), 'stats:read');
  assertDenied(await request(env, 'zero', 'GET', '/api/v1/events'), 'stats:read');
  assert.equal((await request(env, null, 'GET', '/healthz')).response.status, 200);
  assert.equal((await request(env, null, 'GET', '/readyz')).response.status, 200);

  const observed = await request(env, 'stats', 'GET', '/api/v1/stats');
  assert.equal(observed.response.status, 200);
  assert.equal(observed.data.lsm.directory, '[redacted]');
  assert.equal(observed.data.lsm.wal.path, '[redacted]');
  for (const table of observed.data.lsm.memory.tables) assert.equal(table.walPath, '[redacted]');
  assertNoAbsolutePaths(observed.data, [env.directory, env.store.dir]);

  const eventResponse = await fetch(`${env.base}/api/v1/events`, {
    headers: { authorization: `Bearer ${env.tokens.stats}` },
  });
  assert.equal(eventResponse.status, 200);
  const event = await readFirstEvent(eventResponse);
  const payload = JSON.parse(event.split('data: ')[1].split('\n')[0]);
  assert.equal(payload.lsm.directory, '[redacted]');
  assertNoAbsolutePaths(payload, [env.directory, env.store.dir]);

  const admin = await request(env, 'admin', 'GET', '/api/v1/stats');
  assert.equal(admin.response.status, 200);
  assert.equal(admin.data.lsm.directory, env.store.dir);
  assert.equal(admin.data.lsm.wal.path, env.store.wal.path);

  const unauthenticated = new HTTPServer(env.store);
  await unauthenticated.listen(0, '127.0.0.1');
  t.after(() => unauthenticated.close());
  const publicStats = await fetch(`http://127.0.0.1:${unauthenticated.port}/api/v1/stats`);
  assert.equal(publicStats.status, 200);
  const publicSnapshot = await publicStats.json();
  assert.equal(publicSnapshot.lsm.directory, '[redacted]');
  assertNoAbsolutePaths(publicSnapshot, [env.directory, env.store.dir]);
});
