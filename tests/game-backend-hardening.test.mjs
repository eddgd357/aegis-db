import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GameService } from '../examples/game-backend/game-service.mjs';
import { startGameServer } from '../examples/game-backend/server.mjs';
import { RBAC } from '../src/security/rbac.mjs';

const FAST_SCRYPT = { N: 1024, r: 8, p: 1 };
const TOKEN_SECRET = Buffer.alloc(32, 0x47);

/** @param {import('node:test').TestContext} t @param {object} [options] */
async function serviceFixture(t, options = {}) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-game-hardening-'));
  const services = new Set();
  t.after(async () => {
    for (const service of services) await service.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    async open(extra = {}) {
      const service = await GameService.open(directory, {
        syncOnWrite: false,
        ...options,
        ...extra,
      });
      services.add(service);
      return service;
    },
  };
}

/** @param {GameService} service @param {string[]} ids */
async function balances(service, ids) {
  return Promise.all(ids.map(async (id) => {
    const player = await service.getPlayer(id);
    return {
      gold: player.gold,
      inventory: player.inventory,
      revision: player.revision,
      updatedAtMs: player.updatedAtMs,
    };
  }));
}

/** @param {string} base @param {string} method @param {string} path @param {unknown} [body] @param {Record<string, string>} [headers] */
async function request(base, method, path, body, headers = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text.length === 0 ? null : JSON.parse(text),
  };
}

test('two-way swaps transfer both offers atomically and roll back either insufficient balance', async (t) => {
  const fixture = await serviceFixture(t, { now: () => 1000 });
  const game = await fixture.open();
  await game.createPlayer('alice', { gold: 100, inventory: { sword: 2, potion: 1 } });
  await game.createPlayer('bob', { gold: 40, inventory: { gem: 2 } });

  const result = await game.swap(
    'alice',
    'bob',
    { gold: 30, items: { sword: 1 } },
    { gold: 10, items: [{ itemId: 'gem', quantity: 1 }] },
  );
  assert.equal(result.replayed, false);
  assert.ok(result.sequence > 0);
  assert.deepEqual(result.fromOffer, { gold: 30, items: { sword: 1 } });
  assert.deepEqual(result.toOffer, { gold: 10, items: { gem: 1 } });
  assert.equal(result.from.gold, 80);
  assert.deepEqual(result.from.inventory, { gem: 1, potion: 1, sword: 1 });
  assert.equal(result.to.gold, 60);
  assert.deepEqual(result.to.inventory, { gem: 1, sword: 1 });
  assert.equal(result.from.revision, 2);
  assert.equal(result.to.revision, 2);

  const before = await balances(game, ['alice', 'bob']);
  await assert.rejects(
    game.swap('alice', 'bob', { gold: 81 }, { gold: 1 }, { idempotencyKey: 'failed-swap' }),
    (error) => error.code === 'INSUFFICIENT_GOLD',
  );
  await assert.rejects(
    game.swap('alice', 'bob', { gold: 1 }, { items: { gem: 2 } }),
    (error) => error.code === 'INSUFFICIENT_ITEMS',
  );
  assert.deepEqual(await balances(game, ['alice', 'bob']), before);

  const corrected = await game.swap(
    'alice', 'bob', { gold: 1 }, { gold: 1 }, { idempotencyKey: 'failed-swap' },
  );
  assert.equal(corrected.replayed, false);
  await assert.rejects(game.swap('alice', 'alice', { gold: 1 }, { gold: 1 }), /cannot trade with themselves/u);
});

