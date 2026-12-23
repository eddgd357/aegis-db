import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  createFullBackup,
  createIncrementalBackup,
  restoreBackup,
  verifyBackup,
} from '../src/ops/backup.mjs';
import {
  SlidingWindowRateLimiter,
  SlowQueryLog,
  sanitizeQuery,
} from '../src/server/governance.mjs';
import { crc32c } from '../src/storage/crc32.mjs';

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

function decision(allowed, details = {}) {
  const retryAfterMs = allowed ? 0 : details.retryAfterMs ?? null;
  return {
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
  };
}

/** @param {Map<string, Array<{ time: number, cost: number }>>} windows */
function referenceConsume(windows, limit, windowMs, key, cost, now) {
  if (cost > limit) {
    return decision(false, {
      code: 'RATE_LIMITED', reason: 'window_cost_exceeds_limit', limit,
      remaining: limit, usage: 0, scope: 'sliding-window', retryAfterMs: null,
    });
  }
  const events = (windows.get(key) ?? []).filter((event) => event.time > now - windowMs);
  const current = events.reduce((total, event) => total + event.cost, 0);
  if (current + cost <= limit) {
    events.push({ time: now, cost });
    windows.set(key, events);
    const remaining = limit - current - cost;
    return decision(true, {
      limit, remaining, usage: current + cost, scope: 'sliding-window',
      resetAt: remaining === 0 && events.length > 0 ? events[0].time + windowMs : now + windowMs,
    });
  }
  if (events.length > 0) windows.set(key, events);
  let freed = 0;
  const needed = current + cost - limit;
  let availableAt = now + windowMs;
  for (const event of events) {
    freed += event.cost;
    if (freed >= needed) {
      availableAt = event.time + windowMs;
      break;
    }
  }
  const retryAfterMs = Math.max(1, Math.ceil(availableAt - now));
  return decision(false, {
    code: 'RATE_LIMITED', reason: 'sliding_window_full', limit,
    remaining: Math.max(0, limit - current), usage: current, scope: 'sliding-window',
    retryAfterMs, resetAt: now + retryAfterMs,
  });
}

test('incremental sliding-window totals match an independent weighted-event model', () => {
  const random = randomSource(0xc6a11);
  const limit = 23;
  const windowMs = 97;
  let now = 0;
  const limiter = new SlidingWindowRateLimiter({ limit, windowMs, maxKeys: 20, clock: () => now });
  const windows = new Map();
  let consumed = 0;
  let rejected = 0;

  for (let operation = 0; operation < 1500; operation += 1) {
    const key = `tenant-${Math.floor(random() * 4)}`;
    const cost = operation % 37 === 0 ? limit + 1 : Math.floor(random() * 8) + 1;
    const expected = referenceConsume(windows, limit, windowMs, key, cost, now);
    const actual = limiter.consumeWithDetails(key, cost);
    assert.deepEqual(actual, expected, `operation ${operation}, now=${now}, key=${key}, cost=${cost}`);
    if (expected.allowed) consumed += cost;
    else rejected += 1;
    for (const [stateKey, state] of limiter._windows) {
      const active = state.events.slice(state.start).reduce((total, event) => total + event.cost, 0);
      assert.equal(state.current, active, `cached total for ${stateKey} at operation ${operation}`);
    }
    now += Math.floor(random() * 13);
  }

  for (const [key, events] of windows) {
    windows.set(key, events.filter((event) => event.time > now - windowMs));
  }
  assert.deepEqual(limiter.stats(), {
    limit,
    windowMs,
    trackedKeys: [...windows.values()].filter((events) => events.length > 0).length,
    consumed,
    rejected,
  });

  const bounded = new SlidingWindowRateLimiter({ limit: 2, windowMs: 10, maxKeys: 2, clock: () => now });
  assert.equal(bounded.allow('a', 2), true);
  assert.equal(bounded.allow('b', 1), true);
  assert.equal(bounded.allow('c'), false);
  now += 11;
  assert.equal(bounded.allow('c', 2), true, 'capacity pruning expires old weighted events');
  assert.deepEqual([...bounded._windows.keys()], ['c']);
});

