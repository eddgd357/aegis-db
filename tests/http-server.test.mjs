import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HTTPServer, createHTTPServer } from '../src/server/http-server.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';

const quietOptions = {
  backgroundFlush: false,
  backgroundCompaction: false,
};

async function setup(t, options = {}) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-http-'));
  const store = await LSMStore.open(join(directory, 'lsm'), quietOptions);
  const tsdb = await TSDB.open(join(directory, 'tsdb'), { syncOnWrite: false });
  const raft = {
    getState() {
      return { nodes: ['n1', 'n2', 'n3'], leaderId: 'n1', term: 4 };
    },
  };
  const server = new HTTPServer(store, {
    tsdb,
    raft,
    sseIntervalMs: 20,
    ...options,
  });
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
    raft,
    server,
    base: `http://127.0.0.1:${server.port}`,
  };
}

async function request(env, method, path, body, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['content-type'] ??= 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${env.base}${path}`, init);
  const text = await response.text();
  return {
    response,
    data: text.length === 0 ? null : JSON.parse(text),
  };
}

async function readUntil(reader, predicate, timeoutMs = 2000) {
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + timeoutMs;
  while (!predicate(text)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for stream content: ${text}`);
    const next = await Promise.race([
      reader.read(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Stream read timed out')), remaining)),
    ]);
    if (next.done) break;
    text += decoder.decode(next.value, { stream: true });
  }
  return text;
}

test('health, readiness, dashboard, and unified stats are available over loopback HTTP', async (t) => {
  const env = await setup(t);

  const health = await request(env, 'GET', '/healthz');
  assert.equal(health.response.status, 200);
  assert.deepEqual(health.data, { status: 'ok', healthy: true });
  assert.equal(health.response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.response.headers.get('access-control-allow-origin'), '*');

  const ready = await request(env, 'GET', '/readyz');
  assert.equal(ready.response.status, 200);
  assert.equal(ready.data.ready, true);

  const index = await fetch(`${env.base}/`);
  assert.equal(index.status, 200);
  assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(await index.text(), /AegisDB/);

  const stats = await request(env, 'GET', '/api/v1/stats');
  assert.equal(stats.response.status, 200);
  assert.equal(stats.data.status, 'ok');
  assert.equal(stats.data.lsm.closed, false);
  assert.equal(stats.data.tsdb.closed, false);
  assert.equal(stats.data.raft.leaderId, 'n1');
  assert.equal(stats.data.process.pid, process.pid);
  assert.ok(stats.data.process.uptimeSeconds >= 0);
  assert.ok(stats.data.process.memory.rssBytes > 0);
  assert.ok(stats.data.http.requestsTotal >= 3);
  for (const percentile of ['p50', 'p95', 'p99']) {
    assert.ok(Number.isFinite(stats.data.http.latencyMs[percentile]));
  }
  assert.ok(Array.isArray(stats.data.http.latencyMs.buckets));
});

