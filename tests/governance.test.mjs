import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CircuitBreaker,
  CircuitOpenError,
  Governance,
  LoadShedder,
  QuotaExceededError,
  QuotaManager,
  RateLimitError,
  RateLimiter,
  SlidingWindowRateLimiter,
  SlowQueryLog,
  TokenBucket,
  createGovernance,
  sanitizeQuery,
} from '../src/server/governance.mjs';
import { HTTPServer } from '../src/server/http-server.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';

function manualClock(start = 0) {
  let value = start;
  return {
    now: () => value,
    set(next) { value = next; },
    advance(milliseconds) { value += milliseconds; },
  };
}

function memoryStore() {
  const values = new Map();
  return {
    async get(key) { return values.has(key) ? Buffer.from(values.get(key)) : null; },
    async put(key, value) { values.set(key, Buffer.from(value)); return values.size; },
    async delete(key) { values.delete(key); },
    async *scan() { for (const entry of values) yield entry; },
    stats() {
      return {
        closed: false,
        memory: {
          activeEntries: values.size,
          immutableEntries: 0,
          totalBytes: [...values.values()].reduce((total, value) => total + value.length, 0),
        },
      };
    },
  };
}

async function startServer(t, store, governance) {
  const server = new HTTPServer(store, { governance });
  await server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  return { server, base: `http://127.0.0.1:${server.port}` };
}

test('token bucket permits a burst, computes retry delay, and refills deterministically', () => {
  const clock = manualClock();
  const bucket = new TokenBucket({ capacity: 3, refillRatePerSecond: 2, clock: clock.now });

  assert.equal(bucket.consumeWithDetails(3).allowed, true);
  assert.equal(bucket.tokens, 0);
  const denied = bucket.consumeWithDetails();
  assert.equal(denied.allowed, false);
  assert.equal(denied.code, 'RATE_LIMITED');
  assert.equal(denied.retryAfterMs, 500);
  assert.equal(denied.retryAfterSeconds, 1);
  assert.equal(denied.resetAt, 500);

  clock.set(499);
  assert.equal(bucket.tryConsume(), false);
  assert.equal(bucket.tokens, 0.998);
  clock.set(500);
  assert.equal(bucket.allow(), true);
  assert.equal(bucket.tokens, 0);
  clock.advance(10_000);
  assert.equal(bucket.tokens, 3, 'refill is capped at capacity');
  assert.equal(bucket.tryConsume(4), false, 'an oversized cost never consumes tokens');
  assert.equal(bucket.tokens, 3);
  assert.equal(bucket.retryAfterMs(4), null);
  assert.equal(bucket.stats().rejected, 3);
});

test('token bucket supports fractional refill, initial tokens, reset, and monotonic clocks', () => {
  const clock = manualClock(100);
  const bucket = new TokenBucket({
    capacity: 2, initialTokens: 0.5, refillRate: 0.5, now: clock.now,
  });
  clock.set(50);
  assert.equal(bucket.tokens, 0.5, 'clock regression never removes tokens');
  clock.set(1100);
  assert.equal(bucket.tokens, 1);
  assert.equal(bucket.consume(1.5), false);
  assert.equal(bucket.retryAfterMs(1.5), 1000);
  bucket.reset();
  assert.equal(bucket.tokens, 2);
  assert.throws(() => new TokenBucket({ capacity: 0 }), RangeError);
  assert.throws(() => bucket.allow(0), RangeError);
});

test('sliding window expires events at the exact boundary and supports weighted costs', () => {
  const clock = manualClock();
  const limiter = new SlidingWindowRateLimiter({ limit: 3, windowMs: 1000, clock: clock.now });

  assert.equal(limiter.allow('tenant-a', 2), true);
  clock.set(100);
  assert.equal(limiter.allow('tenant-a'), true);
  clock.set(999);
  const denied = limiter.consumeWithDetails('tenant-a');
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 1);
  assert.equal(denied.remaining, 0);
  clock.set(1000);
  assert.equal(limiter.allow('tenant-a', 2), true);
  assert.equal(limiter.allow('tenant-b'), true, 'one tenant does not consume another tenant window');
  assert.equal(limiter.tryConsume('tenant-a', 4), false);
  assert.equal(limiter.consumeWithDetails('tenant-a', 4).retryAfterMs, null);
});

