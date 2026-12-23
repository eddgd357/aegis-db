import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GameService, GameServiceError } from '../examples/game-backend/game-service.mjs';
import { startGameServer } from '../examples/game-backend/server.mjs';
import { runLoadSimulation } from '../examples/game-backend/load-sim.mjs';

/** @param {import('node:test').TestContext} t @param {object} [options] */
async function serviceFixture(t, options = {}) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-game-service-'));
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
      id,
      gold: player.gold,
      inventory: { ...player.inventory },
      score: player.score,
      revision: player.revision,
    };
  }));
}

/** @param {string} base @param {string} method @param {string} path @param {unknown} [body] */
async function request(base, method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text.length === 0 ? null : JSON.parse(text),
  };
}

test('player saves and trades are atomic and reject duplication attempts', async (t) => {
  const fixture = await serviceFixture(t, { now: () => 1000 });
  const game = await fixture.open();
  await game.createPlayer('alice', {
    name: 'Alice', gold: 100, inventory: { sword: 2, potion: 3 }, score: 10,
  });
  await game.createPlayer('bob', { gold: 7 });

  const traded = await game.trade('alice', 'bob', {
    gold: 30,
    items: [{ itemId: 'sword', quantity: 1 }, { itemId: 'potion', quantity: 2 }],
  });
  assert.equal(traded.from.gold, 70);
  assert.equal(traded.to.gold, 37);
  assert.deepEqual(traded.from.inventory, { potion: 1, sword: 1 });
  assert.deepEqual(traded.to.inventory, { potion: 2, sword: 1 });
  assert.ok(traded.sequence > 0);
  assert.equal((await game.getPlayer('alice')).updatedAtMs, 1000);

  const copy = await game.getPlayer('alice');
  copy.inventory.sword = 999;
  assert.equal((await game.getPlayer('alice')).inventory.sword, 1);

  const before = await balances(game, ['alice', 'bob']);
  await assert.rejects(game.trade('alice', 'bob', { gold: 71 }), (error) => {
    assert.equal(error.code, 'INSUFFICIENT_GOLD');
    return true;
  });
  await assert.rejects(game.trade('alice', 'bob', { item: 'sword', quantity: 2 }), /does not have enough sword/u);
  await assert.rejects(game.trade('alice', 'alice', { gold: 1 }), /cannot trade with themselves/u);
  await assert.rejects(game.trade('alice', 'bob', {}), /must transfer gold or at least one item/u);
  await assert.rejects(game.trade('alice', 'missing', { gold: 1 }), /Player not found/u);
  await assert.rejects(game.createPlayer('alice'), /already exists/u);
  await assert.rejects(game.createPlayer('bad', { gold: -1 }), /non-negative safe integer/u);
  assert.deepEqual(await balances(game, ['alice', 'bob']), before);
  assert.equal(await game.getPlayer('missing'), null);
  await assert.rejects(game.requirePlayer('missing'), GameServiceError);
});

test('concurrent bidirectional MVCC trades conserve gold and every item', async (t) => {
  const fixture = await serviceFixture(t, { now: () => 2000 });
  const game = await fixture.open();
  await game.createPlayer('alice', { gold: 1000, inventory: { sword: 64, gem: 20 } });
  await game.createPlayer('bob', { gold: 1000, inventory: { sword: 64 } });
  const before = await balances(game, ['alice', 'bob']);

  const attempts = Array.from({ length: 40 }, (_, index) => index % 2 === 0
    ? game.trade('alice', 'bob', { gold: 3, items: { sword: 1, gem: 1 } })
    : game.trade('bob', 'alice', { gold: 1, item: 'sword', quantity: 1 }));
  const fulfilled = await Promise.all(attempts);
  assert.equal(fulfilled.length, 40);

  const after = await balances(game, ['alice', 'bob']);
  assert.equal(after.reduce((total, player) => total + player.gold, 0), 2000);
  assert.equal(after.reduce((total, player) => total + player.inventory.sword, 0), 128);
  assert.equal(after.reduce((total, player) => total + (player.inventory.gem ?? 0), 0), 20);
  assert.equal(before.reduce((total, player) => total + player.gold, 0), 2000);
  assert.equal(after[0].gold, 1000 - 20 * 3 + 20);
  assert.equal(after[1].gold, 1000 + 20 * 3 - 20);
  assert.equal(after[0].inventory.sword, 64);
  assert.equal(after[1].inventory.sword, 64);
  assert.equal(after[0].inventory.gem ?? 0, 0);
  assert.equal(after[1].inventory.gem, 20);
  assert.equal(new Set(fulfilled.map((result) => result.sequence)).size, fulfilled.length);
});

