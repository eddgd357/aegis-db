import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { SqlLexer } from '../src/query/sql-parser.mjs';
import { HTTPServer } from '../src/server/http-server.mjs';
import { RateLimiter, SlidingWindowRateLimiter } from '../src/server/governance.mjs';

/** @param {number} seed */
function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** @param {number[]} values */
function median(values) {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

class LegacySqlLexer extends SqlLexer {
  peek(distance = 0) {
    let index = this.offset;
    for (let count = 0; count < distance; count += 1) {
      const point = this.source.codePointAt(index);
      if (point === undefined) return '';
      index += String.fromCodePoint(point).length;
    }
    const point = this.source.codePointAt(index);
    return point === undefined ? '' : String.fromCodePoint(point);
  }

  advance() {
    const character = this.peek();
    if (character === '') return;
    if (character === '\r') {
      this.offset += 1;
      if (this.source[this.offset] === '\n') this.offset += 1;
      this.line += 1;
      this.col = 1;
      return;
    }
    this.offset += character.length;
    if (character === '\n') {
      this.line += 1;
      this.col = 1;
    } else {
      this.col += 1;
    }
  }
}

/** @param {typeof SqlLexer} Lexer @param {string} source */
function lexOutcome(Lexer, source) {
  try {
    return { tokens: new Lexer(source).tokenize() };
  } catch (error) {
    return {
      error: {
        name: error.name,
        message: error.message,
        reason: error.reason,
        line: error.line,
        col: error.col,
        offset: error.offset,
        snippet: error.snippet,
      },
    };
  }
}

test('SQL lexer advances exact Unicode positions without per-character temporary strings', () => {
  const directed = [
    '', ' \t\r\n\u00a0\u2028\u2029SELECT 1',
    'SELECT "🚀", `é`, \'世界\', \'it\'\'s\' FROM café',
    '-- 🚀\r\nSELECT 0x1, .5, 1., 2e-3, $12, ?',
    '/* emoji 🚀\r\nsecond line */ SELECT TRUE, FALSE, NULL',
    'SELECT 9007199254740993, -9223372036854775809',
    'SELECT 1e+', 'SELECT 123abc', 'SELECT "unterminated', '/* unterminated',
    'SELECT !=, <>, <=, >=, ||, =, <, >, +, -, *, /, %, (, ), ,, ., ;',
    'SELECT @', '🚀', '$0', '$9007199254740992',
  ];
  const pieces = [
    'SELECT', 'FROM', 'WHERE', 'identifier', 'café', '"🚀"', "'世界'", "'it''s'",
    '0', '.25', '1.', '2e+10', '$1', '?', '=', '<>', '||', '+', '(', ')', ',', ';',
    ' ', '\t', '\r', '\n', '\r\n', '\u00a0', '\u2028', '-- comment 🚀\n',
    '/* block\r\ncomment */', '@', '1e+', '"unterminated',
  ];
  const random = randomSource(0xc182);
  for (let round = 0; round < 600; round += 1) {
    const length = 1 + Math.floor(random() * 32);
    let source = '';
    for (let index = 0; index < length; index += 1) {
      source += pieces[Math.floor(random() * pieces.length)];
    }
    directed.push(source);
  }
  for (const source of directed) {
    assert.deepEqual(lexOutcome(SqlLexer, source), lexOutcome(LegacySqlLexer, source), JSON.stringify(source));
  }

  const lexer = new SqlLexer('🚀\r\né\n');
  assert.equal(lexer.peek(), '🚀');
  assert.equal(lexer.peek(1), '\r');
  lexer.advance();
  assert.deepEqual(lexer.position(), { line: 1, col: 2, offset: 2 });
  lexer.advance();
  assert.deepEqual(lexer.position(), { line: 2, col: 1, offset: 4 });
  lexer.advance();
  assert.deepEqual(lexer.position(), { line: 2, col: 2, offset: 5 });
  lexer.advance();
  assert.deepEqual(lexer.position(), { line: 3, col: 1, offset: 6 });
  lexer.advance();
  assert.deepEqual(lexer.position(), { line: 3, col: 1, offset: 6 });
});

/** @param {unknown} value @param {string} fallback */
function legacyIdentity(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new TypeError('tenant and client identities must be strings or numbers');
  }
  const result = String(value);
  if (result.length > 256 || /[\u0000-\u001f\u007f]/.test(result)) {
    throw new RangeError('tenant and client identities must be at most 256 characters without controls');
  }
  return result;
}