test('concurrent bidirectional swaps conserve gold and every item without partial commits', async (t) => {
  const fixture = await serviceFixture(t, { now: () => 2000 });
  const game = await fixture.open();
  await game.createPlayer('alice', {
    gold: 1000,
    inventory: { sword: 40, gem: 40, potion: 40 },
  });
  await game.createPlayer('bob', {
    gold: 1000,
    inventory: { sword: 40, gem: 40, potion: 40 },
  });

  const attempts = Array.from({ length: 40 }, (_, index) => index % 2 === 0
    ? game.swap(
      'alice', 'bob',
      { gold: 3, items: { sword: 1, gem: 1 } },
      { gold: 1, items: { potion: 1 } },
    )
    : game.swap(
      'bob', 'alice',
      { gold: 3, items: { sword: 1, gem: 1 } },
      { gold: 1, items: { potion: 1 } },
    ));
  const results = await Promise.all(attempts);
  assert.equal(new Set(results.map((result) => result.sequence)).size, 40);
  const [alice, bob] = await balances(game, ['alice', 'bob']);
  assert.equal(alice.gold + bob.gold, 2000);
  for (const [itemId, total] of [['sword', 80], ['gem', 80], ['potion', 80]]) {
    assert.equal((alice.inventory[itemId] ?? 0) + (bob.inventory[itemId] ?? 0), total);
  }
  assert.equal(alice.gold, 1000);
  assert.equal(bob.gold, 1000);
  assert.deepEqual(alice.inventory, { gem: 40, potion: 40, sword: 40 });
  assert.deepEqual(bob.inventory, { gem: 40, potion: 40, sword: 40 });
});

test('concurrent idempotent retries execute once, return the original result, and reject payload reuse', async (t) => {
  const fixture = await serviceFixture(t, { now: () => 3000 });
  const game = await fixture.open();
  await game.createPlayer('alice', { gold: 100, inventory: { potion: 3 } });
  await game.createPlayer('bob', { gold: 20 });
  const transfer = { gold: 12, items: { potion: 1 } };

  const results = await Promise.all(Array.from({ length: 12 }, () => (
    game.trade('alice', 'bob', transfer, { idempotencyKey: 'retry-once' })
  )));
  assert.equal(results.filter((result) => !result.replayed).length, 1);
  assert.equal(new Set(results.map((result) => result.sequence)).size, 1);
  for (const result of results) {
    assert.equal(result.from.gold, 88);
    assert.equal(result.to.gold, 32);
    assert.deepEqual(result.from.inventory, { potion: 2 });
    assert.deepEqual(result.to.inventory, { potion: 1 });
  }
  assert.equal((await game.getPlayer('alice')).gold, 88);
  assert.equal((await game.getPlayer('bob')).gold, 32);

  await game.trade('alice', 'bob', { gold: 1 });
  const replay = await game.trade('alice', 'bob', transfer, 'retry-once');
  assert.equal(replay.replayed, true);
  assert.equal(replay.from.gold, 88);
  assert.equal(replay.sequence, results[0].sequence);
  const beforeConflict = await balances(game, ['alice', 'bob']);
  await assert.rejects(
    game.trade('alice', 'bob', { gold: 13 }, { idempotencyKey: 'retry-once' }),
    (error) => error.code === 'IDEMPOTENCY_CONFLICT' && error.status === 409,
  );
  await assert.rejects(
    game.swap('alice', 'bob', transfer, { gold: 1 }, { idempotencyKey: 'retry-once' }),
    (error) => error.code === 'IDEMPOTENCY_CONFLICT',
  );
  assert.deepEqual(await balances(game, ['alice', 'bob']), beforeConflict);
});

test('idempotency records survive reopen with their original sequence and no double charge', async (t) => {
  const fixture = await serviceFixture(t, { now: () => 4000 });
  let game = await fixture.open();
  await game.createPlayer('alice', { gold: 50, inventory: { relic: 1 } });
  await game.createPlayer('bob', { gold: 2 });
  const original = await game.swap(
    'alice', 'bob', { gold: 5, items: { relic: 1 } }, { gold: 2 }, { idempotencyKey: 'durable-swap' },
  );
  await game.close();

  game = await fixture.open();
  const replay = await game.swap(
    'alice', 'bob', { items: [{ itemId: 'relic', quantity: 1 }], gold: 5 }, { gold: 2 },
    { idempotencyKey: 'durable-swap' },
  );
  assert.equal(replay.replayed, true);
  assert.equal(replay.sequence, original.sequence);
  assert.deepEqual(replay.from, original.from);
  assert.deepEqual(replay.to, original.to);
  assert.deepEqual(await balances(game, ['alice', 'bob']), [
    { gold: 47, inventory: {}, revision: 2, updatedAtMs: 4000 },
    { gold: 5, inventory: { relic: 1 }, revision: 2, updatedAtMs: 4000 },
  ]);
});