test('slow-query recording reuses one canonical sanitization without changing redaction or ownership', () => {
  const secret = 'never-log-this-value';
  const query = `SELECT '${secret.repeat(8)}', password=${secret}, token=abcdefghij.klmnopqrst.uvwxyz12 `
    + `FROM users WHERE name = '${'x'.repeat(200)}' AND ${'z'.repeat(300)}`;
  const log = new SlowQueryLog({ capacity: 3, thresholdMs: 0, maxQueryLength: 180, clock: () => 1000 });
  const entry = log.record({
    queryText: query,
    duration: 12.5,
    principal: { username: 'alice', token: secret },
    engine: '',
    tags: {
      password: secret,
      'API-Key': secret,
      session_id: secret,
      shard: 'west',
      nullable: null,
      enabled: true,
      attempt: 2,
      omitted: undefined,
    },
  });
  const expected = sanitizeQuery(query, { maxLength: 180 });
  assert.equal(entry.query, expected);
  assert.equal(entry.queryText, expected);
  assert.equal(entry.query.length, 180);
  assert.equal(entry.query.endsWith('…'), true);
  assert.equal(entry.engine, 'unknown');
  assert.equal(entry.principal, 'alice');
  assert.deepEqual(entry.tags, {
    password: '[REDACTED]',
    'API-Key': '[REDACTED]',
    session_id: '[REDACTED]',
    shard: 'west',
    nullable: null,
    enabled: true,
    attempt: 2,
  });
  assert.doesNotMatch(JSON.stringify(entry), new RegExp(secret));
  assert.equal(Object.isFrozen(entry), true);
  assert.equal(Object.isFrozen(entry.tags), true);

  const repeated = log.record({ query, durationMs: 1, principal: 'bob', engine: 'sql', tags: { token: secret } });
  assert.equal(repeated.query, expected);
  assert.equal(repeated.queryText, repeated.query);
  assert.equal(repeated.tags.token, '[REDACTED]');
  assert.throws(() => log.record({ query, durationMs: -1 }), RangeError);
});

/** @param {Uint8Array} bytes */
function independentChecksums(bytes) {
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    crc32c: crc32c(bytes).toString(16).padStart(8, '0'),
  };
}

/** @param {string} root */
function checkpointStore(root) {
  return {
    dir: join(root, 'source'),
    lastSequence: 7,
    versions: { logNumber: 1, nextFileNumber: 3 },
    wal: { async sync() {} },
    async _enqueueWrite(operation) { return operation(); },
    async checkpoint(destination) {
      await fs.cp(this.dir, destination, { recursive: true });
      return { sequence: this.lastSequence, logNumber: 1, nextFileNumber: 3 };
    },
  };
}

/** @param {string} directory @param {Record<string, any>} entry */
async function assertBackupEntry(directory, entry) {
  const archive = await fs.readFile(join(directory, ...entry.archive.split('/')));
  assert.equal(archive.length, entry.storedSize);
  assert.equal(entry.bytes, entry.mode === 'replace' ? entry.size : entry.size - entry.offset);
  assert.equal(entry.sha256, independentChecksums(archive).sha256);
  assert.equal(entry.crc32c, independentChecksums(archive).crc32c);
  assert.equal(entry.storedSha256, entry.sha256);
  assert.equal(entry.storedCrc32c, entry.crc32c);
}