test('failed concurrent trades never partially debit inventory or gold', async (t) => {
  const fixture = await serviceFixture(t);
  const game = await fixture.open();
  await game.createPlayer('alice', { gold: 5, inventory: { relic: 1 } });
  await game.createPlayer('bob', { gold: 5 });
  const before = await balances(game, ['alice', 'bob']);
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => (
    game.trade('alice', 'bob', { gold: 6, item: 'relic', quantity: 2 })
  )));
  assert.ok(results.every((result) => result.status === 'rejected'));
  assert.ok(results.every((result) => result.reason.code === 'INSUFFICIENT_GOLD'));
  assert.deepEqual(await balances(game, ['alice', 'bob']), before);
});

test('leaderboards sort scores descending, break ties by ID, and paginate', async (t) => {
  const fixture = await serviceFixture(t, { now: () => 3000 });
  const game = await fixture.open();
  await game.createPlayer('charlie', { score: 50 });
  await game.createPlayer('alice', { score: 50 });
  await game.createPlayer('bob', { score: 100 });
  await game.createPlayer('dave', { score: -5 });
  assert.deepEqual((await game.leaderboard()).map((entry) => entry.playerId), ['bob', 'alice', 'charlie', 'dave']);
  assert.deepEqual(await game.leaderboard({ limit: 2, offset: 1 }), [
    { rank: 2, playerId: 'alice', id: 'alice', name: 'alice', score: 50 },
    { rank: 3, playerId: 'charlie', id: 'charlie', name: 'charlie', score: 50 },
  ]);
  await game.setScore('dave', 150);
  assert.equal((await game.getLeaderboard(1))[0].playerId, 'dave');
  await Promise.all(Array.from({ length: 20 }, () => game.addScore('alice', 2)));
  assert.equal((await game.getPlayer('alice')).score, 90);
  assert.deepEqual((await game.leaderboard({ limit: 0 })), []);
  await assert.rejects(game.leaderboard({ limit: 101 }), /cannot exceed/u);
});

test('friend and guild graph lookups are idempotent and complete', async (t) => {
  const fixture = await serviceFixture(t);
  const game = await fixture.open();
  for (const id of ['alice', 'bob', 'carol']) await game.createPlayer(id);
  assert.deepEqual(await game.addFriend('alice', 'bob'), { friends: true, created: true });
  assert.deepEqual(await game.addFriend('bob', 'alice'), { friends: true, created: false });
  await game.addFriend('alice', 'carol');
  assert.deepEqual(await game.getFriends('alice'), ['bob', 'carol']);
  assert.deepEqual(await game.getFriends('bob'), ['alice']);
  assert.deepEqual(await game.getFriends('carol'), ['alice']);

  await game.createGuild('dragons', { name: 'Dragon Riders' });
  await game.joinGuild('dragons', 'carol');
  await game.joinGuild('dragons', 'alice');
  await game.joinGuild('dragons', 'alice');
  assert.deepEqual(await game.getGuild('dragons'), {
    id: 'dragons',
    name: 'Dragon Riders',
    members: ['alice', 'carol'],
    memberIds: ['alice', 'carol'],
    memberCount: 2,
  });
  assert.equal(await game.getGuild('missing'), null);
  await assert.rejects(game.createGuild('dragons'), /already exists/u);
  await assert.rejects(game.joinGuild('missing', 'alice'), /Guild not found/u);
  await assert.rejects(game.addFriend('alice', 'alice'), /cannot friend themselves/u);
});