test('KV point operations support JSON, raw text, base64, prefix scans, limits, and deletion', async (t) => {
  const env = await setup(t);

  const put = await request(env, 'PUT', '/api/v1/kv/user%20one', { value: 'hello 世界' });
  assert.equal(put.response.status, 200);
  assert.equal(put.data.status, 'success');
  assert.ok(put.data.sequence > 0);

  const get = await request(env, 'GET', '/api/v1/kv/user%20one');
  assert.equal(get.response.status, 200);
  assert.equal(get.data.key, 'user one');
  assert.equal(get.data.value, 'hello 世界');
  assert.equal(Buffer.from(get.data.valueBase64, 'base64').toString(), 'hello 世界');

  const binary = Buffer.from([0, 1, 2, 253, 254, 255]);
  await request(env, 'PUT', '/api/v1/kv/prefix:binary', {
    valueBase64: binary.toString('base64'),
  });
  const binaryGet = await request(env, 'GET', '/api/v1/kv/prefix:binary');
  assert.deepEqual(Buffer.from(binaryGet.data.valueBase64, 'base64'), binary);

  const rawResponse = await fetch(`${env.base}/api/v1/kv/prefix:raw`, {
    method: 'PUT',
    headers: { 'content-type': 'text/plain' },
    body: 'raw-value',
  });
  assert.equal(rawResponse.status, 200);
  await rawResponse.arrayBuffer();
  await request(env, 'PUT', '/api/v1/kv/prefix:a', { value: { nested: true } });
  await request(env, 'PUT', '/api/v1/kv/other', { value: 'excluded' });

  const scan = await request(env, 'GET', '/api/v1/kv?prefix=prefix%3A&limit=2');
  assert.equal(scan.response.status, 200);
  assert.equal(scan.data.count, 2);
  assert.equal(scan.data.entries.length, 2);
  assert.deepEqual(scan.data.entries, scan.data.items);
  assert.ok(scan.data.entries.every((entry) => entry.key.startsWith('prefix:')));
  assert.equal((await request(env, 'GET', '/api/v1/kv?limit=0')).data.count, 0);
  assert.equal((await request(env, 'GET', '/api/v1/kv?limit=no')).response.status, 400);
  assert.equal((await request(env, 'PUT', '/api/v1/kv/bad', { value: '%%', encoding: 'base64' })).response.status, 400);

  const deleted = await request(env, 'DELETE', '/api/v1/kv/user%20one');
  assert.equal(deleted.data.deleted, true);
  assert.equal((await request(env, 'DELETE', '/api/v1/kv/user%20one')).data.deleted, false);
  const missing = await request(env, 'GET', '/api/v1/kv/user%20one');
  assert.equal(missing.response.status, 404);
  assert.equal(missing.data.code, 'KEY_NOT_FOUND');
});

test('SQL and admin explain execute parameterized statements and return structured syntax errors', async (t) => {
  const env = await setup(t);

  const created = await request(env, 'POST', '/api/v1/sql', {
    query: 'CREATE TABLE users (id INT PRIMARY KEY, name TEXT NOT NULL)',
  });
  assert.equal(created.response.status, 200);
  assert.equal(created.data.command, 'CREATE TABLE');

  const inserted = await request(env, 'POST', '/api/v1/sql', {
    query: 'INSERT INTO users (id, name) VALUES ($1, $2)',
    params: [1, 'Alice'],
  });
  assert.equal(inserted.data.affectedRows, 1);

  const selected = await request(env, 'POST', '/api/v1/sql', {
    query: 'SELECT name FROM users WHERE id = $1',
    params: [1],
  });
  assert.equal(selected.response.status, 200);
  assert.deepEqual(selected.data.rows, [{ name: 'Alice' }]);
  assert.equal(selected.data.rowCount, 1);

  const explained = await request(env, 'POST', '/api/v1/admin/explain', {
    query: 'SELECT name FROM users WHERE id = 1',
  });
  assert.equal(explained.response.status, 200);
  assert.equal(explained.data.command, 'EXPLAIN');
  assert.match(explained.data.plan, /Scan/);

  const invalid = await request(env, 'POST', '/api/v1/sql', { query: 'SELEC broken' });
  assert.equal(invalid.response.status, 400);
  assert.equal(invalid.data.code, 'SQL_SYNTAX_ERROR');
  assert.ok(Number.isInteger(invalid.data.line));
  assert.ok(Number.isInteger(invalid.data.col));

  const executionError = await request(env, 'POST', '/api/v1/sql', { query: 'SELECT * FROM absent' });
  assert.equal(executionError.response.status, 400);
  assert.equal(executionError.data.code, 'SQL_QUERY_ERROR');
});