test('tenant and client token buckets are isolated in both dimensions', () => {
  const clock = manualClock();
  const limiter = new RateLimiter({
    tokenBucket: { capacity: 2, refillRatePerSecond: 0 }, clock: clock.now,
  });

  assert.equal(limiter.allow({ tenant: 'a', client: 'one' }), true);
  assert.equal(limiter.allow({ tenant: 'a', client: 'two' }), true);
  assert.equal(limiter.allow({ tenant: 'a', client: 'three' }), false, 'tenant budget is exhausted');
  assert.equal(limiter.allow({ tenant: 'b', client: 'three' }), true, 'tenant b has an independent budget');
  assert.equal(limiter.allow({ tenant: 'b', client: 'one' }), true, 'client ids are scoped by tenant');
  assert.equal(limiter.allow({ tenant: 'b', client: 'one' }), false, 'per-client budget is exhausted');
  assert.equal(limiter.allow({ tenant: 'c', client: 'one' }), true);
  assert.equal(limiter.stats().tenantBuckets, 3);
});

test('tenant and client sliding windows reject independently and expose scopes', () => {
  const clock = manualClock();
  const limiter = new RateLimiter({
    slidingWindow: { limit: 1, windowMs: 1000 }, clock: clock.now,
  });
  assert.equal(limiter.allow({ tenantId: 'a', clientId: 'one' }), true);
  const tenantDenied = limiter.checkRequest({ tenantId: 'a', clientId: 'two' });
  assert.equal(tenantDenied.allowed, false);
  assert.equal(tenantDenied.scope, 'tenant:window');
  assert.equal(tenantDenied.retryAfterMs, 1000);
  assert.equal(limiter.allow({ tenantId: 'b', clientId: 'two' }), true);
  const clientDenied = limiter.check({ tenantId: 'b', clientId: 'two' });
  assert.equal(clientDenied.scope, 'tenant:window');
  clock.advance(1000);
  assert.equal(limiter.allow({ tenantId: 'a', clientId: 'one' }), true);
});

test('key and memory quotas return structured limits, usage, and non-time-based retry hints', () => {
  const quotas = new QuotaManager({ maxKeys: 2, maxMemoryBytes: 100 });
  const keyDenied = quotas.check({ tenant: 'a', keys: 2, keysDelta: 1 });
  assert.equal(keyDenied.allowed, false);
  assert.equal(keyDenied.code, 'KEY_QUOTA_EXCEEDED');
  assert.equal(keyDenied.resource, 'keys');
  assert.equal(keyDenied.limit, 2);
  assert.equal(keyDenied.usage, 2);
  assert.equal(keyDenied.retryAfterMs, null);
  assert.equal(keyDenied.retryAfterSeconds, null);

  const memoryDenied = quotas.check({ tenant: 'a', memoryBytes: 99, memoryDelta: 2 });
  assert.equal(memoryDenied.code, 'MEMORY_QUOTA_EXCEEDED');
  assert.equal(memoryDenied.resource, 'memory');
  assert.equal(memoryDenied.remaining, 1);
  assert.throws(
    () => quotas.enforce({ tenant: 'a', memoryBytes: 101 }),
    (error) => error instanceof QuotaExceededError && error.status === 429
      && error.details.resource === 'memory',
  );
  assert.deepEqual(quotas.stats().rejectedByResource, { keys: 1, memory: 2 });
});