test('restart preserves saves, ranks, friendships, guilds, TSDB samples, and churn', async (t) => {
  const fixture = await serviceFixture(t, { now: () => 4000 });
  let game = await fixture.open();
  await game.createPlayer('alice', { gold: 20, inventory: { potion: 2 }, score: 75 });
  await game.createPlayer('bob', { gold: 30, score: 25 });
  await game.trade('alice', 'bob', { gold: 5, item: 'potion', quantity: 1 });
  await game.addFriend('alice', 'bob');
  await game.createGuild('dragons');
  await game.joinGuild('dragons', 'alice');
  await game.connect('alice', { latencyMs: 20, timestamp: 4001 });
  await game.disconnect('alice', { latencyMs: 30, timestamp: 4002 });
  await game.close();

  game = await fixture.open();
  assert.equal((await game.getPlayer('alice')).gold, 15);
  assert.deepEqual((await game.getPlayer('alice')).inventory, { potion: 1 });
  assert.equal((await game.getPlayer('bob')).gold, 35);
  assert.deepEqual((await game.getPlayer('bob')).inventory, { potion: 1 });
  assert.deepEqual((await game.leaderboard()).map((entry) => entry.playerId), ['alice', 'bob']);
  assert.deepEqual(await game.getFriends('alice'), ['bob']);
  assert.equal((await game.requireGuild('dragons')).members[0], 'alice');
  assert.equal(game.onlinePlayers, 0);
  assert.equal(game.churnTotal, 1);
  const telemetry = await game.getTelemetry({ end: 4002, windowMs: 100 });
  assert.equal(telemetry.latencySamples, 2);
  assert.equal(telemetry.averageLatencyMs, 25);
  await game.connect('bob', { latencyMs: 10, timestamp: 4003 });
  await game.disconnect('bob', { latencyMs: 10, timestamp: 4004 });
  assert.equal(game.churnTotal, 2);
});

test('telemetry serializes online state and validates latency samples', async (t) => {
  const fixture = await serviceFixture(t, { now: () => 5000 });
  const game = await fixture.open();
  await game.createPlayer('alice');
  await Promise.all([
    game.connect('alice', { latencyMs: 10, timestamp: 5001 }),
    game.connect('alice', { latencyMs: 30, timestamp: 5002 }),
  ]);
  assert.equal(game.onlinePlayers, 1);
  await game.disconnect('alice', { latencyMs: 20, timestamp: 5003 });
  await game.disconnect('alice', { latencyMs: 40, timestamp: 5004 });
  assert.equal(game.onlinePlayers, 0);
  assert.equal(game.churnTotal, 1);
  const summary = await game.getTelemetry({ end: 5004, windowMs: 100 });
  assert.equal(summary.onlinePlayers, 0);
  assert.equal(summary.latencySamples, 4);
  assert.equal(summary.averageLatencyMs, 25);
  assert.equal(summary.series[0].labels.playerId, 'alice');
  await assert.rejects(game.connect('alice', { latencyMs: -1 }), /non-negative finite/u);
  await assert.rejects(game.recordTelemetry('missing', { latencyMs: 1 }), /Player not found/u);
  assert.equal(game.churnTotal, 1);
});