/** @param {boolean} allowed @param {object} [details] */
function legacyDecision(allowed, details = {}) {
  const retryAfterMs = allowed ? 0 : details.retryAfterMs ?? null;
  return Object.freeze({
    allowed,
    code: allowed ? null : details.code ?? 'GOVERNANCE_REJECTED',
    reason: allowed ? null : details.reason ?? details.code ?? 'GOVERNANCE_REJECTED',
    retryAfterMs,
    retryAfterSeconds: allowed ? 0 : retryAfterMs === null ? null : Math.max(1, Math.ceil(retryAfterMs / 1000)),
    limit: details.limit ?? null,
    remaining: details.remaining ?? null,
    usage: details.usage ?? null,
    resource: details.resource ?? null,
    scope: details.scope ?? null,
    resetAt: details.resetAt ?? null,
  });
}

class LegacyRateLimiter extends RateLimiter {
  consumeWithDetails(context = {}, cost) {
    if (typeof context === 'string' || typeof context === 'number') context = { tenant: context, cost };
    if (context === null || typeof context !== 'object' || Array.isArray(context)) {
      throw new TypeError('rate limit context must be an object');
    }
    const tenant = legacyIdentity(context.tenantId ?? context.tenant, 'default');
    const client = legacyIdentity(context.clientId ?? context.client, 'default');
    const amount = cost ?? context.cost ?? 1;
    const checks = [];
    if (this.tokenOptions !== null) {
      checks.push(['tenant:token', this._tenantBuckets, tenant, null]);
      checks.push(['client:token', this._clientBuckets, JSON.stringify([tenant, client]), null]);
    }
    if (this.windowOptions !== null) {
      checks.push(['tenant:window', this._tenantWindows, tenant, null]);
      checks.push(['client:window', this._clientWindows, JSON.stringify([tenant, client]), null]);
    }
    const admitted = [];
    for (const [scope, limiter, key] of checks) {
      let result;
      let admittedLimiter = null;
      if (limiter instanceof SlidingWindowRateLimiter) {
        const scoped = limiter.consumeWithDetails(key, amount);
        result = scoped.allowed ? scoped : legacyDecision(false, { ...scoped, scope });
        admittedLimiter = limiter;
      } else {
        const bucket = this._bucket(limiter, key);
        if (bucket === null) {
          result = legacyDecision(false, {
            code: 'RATE_LIMITED', reason: 'rate_limit_tracking_capacity', scope,
            retryAfterMs: 1000,
          });
        } else {
          const scoped = bucket.consumeWithDetails(amount);
          result = scoped.allowed ? scoped : legacyDecision(false, { ...scoped, scope });
          admittedLimiter = bucket;
        }
      }
      if (!result.allowed) {
        for (let index = admitted.length - 1; index >= 0; index -= 1) {
          const [previousLimiter, previousKey] = admitted[index];
          if (previousLimiter instanceof SlidingWindowRateLimiter) previousLimiter._rollback(previousKey, amount);
          else previousLimiter._rollback(amount);
        }
        this._rejected += 1;
        return result;
      }
      admitted.push([admittedLimiter, key]);
    }
    this._admitted += 1;
    return legacyDecision(true, { scope: 'tenant+client' });
  }
}

/** @param {() => number} clock */
function limiterOptions(clock) {
  return [
    { tokenBucket: { capacity: 7, refillRatePerSecond: 0.1 }, clock },
    { slidingWindow: { limit: 7, windowMs: 100 }, clock },
    {
      tokenBucket: { capacity: 9, refillRatePerSecond: 0.1 },
      slidingWindow: { limit: 9, windowMs: 100 }, clock,
    },
    {
      tokenBucket: { capacity: 2, refillRatePerSecond: 0 },
      slidingWindow: { limit: 2, windowMs: 50 }, maxBuckets: 1, clock,
    },
    { tokenBucket: false, slidingWindow: false, clock },
  ];
}