test('QPS quotas refill, isolate tenants, and support per-tenant overrides', () => {
  const clock = manualClock();
  const quotas = new QuotaManager({
    maxQps: 2,
    tenants: { restricted: { maxQps: 1 } },
    clock: clock.now,
  });
  assert.equal(quotas.allow('a'), true);
  assert.equal(quotas.allow('a'), true);
  const denied = quotas.check('a');
  assert.equal(denied.code, 'QPS_QUOTA_EXCEEDED');
  assert.equal(denied.retryAfterMs, 1000);
  assert.equal(denied.retryAfterSeconds, 1);
  assert.equal(quotas.allow('b'), true);
  assert.equal(quotas.allow('restricted'), true);
  assert.equal(quotas.allow('restricted'), false);
  clock.advance(1000);
  assert.equal(quotas.allow('a'), true);
  assert.equal(quotas.allow('restricted'), true);

  const disabled = new QuotaManager({ maxQps: 0, clock: clock.now });
  assert.equal(disabled.check('a').retryAfterMs, null);

  const inherited = new QuotaManager({
    maxKeys: 5, maxMemoryBytes: 50, maxQps: 2,
    tenants: { restricted: { maxQps: 1 } },
  });
  assert.deepEqual(inherited.getQuota('restricted'), { maxKeys: 5, maxMemoryBytes: 50, maxQps: 1 });
});

test('slow-query sanitization removes literals, credentials, bearer tokens, JWTs, and URL passwords', () => {
  const jwt = 'abcdefghij.klmnopqrst.uvwxyz12';
  const query = `SELECT 'sql-secret', password=raw-secret, api_key="key-secret", `
    + `Authorization: Bearer bearer-secret, token=${jwt}, url=https://user:url-secret@example.com/private`;
  const sanitized = sanitizeQuery(query);
  for (const secret of ['sql-secret', 'raw-secret', 'key-secret', 'bearer-secret', jwt, 'url-secret']) {
    assert.equal(sanitized.includes(secret), false, secret);
  }
  assert.match(sanitized, /SELECT \?, password=\[REDACTED\]/);
  assert.match(sanitized, /Authorization: \[REDACTED\]/);
  assert.equal(sanitizeQuery('Bearer bearer-secret'), 'Bearer [REDACTED]');
  assert.match(sanitized, /https:\/\/user:\[REDACTED\]@example\.com/);
  assert.equal(sanitizeQuery(`SELECT ${'x'.repeat(100)}`, { maxLength: 20 }).length, 20);
  assert.equal(sanitizeQuery('SELECT\u0000  1'), 'SELECT 1');
});

test('slow-query entries capture duration, safe text, principal, engine, and immutable tags', () => {
  const clock = manualClock(1_700_000_000_000);
  const log = new SlowQueryLog({ thresholdMs: 50, clock: clock.now });
  assert.equal(log.record({ query: 'SELECT 1', durationMs: 49 }), null);
  const entry = log.record({
    query: "INSERT INTO users VALUES ('never-log-this')",
    durationMs: 123.5,
    principal: { sub: 'alice', token: 'principal-secret' },
    engine: 'sql',
    tags: { shard: 'west', attempt: 2, token: 'tag-secret' },
  });
  assert.equal(entry.sequence, 1);
  assert.equal(entry.durationMs, 123.5);
  assert.equal(entry.query, 'INSERT INTO users VALUES (?)');
  assert.equal(entry.queryText, entry.query);
  assert.equal(entry.principal, 'alice');
  assert.equal(entry.engine, 'sql');
  assert.deepEqual(entry.tags, { shard: 'west', attempt: 2, token: '[REDACTED]' });
  assert.equal(entry.timestamp, new Date(clock.now()).toISOString());
  assert.equal(Object.isFrozen(entry), true);
  assert.equal(Object.isFrozen(entry.tags), true);
  assert.equal(Object.isFrozen(log.entries), true);
  const serialized = JSON.stringify(log.entries);
  assert.doesNotMatch(serialized, /never-log-this|principal-secret|tag-secret/);
  assert.equal(log.stats().ignored, 1);
  assert.equal(log.stats().recorded, 1);
});

test('slow-query ring evicts oldest entries in constant bounded storage', () => {
  const clock = manualClock();
  const log = new SlowQueryLog({ capacity: 2, thresholdMs: 0, clock: clock.now });
  log.record('SELECT 1', 1, 'alice', 'sql', { index: 1 });
  clock.advance(1);
  log.record('SELECT 2', 2, 'bob', 'sql', { index: 2 });
  clock.advance(1);
  log.record('SELECT 3', 3, 'carol', 'promql', { index: 3 });

  assert.equal(log.size, 2);
  assert.equal(log.capacity, 2);
  assert.deepEqual(log.entries.map((entry) => entry.sequence), [2, 3]);
  assert.deepEqual(log.entries.map((entry) => entry.query), ['SELECT 2', 'SELECT 3']);
  assert.equal(log.lastEntry.principal, 'carol');
  assert.equal(log.evicted, 1);
  assert.deepEqual([...log], log.entries);
  log.clear();
  assert.equal(log.size, 0);
  assert.equal(log.sequence, 3);
});