test('TSDB ingestion and PromQL instant and range endpoints return Prometheus result shapes', async (t) => {
  const env = await setup(t);

  const single = await request(env, 'POST', '/api/v1/tsdb/ingest', {
    metric: 'temperature',
    labels: { room: 'lab' },
    timestamp: 1000,
    value: 20.5,
  });
  assert.equal(single.response.status, 201);
  assert.equal(single.data.ingested, 1);

  const batch = await request(env, 'POST', '/api/v1/tsdb/ingest', {
    samples: [
      { metric: 'temperature', labels: { room: 'lab' }, timestamp: 2000, value: 21.5 },
      { metric: 'temperature', labels: { room: 'lab' }, timestamp: 3000, value: 22.5 },
      { metric: 'temperature', labels: { room: 'hall' }, timestamp: 3000, value: 19 },
    ],
  });
  assert.equal(batch.response.status, 201);
  assert.equal(batch.data.ingested, 3);

  const instant = await request(env, 'POST', '/api/v1/promql/query', {
    query: 'temperature{room="lab"}',
    time: 3000,
  });
  assert.equal(instant.response.status, 200);
  assert.equal(instant.data.status, 'success');
  assert.equal(instant.data.data.resultType, 'vector');
  assert.equal(instant.data.data.result.length, 1);
  assert.equal(instant.data.data.result[0].metric.room, 'lab');
  assert.deepEqual(instant.data.data.result[0].value, [3, '22.5']);

  const range = await request(env, 'POST', '/api/v1/promql/query_range', {
    query: 'temperature{room="lab"}',
    start: 1000,
    end: 3000,
    step: '1s',
  });
  assert.equal(range.response.status, 200);
  assert.equal(range.data.data.resultType, 'matrix');
  assert.equal(range.data.data.result[0].values.length, 3);
  assert.deepEqual(range.data.data.result[0].values.at(-1), [3, '22.5']);

  const invalid = await request(env, 'POST', '/api/v1/promql/query', { query: 'temperature{' });
  assert.equal(invalid.response.status, 400);
  assert.equal(invalid.data.code, 'PROMQL_SYNTAX_ERROR');
  assert.ok(Number.isInteger(invalid.data.line));
  assert.ok(Number.isInteger(invalid.data.col));
  assert.equal((await request(env, 'POST', '/api/v1/promql/query_range', {
    query: 'temperature', start: 2, end: 1, step: 1,
  })).response.status, 400);
  assert.equal((await request(env, 'POST', '/api/v1/tsdb/ingest', {
    metric: 'bad', timestamp: 1, value: 'not-a-number',
  })).response.status, 400);
});

test('admin flush and compact operate on attached LSM and TSDB instances, and Raft status is exposed', async (t) => {
  const env = await setup(t);
  await env.store.put('flush:key', 'value');
  await env.tsdb.ingest('flush_metric', {}, 1000, 1);

  const flushed = await request(env, 'POST', '/api/v1/admin/flush');
  assert.equal(flushed.response.status, 200);
  assert.equal(flushed.data.status, 'success');
  assert.ok(env.store.stats().sstables.fileCount > 0);
  assert.ok(env.tsdb.stats().blockCount > 0);

  const compacted = await request(env, 'POST', '/api/v1/admin/compact');
  assert.equal(compacted.response.status, 200);
  assert.equal(compacted.data.status, 'success');

  const raft = await request(env, 'GET', '/api/v1/raft/status');
  assert.equal(raft.response.status, 200);
  assert.equal(raft.data.raft.leaderId, 'n1');
  assert.deepEqual(raft.data.raft.nodes, ['n1', 'n2', 'n3']);
});