/** @param {RateLimiter} limiter @param {any} context */
function limiterOutcome(limiter, context) {
  try {
    return { decision: limiter.consumeWithDetails(context) };
  } catch (error) {
    return { error: { name: error.name, message: error.message } };
  }
}

test('RateLimiter decisions, identities, counters, and rollback match the allocating implementation', () => {
  const random = randomSource(0xc183);
  const identities = [undefined, null, '', 0, -0, 1, '1', 'default', 'a', '"', '\\', '世界', 'a,b'];
  for (const options of limiterOptions(() => 0)) {
    let now = 0;
    const clock = () => now;
    const current = new RateLimiter({ ...options, clock });
    const legacy = new LegacyRateLimiter({ ...options, clock });
    for (let round = 0; round < 800; round += 1) {
      if (random() < 0.16) now += Math.floor(random() * 160);
      const context = {
        tenant: identities[Math.floor(random() * identities.length)],
        clientId: identities[Math.floor(random() * identities.length)],
        cost: 1 + Math.floor(random() * 10),
      };
      if (round % 97 === 0) context.cost = -1;
      if (round % 131 === 0) context.tenant = { invalid: true };
      assert.deepEqual(limiterOutcome(current, context), limiterOutcome(legacy, context));
      assert.deepEqual(current.stats(), legacy.stats());
    }
  }

  let now = 0;
  const rollbackOptions = {
    tokenBucket: { capacity: 100, refillRatePerSecond: 0 },
    slidingWindow: { limit: 1, windowMs: 1000 }, clock: () => now,
  };
  for (const Limiter of [RateLimiter, LegacyRateLimiter]) {
    const limiter = new Limiter(rollbackOptions);
    assert.equal(limiter.allow({ tenant: 'a', client: 'one' }), true);
    assert.equal(limiter.allow({ tenant: 'a', client: 'two' }), false);
    assert.equal(limiter._tenantBuckets.get('a').stats().consumed, 1);
    assert.equal(limiter._clientBuckets.get(JSON.stringify(['a', 'two'])).stats().consumed, 0);
    now += 1000;
    assert.equal(limiter.allow({ tenant: 'a', client: 'two' }), true);
  }
});

const LATENCY_BUCKETS_SECONDS = Object.freeze([
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
]);

/** @param {number} duration */
function legacyBucket(duration) {
  const bucket = LATENCY_BUCKETS_SECONDS.findIndex((bound) => duration <= bound);
  return bucket === -1 ? LATENCY_BUCKETS_SECONDS.length : bucket;
}

/** @param {HTTPServer} server @param {string} method @param {string} route
 * @param {number} status @param {number} durationSeconds */
function legacyRecord(server, method, route, status, durationSeconds) {
  server._requestCount += 1;
  if (status >= 500) server._errorCount += 1;
  const labels = { method, route, status };
  const key = JSON.stringify(labels);
  server._requestCounts.set(key, (server._requestCounts.get(key) ?? 0) + 1);
  server._latencySumSeconds += durationSeconds;
  server._latencyMaxSeconds = Math.max(server._latencyMaxSeconds, durationSeconds);
  server._latencyBuckets[legacyBucket(durationSeconds)] += 1;
}