test('circuit breaker opens, times out to half-open, and closes only after a successful probe', async () => {
  const clock = manualClock();
  const circuit = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 100, clock: clock.now });
  circuit.recordFailure();
  circuit.recordFailure();
  assert.equal(circuit.state, 'open');
  const rejected = circuit.beforeRequest();
  assert.equal(rejected.allowed, false);
  assert.equal(rejected.code, 'CIRCUIT_OPEN');
  assert.equal(rejected.retryAfterMs, 100);
  await assert.rejects(circuit.execute(() => undefined), CircuitOpenError);

  clock.set(100);
  assert.equal(circuit.state, 'half-open');
  assert.equal(circuit.beforeRequest().allowed, true);
  assert.equal(circuit.beforeRequest().allowed, false, 'only one probe is admitted');
  circuit.recordFailure();
  assert.equal(circuit.state, 'open');
  clock.set(199);
  assert.equal(circuit.beforeRequest().retryAfterMs, 1);
  clock.set(200);
  assert.equal(circuit.beforeRequest().allowed, true);
  circuit.recordSuccess();
  assert.equal(circuit.state, 'closed');
  assert.equal(circuit.stats().tripsTotal, 2);
  assert.equal(circuit.stats().rejectedTotal, 4);
});

test('circuit execute records operation outcomes and neutral admission releases probes', async () => {
  const clock = manualClock();
  const circuit = new CircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 10, clock: clock.now });
  await assert.rejects(circuit.execute(async () => { throw new Error('failure'); }), /failure/);
  assert.equal(circuit.state, 'open');
  circuit.close();
  assert.equal(await circuit.execute(async () => 42), 42);
  assert.equal(circuit.stats().successesTotal, 1);
  circuit.open();
  clock.advance(10);
  assert.equal(circuit.beforeRequest().allowed, true);
  circuit.recordNeutral();
  assert.equal(circuit.state, 'half-open');
  assert.equal(circuit.beforeRequest().allowed, true);
});

test('load shedder bounds in-flight work, releases idempotently, and recovers at low memory', () => {
  let heapUsed = 10;
  const guard = new LoadShedder({
    maxInFlight: 1,
    maxMemoryBytes: 100,
    lowWaterMark: 0.5,
    retryAfterMs: 25,
    memoryUsage: () => ({ heapUsed }),
    clock: () => 0,
  });
  const admitted = guard.tryAcquire();
  assert.equal(admitted.allowed, true);
  assert.equal(guard.inFlight, 1);
  const denied = guard.tryAcquire();
  assert.equal(denied.allowed, false);
  assert.equal(denied.code, 'IN_FLIGHT_LIMIT');
  assert.equal(denied.retryAfterMs, 25);
  assert.equal(admitted.release(), true);
  assert.equal(admitted.release(), false);
  assert.equal(guard.inFlight, 0);

  heapUsed = 100;
  const memoryDenied = guard.check();
  assert.equal(memoryDenied.code, 'LOAD_SHED');
  assert.equal(memoryDenied.reason, 'memory_pressure');
  heapUsed = 70;
  assert.equal(guard.check().allowed, false, 'high watermark remains active until the low watermark');
  heapUsed = 50;
  assert.equal(guard.check().allowed, true);
  const release = guard.acquire();
  release();
  assert.equal(guard.stats().admittedTotal, 2);
  assert.equal(guard.stats().rejectedTotal, 3);
});