test('SSE emits immediate and periodic metrics events and removes disconnected listeners', async (t) => {
  const env = await setup(t);
  const response = await fetch(`${env.base}/api/v1/events`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const reader = response.body.getReader();
  const events = await readUntil(reader, (text) => (text.match(/event: metrics/g) ?? []).length >= 2);
  assert.match(events, /retry: 1000/);
  assert.match(events, /event: metrics\ndata: /);
  const payload = events.split('data: ')[1].split('\n')[0];
  const snapshot = JSON.parse(payload);
  assert.equal(snapshot.status, 'ok');
  assert.ok(snapshot.http.sseConnections >= 1);
  assert.equal(env.server.sseClients.size, 1);

  await reader.cancel();
  const deadline = Date.now() + 1000;
  while (env.server.sseClients.size !== 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(env.server.sseClients.size, 0);
});

test('Prometheus exposition contains valid metadata, HTTP histograms, LSM metrics, and TSDB gauges', async (t) => {
  const env = await setup(t);
  await request(env, 'PUT', '/api/v1/kv/metric:key', { value: 'value' });
  await request(env, 'POST', '/api/v1/tsdb/ingest', {
    metric: 'exposition_samples', timestamp: 1000, value: 7,
  });
  await request(env, 'GET', '/api/v1/stats');

  const response = await fetch(`${env.base}/metrics`);
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/plain; version=0\.0\.4/);
  assert.match(text, /# HELP aegis_http_requests_total /);
  assert.match(text, /# TYPE aegis_http_requests_total counter/);
  assert.match(text, /aegis_http_requests_total\{method="GET",route="\/api\/v1\/stats",status="200"\} 1/);
  assert.match(text, /# TYPE aegis_http_request_duration_seconds histogram/);
  assert.match(text, /aegis_http_request_duration_seconds_bucket\{le="\+Inf"\} \d+/);
  assert.match(text, /aegis_http_request_duration_seconds_sum \d/);
  assert.match(text, /aegis_http_request_duration_seconds_count \d+/);
  assert.match(text, /# TYPE aegis_lsm_level_files gauge/);
  assert.match(text, /# TYPE aegis_lsm_level_bytes gauge/);
  assert.match(text, /aegis_lsm_compactions_total \d+/);
  assert.match(text, /aegis_lsm_block_cache_hits_total \d+/);
  assert.match(text, /aegis_lsm_block_cache_misses_total \d+/);
  assert.match(text, /aegis_tsdb_series 1/);
  assert.match(text, /aegis_tsdb_samples 1/);
  assert.match(text, /aegis_process_resident_memory_bytes \d+/);

  for (const line of text.trim().split('\n')) {
    if (line.startsWith('#')) continue;
    assert.match(line, /^[a-zA-Z_:][a-zA-Z0-9_:]*(?:\{.*\})? (?:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|NaN|[+-]Inf)$/);
  }
});

test('JSON errors, oversized bodies, unsupported methods, unknown routes, and CORS preflight are clean', async (t) => {
  const env = await setup(t, { maxBodyBytes: 128 });

  const invalidResponse = await fetch(`${env.base}/api/v1/sql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"query":',
  });
  assert.equal(invalidResponse.status, 400);
  assert.equal((await invalidResponse.json()).code, 'INVALID_JSON');

  const oversized = await request(env, 'POST', '/api/v1/sql', {
    query: `SELECT '${'x'.repeat(256)}'`,
  });
  assert.equal(oversized.response.status, 413);
  assert.equal(oversized.data.code, 'BODY_TOO_LARGE');

  const missing = await request(env, 'GET', '/does-not-exist');
  assert.equal(missing.response.status, 404);
  assert.equal(missing.data.code, 'NOT_FOUND');

  const wrongMethod = await request(env, 'POST', '/healthz');
  assert.equal(wrongMethod.response.status, 405);
  assert.equal(wrongMethod.data.code, 'METHOD_NOT_ALLOWED');
  assert.equal(wrongMethod.response.headers.get('allow'), 'GET');

  const preflight = await fetch(`${env.base}/api/v1/sql`, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, PUT, DELETE, OPTIONS');
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/);
  await preflight.arrayBuffer();

  const malformedJSON = await fetch(`${env.base}/api/v1/kv/key`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: '{',
  });
  assert.equal(malformedJSON.status, 400);
  assert.equal((await malformedJSON.json()).code, 'INVALID_JSON');
});

test('optional bearer authentication rejects missing and wrong credentials and accepts the configured token', async (t) => {
  const env = await setup(t, { authToken: 'test-secret' });

  const health = await request(env, 'GET', '/healthz?verbose=1');
  assert.equal(health.response.status, 200);

  const missing = await request(env, 'GET', '/api/v1/stats');
  assert.equal(missing.response.status, 401);
  assert.equal(missing.data.code, 'UNAUTHORIZED');
  assert.match(missing.response.headers.get('www-authenticate'), /Bearer/);

  const wrong = await request(env, 'GET', '/api/v1/stats', undefined, { authorization: 'Bearer wrong' });
  assert.equal(wrong.response.status, 401);

  const valid = await request(env, 'GET', '/api/v1/stats', undefined, { authorization: 'Bearer test-secret' });
  assert.equal(valid.response.status, 200);
  assert.equal(valid.data.status, 'ok');
});

test('internal component failures produce a structured 500 without a stack trace', async (t) => {
  const store = {
    async get() { throw new Error('sensitive storage detail'); },
    async put() {},
    async delete() {},
    async *scan() {},
    stats() { return { closed: false }; },
  };
  const server = createHTTPServer(store);
  await server.listen(0, '127.0.0.1');
  t.after(() => server.close());

  const response = await fetch(`http://127.0.0.1:${server.port}/api/v1/kv/key`);
  const body = await response.json();
  assert.equal(response.status, 500);
  assert.deepEqual(body, { error: 'Internal server error', code: 'INTERNAL_ERROR' });
  assert.doesNotMatch(JSON.stringify(body), /sensitive|stack/);
});

test('a configured dashboard is served as HTML', async (t) => {
  const env = await setup(t, { dashboard: '<!doctype html><title>Aegis test</title>' });
  const response = await fetch(`${env.base}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/html/);
  assert.match(await response.text(), /Aegis test/);
});

test('50 concurrent real HTTP requests all complete successfully', async (t) => {
  const env = await setup(t);
  await request(env, 'PUT', '/api/v1/kv/shared', { value: 'ready' });

  const responses = await Promise.all(Array.from({ length: 50 }, (_, index) => {
    if (index % 2 === 0) return request(env, 'PUT', `/api/v1/kv/burst:${index}`, { value: String(index) });
    return request(env, 'GET', '/api/v1/kv/shared');
  }));
  assert.equal(responses.length, 50);
  assert.ok(responses.every(({ response }) => response.status === 200));

  const values = await Promise.all(Array.from({ length: 25 }, (_, index) => (
    request(env, 'GET', `/api/v1/kv/burst:${index * 2}`)
  )));
  for (let index = 0; index < values.length; index += 1) {
    assert.equal(values[index].data.value, String(index * 2));
  }
  const stats = await request(env, 'GET', '/api/v1/stats');
  assert.ok(stats.data.http.requestsTotal >= 76);
});

test('close tears down SSE and keep-alive sockets immediately and is idempotent', async (t) => {
  const env = await setup(t);
  await request(env, 'GET', '/healthz');
  const stream = await fetch(`${env.base}/api/v1/events`);
  const reader = stream.body.getReader();
  await readUntil(reader, (text) => text.includes('event: metrics'));
  assert.equal(env.server.sseClients.size, 1);

  await Promise.race([
    Promise.all([env.server.close(), env.server.close()]),
    new Promise((_, reject) => setTimeout(() => reject(new Error('HTTP close timed out')), 1000)),
  ]);
  assert.equal(env.server.sseClients.size, 0);
  assert.equal(env.server.sockets.size, 0);
  const closed = await Promise.race([
    reader.read().then(() => true, () => true),
    new Promise((_, reject) => setTimeout(() => reject(new Error('SSE client did not disconnect')), 1000)),
  ]);
  assert.equal(closed, true);
  await assert.rejects(fetch(`${env.base}/healthz`));
});