test('HTTP accounting uses exact binary-search buckets and preserves JSON/Prometheus labels', () => {
  const server = new HTTPServer(null);
  const random = randomSource(0xc184);
  const expectedBuckets = Array(LATENCY_BUCKETS_SECONDS.length + 1).fill(0);
  const expectedCounts = new Map();
  const methods = ['GET', 'POST', 'CUSTOM', '"\\\n世界'];
  const routes = ['/healthz', '/api/v1/kv/:key', '/metrics', '/"\\\n世界'];
  const durations = [
    Number.NEGATIVE_INFINITY, -1, 0, Number.MIN_VALUE, Number.NaN, Number.POSITIVE_INFINITY,
    ...LATENCY_BUCKETS_SECONDS.flatMap((bound) => [bound, bound - Number.EPSILON, bound + Number.EPSILON]),
  ];
  for (let round = 0; round < 6000; round += 1) {
    const method = methods[Math.floor(random() * methods.length)];
    const route = routes[Math.floor(random() * routes.length)];
    const status = [200, 404, 429, 500][Math.floor(random() * 4)];
    const duration = round < durations.length
      ? durations[round]
      : random() < 0.1 ? LATENCY_BUCKETS_SECONDS[Math.floor(random() * LATENCY_BUCKETS_SECONDS.length)]
        : random() * 15;
    server._recordRequest(method, route, status, duration);
    expectedBuckets[legacyBucket(duration)] += 1;
    const key = JSON.stringify({ method, route, status });
    expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1);
  }
  assert.deepEqual(server._latencyBuckets, expectedBuckets);
  assert.deepEqual(server._requestCounts, expectedCounts);
  const stats = server.stats().http;
  assert.equal(stats.requestsTotal, 6000);
  assert.equal(stats.errorsTotal, [...expectedCounts].reduce((total, [key, count]) => (
    total + (JSON.parse(key).status >= 500 ? count : 0)
  ), 0));
  assert.deepEqual(stats.latencyMs.buckets.map((bucket) => bucket.count), expectedBuckets);
  const exposition = server.prometheus();
  for (const [key, count] of expectedCounts) {
    const { method, route, status } = JSON.parse(key);
    const escape = (value) => String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
    assert.ok(exposition.includes(`aegis_http_requests_total{method="${escape(method)}",route="${escape(route)}",status="${escape(status)}"} ${count}`));
  }
});

test('cycle 18 deterministic microbenchmark diagnostics', (t) => {
  const fragments = [
    'SELECT', 'identifier', '"🚀"', "'世界'", '42', '$1', '=', '+', '(', ')', ',',
    ' ', '\n', '-- comment\n', '/* comment */', 'FROM', 'WHERE',
  ];
  let source = '';
  for (let index = 0; index < 1500; index += 1) source += `${fragments[index % fragments.length]} `;
  const legacyLexerTimes = [];
  const currentLexerTimes = [];
  for (let round = 0; round < 9; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 12; run += 1) new LegacySqlLexer(source).tokenize();
    legacyLexerTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 12; run += 1) new SqlLexer(source).tokenize();
    currentLexerTimes.push(performance.now() - started);
  }

  const clock = () => 0;
  const options = {
    tokenBucket: { capacity: 1_000_000, refillRatePerSecond: 0 },
    slidingWindow: { limit: 1_000_000, windowMs: 1000 }, clock,
  };
  const legacyLimiter = new LegacyRateLimiter(options);
  const currentLimiter = new RateLimiter(options);
  const context = { tenant: 'tenant-世界', client: 'client-"-\\' };
  const legacyLimiterTimes = [];
  const currentLimiterTimes = [];
  for (let round = 0; round < 9; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 6000; run += 1) legacyLimiter.consumeWithDetails(context);
    legacyLimiterTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 6000; run += 1) currentLimiter.consumeWithDetails(context);
    currentLimiterTimes.push(performance.now() - started);
    legacyLimiter.reset();
    currentLimiter.reset();
  }

  const legacyHTTP = new HTTPServer(null);
  const currentHTTP = new HTTPServer(null);
  const legacyHTTPTimes = [];
  const currentHTTPTimes = [];
  for (let round = 0; round < 9; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 50_000; run += 1) legacyRecord(legacyHTTP, 'GET', '/healthz', 200, (run % 1200) / 100);
    legacyHTTPTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 50_000; run += 1) currentHTTP._recordRequest('GET', '/healthz', 200, (run % 1200) / 100);
    currentHTTPTimes.push(performance.now() - started);
  }

  t.diagnostic(`12 tokenizations of a 1,500-fragment SQL document, legacy / direct-codepoint: ${median(legacyLexerTimes).toFixed(3)} / ${median(currentLexerTimes).toFixed(3)} ms`);
  t.diagnostic(`6,000 combined tenant/client admissions, allocating / shared-checks: ${median(legacyLimiterTimes).toFixed(3)} / ${median(currentLimiterTimes).toFixed(3)} ms`);
  t.diagnostic(`50,000 HTTP request records, linear / binary buckets: ${median(legacyHTTPTimes).toFixed(3)} / ${median(currentHTTPTimes).toFixed(3)} ms`);
});