test('HTTP demo endpoints expose profiles, trades, rankings, social data, and telemetry', async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-game-http-'));
  const demo = await startGameServer({
    directory,
    port: 0,
    service: { syncOnWrite: false, now: () => 6000 },
  });
  t.after(async () => {
    await demo.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const base = demo.server.url;

  const root = await request(base, 'GET', '/');
  assert.equal(root.status, 200);
  assert.ok(root.body.endpoints.includes('POST /api/trades'));
  assert.equal((await request(base, 'GET', '/healthz')).body.healthy, true);
  const alice = await request(base, 'POST', '/api/players', {
    id: 'alice', gold: 100, inventory: { sword: 2 }, score: 50,
  });
  assert.equal(alice.status, 201);
  assert.equal(alice.body.player.id, 'alice');
  assert.equal((await request(base, 'PUT', '/api/players/bob', { gold: 25 })).status, 201);
  assert.equal((await request(base, 'GET', '/api/players/alice')).body.player.gold, 100);

  const trade = await request(base, 'POST', '/api/trades', {
    fromPlayerId: 'alice', toPlayerId: 'bob', itemId: 'sword', quantity: 1, goldAmount: 20,
  });
  assert.equal(trade.status, 200);
  assert.equal(trade.body.trade.from.gold, 80);
  assert.deepEqual(trade.body.trade.to.inventory, { sword: 1 });
  assert.equal((await request(base, 'POST', '/api/trades', {
    from: 'alice', to: 'bob', gold: 1000,
  })).body.code, 'INSUFFICIENT_GOLD');

  await request(base, 'POST', '/api/players/alice/score', { delta: 100 });
  const board = await request(base, 'GET', '/api/leaderboard?limit=1');
  assert.equal(board.body.leaderboard[0].playerId, 'alice');
  assert.equal(board.body.leaderboard[0].score, 150);

  assert.equal((await request(base, 'POST', '/api/guilds', { id: 'dragons' })).status, 201);
  assert.equal((await request(base, 'POST', '/api/guilds/dragons/members', { playerId: 'alice' })).status, 200);
  assert.deepEqual((await request(base, 'GET', '/api/guilds/dragons')).body.guild.members, ['alice']);
  await request(base, 'POST', '/api/friends', { playerId: 'alice', friendId: 'bob' });
  assert.deepEqual((await request(base, 'GET', '/api/players/alice/friends')).body.friends, ['bob']);

  const connected = await request(base, 'POST', '/api/telemetry', {
    playerId: 'alice', online: true, latencyMs: 42, timestamp: 6001,
  });
  assert.equal(connected.status, 201);
  assert.equal(connected.body.sample.onlinePlayers, 1);
  const live = await request(base, 'GET', '/api/telemetry?end=6001&windowMs=100');
  assert.equal(live.body.onlinePlayers, 1);
  assert.equal(live.body.averageLatencyMs, 42);
  await request(base, 'POST', '/api/telemetry', {
    playerId: 'alice', online: false, latencyMs: 42, timestamp: 6002,
  });
  assert.equal((await request(base, 'GET', '/api/telemetry?end=6002&windowMs=100')).body.churnTotal, 1);

  assert.equal((await request(base, 'GET', '/api/players/missing')).status, 404);
  assert.equal((await request(base, 'GET', '/api/guilds/missing')).status, 404);
  assert.equal((await request(base, 'POST', '/api/players', '{"broken"')).body.code, 'INVALID_JSON');
  assert.equal((await request(base, 'DELETE', '/api/players/alice')).status, 405);
  assert.equal((await request(base, 'GET', '/not-here')).status, 404);
  assert.equal((await request(base, 'GET', '/api/leaderboard?limit=bad')).status, 400);
  const options = await fetch(`${base}/healthz`, { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-origin'), '*');

  await demo.server.close();
  assert.equal(demo.service.closed, false);
  await demo.service.createPlayer('still-open');
  await assert.rejects(fetch(`${base}/healthz`));
});

test('deterministic bot simulator exercises concurrent clients and conservation end to end', async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-game-sim-'));
  const demo = await startGameServer({ directory, port: 0, service: { syncOnWrite: false } });
  t.after(async () => {
    await demo.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const result = await runLoadSimulation({
    baseUrl: demo.server.url,
    players: 4,
    rounds: 3,
    seed: 7,
    timestamp: 7000,
  });
  assert.equal(result.trades, 12);
  assert.equal(result.goldAfter, result.goldBefore);
  assert.equal(result.itemsAfter, result.itemsBefore);
  assert.equal(result.onlineAtPeak, 4);
  assert.equal(result.finalOnline, 0);
  assert.equal(result.churnTotal, 4);
  assert.equal(result.topPlayer.playerId, 'bot-7-0');
  assert.equal(result.topPlayer.score, 400);
});