test('governance admission releases load and circuit state on rejection and completion', async () => {
  let heapUsed = 0;
  const governance = createGovernance({
    rateLimit: { capacity: 1, refillRatePerSecond: 0 },
    loadShedding: { maxInFlight: 2, memoryUsage: () => ({ heapUsed }) },
  });
  const admitted = await governance.admit({ tenant: 'a', client: 'one' });
  assert.equal(admitted.allowed, true);
  assert.equal(governance.loadShedder.inFlight, 1);
  const denied = await governance.admit({ tenant: 'a', client: 'one' });
  assert.equal(denied.allowed, false);
  assert.equal(denied.error instanceof RateLimitError, true);
  assert.equal(governance.loadShedder.inFlight, 1, 'failed admission releases its own reservation');
  assert.equal(admitted.finish({ statusCode: 200 }), true);
  assert.equal(admitted.finish({ statusCode: 200 }), false);
  assert.equal(governance.loadShedder.inFlight, 0);
  assert.equal(governance.stats().admittedTotal, 1);
  assert.equal(governance.stats().rejectedTotal, 1);
  assert.equal(governance.stats().completedTotal, 1);

  const usageLimited = new Governance({
    quota: { maxKeys: 1 }, usageProvider: async () => ({ keys: 1, keysDelta: 1 }),
  });
  const quotaDenied = await usageLimited.check();
  assert.equal(quotaDenied.code, 'KEY_QUOTA_EXCEEDED');
  assert.equal(usageLimited.loadShedder.inFlight, 0);

  const clock = manualClock();
  const failingUsage = new Governance({
    clock: clock.now,
    circuit: { failureThreshold: 1, resetTimeoutMs: 10 },
    usageProvider: async () => { throw new Error('usage unavailable'); },
  });
  failingUsage.circuitBreaker.recordFailure();
  clock.advance(10);
  await assert.rejects(failingUsage.admit(), /usage unavailable/);
  assert.equal(failingUsage.loadShedder.inFlight, 0, 'async provider failures release admission');
  assert.equal(failingUsage.circuitBreaker.state, 'half-open');
  assert.equal(failingUsage.circuitBreaker.stats().halfOpenAttempts, 0);
});