test('full and incremental backups preserve independent payload, whole-file, and stored checksums', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'aegis-perf-c6-backup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = checkpointStore(root);
  await fs.mkdir(store.dir, { recursive: true });
  const wal = Buffer.alloc(32 * 1024);
  for (let index = 0; index < wal.length; index += 1) wal[index] = index * 17;
  const originalTable = Buffer.from('original immutable table payload'.repeat(100));
  await fs.writeFile(join(store.dir, '000001.wal'), wal);
  await fs.writeFile(join(store.dir, '000002.sst'), originalTable);
  await fs.writeFile(join(store.dir, 'CURRENT'), 'MANIFEST-000001\n');

  const full = await createFullBackup(store, null, join(root, 'full'));
  assert.equal(full.files.length, 3);
  for (const entry of full.files) {
    assert.equal(entry.mode, 'replace');
    await assertBackupEntry(full.directory, entry);
    const source = await fs.readFile(join(store.dir, ...entry.path.slice('lsm/'.length).split('/')));
    assert.equal(entry.fileSha256, independentChecksums(source).sha256);
    assert.equal(entry.fileCrc32c, independentChecksums(source).crc32c);
    assert.deepEqual(await fs.readFile(join(full.directory, ...entry.archive.split('/'))), source);
  }
  assert.equal((await verifyBackup(full.directory)).valid, true);

  const suffix = Buffer.from('durable appended suffix'.repeat(100));
  const replacement = Buffer.from('replacement table bytes'.repeat(200));
  await fs.appendFile(join(store.dir, '000001.wal'), suffix);
  await fs.writeFile(join(store.dir, '000002.sst'), replacement);
  const incremental = await createIncrementalBackup(
    store,
    null,
    full.directory,
    join(root, 'incremental'),
  );
  assert.deepEqual(incremental.files.map((entry) => [entry.path, entry.mode]), [
    ['lsm/000001.wal', 'append'],
    ['lsm/000002.sst', 'replace'],
  ]);
  for (const entry of incremental.files) {
    await assertBackupEntry(incremental.directory, entry);
    const source = await fs.readFile(join(store.dir, ...entry.path.slice('lsm/'.length).split('/')));
    const payload = source.subarray(entry.offset);
    assert.equal(entry.sha256, independentChecksums(payload).sha256);
    assert.equal(entry.crc32c, independentChecksums(payload).crc32c);
    assert.equal(entry.fileSha256, independentChecksums(source).sha256);
    assert.equal(entry.fileCrc32c, independentChecksums(source).crc32c);
  }
  assert.equal((await verifyBackup(incremental.directory)).valid, true);

  const restored = await restoreBackup(incremental.directory, join(root, 'restored'));
  for (const name of ['000001.wal', '000002.sst', 'CURRENT']) {
    assert.deepEqual(await fs.readFile(join(restored.lsmDir, name)), await fs.readFile(join(store.dir, name)));
  }
  assert.equal((await verifyBackup(full.directory)).valid, true, 'later source changes do not alter the parent');
});

/** @param {number[]} values */
function median(values) {
  return values.sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

test('Cycle 6 microbenchmark reports window admission, slow-query, and backup timings', async (t) => {
  let now = 0;
  const windowTimings = [];
  for (let round = 0; round < 3; round += 1) {
    const limiter = new SlidingWindowRateLimiter({ limit: 4000, windowMs: 100_000, clock: () => now });
    for (let index = 0; index < 4000; index += 1) assert.equal(limiter.allow('tenant'), true);
    const started = performance.now();
    for (let index = 0; index < 500; index += 1) assert.equal(limiter.allow('tenant'), false);
    windowTimings.push(performance.now() - started);
  }

  const slowTimings = [];
  for (let round = 0; round < 3; round += 1) {
    const log = new SlowQueryLog({ capacity: 1, thresholdMs: 0, clock: () => 0 });
    const started = performance.now();
    for (let index = 0; index < 1000; index += 1) {
      const entry = log.record({
        query: `SELECT '${'secret'.repeat(20)}', password=value-${index} FROM table_${index} WHERE name = '${'x'.repeat(100)}'`,
        durationMs: 1,
        principal: 'alice',
        engine: 'sql',
        tags: { shard: 'west', token: 'secret', attempt: index },
      });
      assert.equal(entry.query, entry.queryText);
    }
    slowTimings.push(performance.now() - started);
  }

  const root = await fs.mkdtemp(join(tmpdir(), 'aegis-perf-c6-profile-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = checkpointStore(root);
  await fs.mkdir(store.dir, { recursive: true });
  const payload = Buffer.alloc(8 * 1024 * 1024);
  for (let index = 0; index < payload.length; index += 1) payload[index] = index * 31;
  await fs.writeFile(join(store.dir, 'payload.bin'), payload);
  const backupTimings = [];
  for (let round = 0; round < 3; round += 1) {
    const started = performance.now();
    const full = await createFullBackup(store, null, join(root, `backup-${round}`));
    backupTimings.push(performance.now() - started);
    assert.equal(full.files[0].storedSha256, full.files[0].sha256);
  }

  t.diagnostic(`500 denied checks over 4000 events: ${median(windowTimings).toFixed(3)} ms; 1000 slow-query records: ${median(slowTimings).toFixed(3)} ms; unencrypted 8 MiB full backup: ${median(backupTimings).toFixed(3)} ms`);
});