test('HTTP trades and swaps honor idempotency headers and return 409 on payload mismatch', async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-game-idempotency-http-'));
  const demo = await startGameServer({
    directory,
    port: 0,
    service: { syncOnWrite: false, now: () => 5000 },
  });
  t.after(async () => {
    await demo.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  await demo.service.createPlayer('alice', { gold: 100, inventory: { sword: 1 } });
  await demo.service.createPlayer('bob', { gold: 50, inventory: { gem: 1 } });
  const payload = {
    from: 'alice',
    to: 'bob',
    offerA: { gold: 10, items: { sword: 1 } },
    offerB: { gold: 4, items: { gem: 1 } },
  };

  const original = await request(demo.server.url, 'POST', '/api/trades/swap', payload, {
    'Idempotency-Key': 'http-swap',
  });
  assert.equal(original.status, 200);
  assert.equal(original.body.swap.replayed, false);
  const replay = await request(demo.server.url, 'POST', '/api/trades/swap', payload, {
    'Idempotency-Key': 'http-swap',
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.swap.replayed, true);
  assert.equal(replay.body.swap.sequence, original.body.swap.sequence);
  const conflict = await request(demo.server.url, 'POST', '/api/trades/swap', {
    ...payload,
    offerA: { gold: 11, items: { sword: 1 } },
  }, { 'Idempotency-Key': 'http-swap' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await demo.service.getPlayer('alice')).gold, 94);
  assert.deepEqual((await demo.service.getPlayer('alice')).inventory, { gem: 1 });
  assert.equal((await demo.service.getPlayer('bob')).gold, 56);
  assert.deepEqual((await demo.service.getPlayer('bob')).inventory, { sword: 1 });

  const oneWay = { from: 'alice', to: 'bob', gold: 1 };
  const headers = { 'Idempotency-Key': 'http-one-way' };
  assert.equal((await request(demo.server.url, 'POST', '/api/trades', oneWay, headers)).status, 200);
  const oneWayReplay = await request(demo.server.url, 'POST', '/api/trades', oneWay, headers);
  assert.equal(oneWayReplay.body.trade.replayed, true);
  assert.equal((await demo.service.getPlayer('alice')).gold, 93);
});

test('heartbeat TTL auto-offlines silent players, refreshes active players, and leaves no timers', async (t) => {
  let now = 10_000;
  const fixture = await serviceFixture(t, { now: () => now, onlineTtlMs: 100 });
  const game = await fixture.open();
  await game.createPlayer('alice');
  await game.createPlayer('bob');
  await game.connect('alice', { latencyMs: 10 });
  await game.connect('bob', { latencyMs: 20 });

  now += 50;
  const active = await game.heartbeat('alice', { latencyMs: 11 });
  assert.equal(active.lastSeenMs, now);
  now += 49;
  assert.deepEqual((await game.sweepExpiredOnline()).expired, []);
  assert.equal(game.onlinePlayers, 2);
  now += 1;
  const expired = await game.sweepExpiredOnline();
  assert.deepEqual(expired.expired, ['bob']);
  assert.equal(expired.onlinePlayers, 1);
  assert.equal(expired.churnTotal, 1);
  assert.equal(game.churnTotal, 1);
  assert.deepEqual((await game.sweepExpiredOnline()).expired, []);

  now += 50;
  const telemetry = await game.getTelemetry();
  assert.equal(telemetry.onlinePlayers, 0);
  assert.equal(telemetry.churnTotal, 2);
  assert.equal(game.onlinePlayers, 0);
  assert.equal(game.churnTotal, 2);
  await game.close();
  assert.equal(game.onlinePlayers, 0);
  assert.throws(() => game.sweepExpiredOnline(), (error) => error.code === 'SERVICE_CLOSED');
  assert.equal(process.getActiveResourcesInfo().includes('Timeout'), false);
});

test('friend and guild state rebuilds from the WAL mirror when the graph file is missing', async (t) => {
  const fixture = await serviceFixture(t, {
    syncOnWrite: true,
    lsm: { closeFlush: false, backgroundFlush: false, backgroundCompaction: false },
  });
  let game = await fixture.open();
  await game.createPlayer('alice');
  await game.createPlayer('bob');
  await game.addFriend('alice', 'bob');
  await game.createGuild('dragons', { name: 'Dragon Riders' });
  await game.joinGuild('dragons', 'alice');
  const mirrored = await game.engine.store.get('game:social:snapshot');
  assert.ok(mirrored !== null);
  assert.equal(JSON.parse(mirrored.toString('utf8')).version, 1);
  await game.close();
  await fs.rm(join(fixture.directory, 'graph.agpg'), { force: true });

  game = await fixture.open();
  assert.deepEqual(await game.getFriends('alice'), ['bob']);
  assert.deepEqual(await game.getFriends('bob'), ['alice']);
  assert.deepEqual((await game.requireGuild('dragons')).members, ['alice']);
  const graph = await fs.stat(join(fixture.directory, 'graph.agpg'));
  assert.ok(graph.size > 0);
});

test('optional RBAC enforces 401, 403, and scoped 200 responses on game routes', async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-game-auth-'));
  const rbac = new RBAC({ tokenSecret: TOKEN_SECRET, scrypt: FAST_SCRYPT });
  for (const [username, permission] of [
    ['reader', 'game:read'],
    ['writer', 'game:write'],
    ['trader', 'game:trade'],
  ]) {
    await rbac.createUser(username, `${username}-password`, [], { permissions: [permission] });
  }
  const tokens = Object.fromEntries(await Promise.all(['reader', 'writer', 'trader'].map(async (username) => [
    username,
    await rbac.authenticate(username, `${username}-password`),
  ])));
  const demo = await startGameServer({
    directory,
    port: 0,
    service: { syncOnWrite: false, rbac, now: () => 6000 },
    server: { auth: { rbac } },
  });
  t.after(async () => {
    await demo.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  await demo.service.createPlayer('alice', { gold: 10 });
  await demo.service.createPlayer('bob');
  const base = demo.server.url;
  const auth = (token) => ({ authorization: `Bearer ${token}` });

  assert.equal((await request(base, 'GET', '/healthz')).status, 200);
  const missing = await request(base, 'GET', '/api/players/alice');
  assert.equal(missing.status, 401);
  assert.equal(missing.body.code, 'UNAUTHORIZED');
  assert.match(missing.headers.get('www-authenticate'), /^Bearer/u);
  assert.equal((await request(base, 'GET', '/api/players/alice', undefined, auth('bad.token.value'))).status, 401);
  assert.equal((await request(base, 'GET', '/api/players/alice', undefined, auth(tokens.reader))).status, 200);
  assert.equal((await request(base, 'GET', '/api/players/alice', undefined, auth(tokens.writer))).status, 403);
  assert.equal((await request(base, 'POST', '/api/players/alice/score', { score: 10 }, auth(tokens.reader))).status, 403);
  assert.equal((await request(base, 'POST', '/api/players/alice/score', { score: 10 }, auth(tokens.writer))).status, 200);
  assert.equal((await request(base, 'POST', '/api/trades', { from: 'alice', to: 'bob', gold: 1 }, auth(tokens.writer))).status, 403);
  assert.equal((await request(base, 'POST', '/api/trades', { from: 'alice', to: 'bob', gold: 1 }, auth(tokens.trader))).status, 200);
  assert.equal((await request(base, 'GET', '/api/leaderboard', undefined, auth(tokens.trader))).status, 403);
  assert.equal((await request(base, 'GET', '/api/leaderboard', undefined, auth(tokens.reader))).status, 200);
});