test('governed execute propagates results and failures while updating live Prometheus counters', async () => {
  const governance = new Governance({ circuit: { failureThreshold: 1 } });
  assert.equal(await governance.execute({}, async () => 'ok'), 'ok');
  await assert.rejects(governance.execute({}, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(governance.circuitBreaker.state, 'open');
  const exposition = governance.prometheus();
  assert.match(exposition, /# TYPE aegis_governance_admitted_total counter/);
  assert.match(exposition, /aegis_governance_admitted_total 2/);
  assert.match(exposition, /aegis_governance_failed_total 1/);
  assert.match(exposition, /aegis_governance_circuit_state 2/);
  assert.match(exposition, /aegis_governance_circuit_trips_total 1/);
  assert.match(exposition, /aegis_governance_in_flight 0/);
  for (const line of exposition.trim().split('\n')) {
    if (!line.startsWith('#')) assert.match(line, /^[a-z_:][a-z\d_:]*(?:\{.*\})? \d+(?:\.\d+)?$/);
  }
});

test('HTTP governance returns 429 with Retry-After and keeps tenants isolated', async (t) => {
  const store = memoryStore();
  await store.put('key', 'value');
  const { server, base } = await startServer(t, store, {
    rateLimit: { capacity: 1, refillRatePerSecond: 0.001 },
  });
  const headers = { 'x-tenant-id': 'tenant-a', 'x-client-id': 'browser' };
  const first = await fetch(`${base}/api/v1/kv/key`, { headers });
  assert.equal(first.status, 200);
  await first.arrayBuffer();

  const rejected = await fetch(`${base}/api/v1/kv/key`, { headers });
  assert.equal(rejected.status, 429);
  assert.equal(rejected.headers.get('retry-after'), '1000');
  const body = await rejected.json();
  assert.equal(body.code, 'RATE_LIMITED');
  assert.equal(body.scope, 'tenant:token');
  assert.ok(body.retryAfterMs > 990_000 && body.retryAfterMs <= 1_000_000);
  assert.equal(body.retryAfterSeconds, 1000);
  assert.equal(server.governance.loadShedder.inFlight, 0);

  const isolated = await fetch(`${base}/api/v1/kv/key`, {
    headers: { ...headers, 'x-tenant-id': 'tenant-b' },
  });
  assert.equal(isolated.status, 200);
  await isolated.arrayBuffer();
  const metrics = await fetch(`${base}/metrics`, { headers: { 'x-tenant-id': 'metrics' } });
  const exposition = await metrics.text();
  assert.equal(metrics.status, 200);
  assert.match(exposition, /aegis_governance_rate_limited_total 1/);
  assert.match(exposition, /aegis_governance_rejected_total\{reason="RATE_LIMITED"\} 1/);
  const stats = await fetch(`${base}/api/v1/stats`, { headers: { 'x-tenant-id': 'stats' } });
  const snapshot = await stats.json();
  assert.equal(snapshot.governance.rejectedTotal, 1);
});

test('HTTP load shedding and circuit errors become structured 503 responses', async (t) => {
  const { base } = await startServer(t, memoryStore(), {
    clock: () => 0,
    loadShedding: { maxInFlight: 0, retryAfterMs: 50 },
  });
  const response = await fetch(`${base}/healthz`);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '1');
  assert.deepEqual(await response.json(), {
    error: 'Server is shedding load; retry later',
    code: 'IN_FLIGHT_LIMIT',
    reason: 'in_flight_limit',
    resource: null,
    scope: 'load',
    limit: 0,
    remaining: null,
    usage: 0,
    resetAt: 50,
    retryAfterMs: 50,
    retryAfterSeconds: 1,
  });
});

test('HTTP SQL integration records sanitized slow queries with principal and engine tags', async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-governance-'));
  const store = await LSMStore.open(join(directory, 'lsm'), {
    backgroundFlush: false,
    backgroundCompaction: false,
  });
  t.after(async () => {
    if (!store.closed) await store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const { server, base } = await startServer(t, store, {
    slowQuery: { thresholdMs: 0, capacity: 4 },
  });
  const create = await fetch(`${base}/api/v1/sql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'CREATE TABLE secrets (id INT PRIMARY KEY, value TEXT)' }),
  });
  assert.equal(create.status, 200);
  await create.arrayBuffer();
  const insert = await fetch(`${base}/api/v1/sql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: "INSERT INTO secrets (id, value) VALUES (1, 'raw-query-secret')" }),
  });
  assert.equal(insert.status, 200);
  await insert.arrayBuffer();

  assert.equal(server.governance.slowQueries.size, 2);
  const entry = server.governance.slowQueries.lastEntry;
  assert.equal(entry.engine, 'sql');
  assert.equal(entry.principal, 'anonymous');
  assert.equal(entry.tags.outcome, 'success');
  assert.equal(entry.tags.method, 'POST');
  assert.ok(entry.durationMs >= 0);
  assert.equal(entry.query.includes('raw-query-secret'), false);
  assert.match(entry.query, /VALUES \(1, \?\)/);
});

test('HTTP key and memory quotas use store usage and preserve unrestricted callers by default', async (t) => {
  const store = memoryStore();
  await store.put('existing', '12345');
  const { base } = await startServer(t, store, {
    quota: { maxKeys: 1, maxMemoryBytes: 5 },
  });
  const read = await fetch(`${base}/api/v1/kv/existing`);
  assert.equal(read.status, 200);
  await read.arrayBuffer();

  const update = await fetch(`${base}/api/v1/kv/existing`, {
    method: 'PUT', body: '54321', headers: { 'content-type': 'text/plain' },
  });
  assert.equal(update.status, 200, 'updating an existing key does not increase key usage');
  await update.arrayBuffer();

  const keyDenied = await fetch(`${base}/api/v1/kv/another`, {
    method: 'PUT', body: 'x', headers: { 'content-type': 'text/plain' },
  });
  assert.equal(keyDenied.status, 429);
  assert.equal((await keyDenied.json()).code, 'KEY_QUOTA_EXCEEDED');
  assert.equal(keyDenied.headers.get('retry-after'), null);

  const unrestricted = new HTTPServer(store);
  await unrestricted.listen(0, '127.0.0.1');
  t.after(() => unrestricted.close());
  const response = await fetch(`http://127.0.0.1:${unrestricted.port}/healthz`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).healthy, true);
});
