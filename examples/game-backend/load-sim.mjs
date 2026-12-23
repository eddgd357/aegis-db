import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_BASE_URL = 'http://127.0.0.1:3000';
const DEFAULT_TIMESTAMP = 1_700_000_000_000;

/** @param {string} baseUrl @param {string} method @param {string} path @param {unknown} [body] */
async function request(baseUrl, method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const data = text.length === 0 ? null : JSON.parse(text);
  if (!response.ok) {
    throw new Error(`${method} ${path} failed (${response.status}): ${data?.code ?? text}`);
  }
  return data;
}

/** @param {number} value @param {string} name @param {number} minimum @returns {number} */
function integer(value, name, minimum) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer greater than or equal to ${minimum}`);
  }
  return value;
}

/**
 * Runs a deterministic burst against a running demo server.
 * @param {{ baseUrl?: string, players?: number, rounds?: number, seed?: number, timestamp?: number }} [options]
 */
export async function runLoadSimulation(options = {}) {
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  const playerCount = integer(options.players ?? 6, 'players', 2);
  const rounds = integer(options.rounds ?? 8, 'rounds', 1);
  const seed = integer(options.seed ?? 42, 'seed', 0);
  const startTimestamp = integer(options.timestamp ?? DEFAULT_TIMESTAMP, 'timestamp', 0);
  const ids = Array.from({ length: playerCount }, (_, index) => `bot-${seed}-${index}`);
  let timestamp = startTimestamp;
  const nextTimestamp = () => ++timestamp;

  await Promise.all(ids.map(async (id, index) => {
    try {
      await request(baseUrl, 'POST', '/api/players', {
        id,
        name: `Bot ${index}`,
        gold: 10_000,
        inventory: { potion: 1_000 },
        score: (playerCount - index) * 100,
      });
    } catch (error) {
      if (!error.message.includes('PLAYER_EXISTS')) throw error;
    }
    await request(baseUrl, 'POST', `/api/players/${encodeURIComponent(id)}/score`, {
      score: (playerCount - index) * 100,
    });
  }));

  const initial = await Promise.all(ids.map((id) => request(baseUrl, 'GET', `/api/players/${encodeURIComponent(id)}`)));
  const goldBefore = initial.reduce((total, entry) => total + entry.player.gold, 0);
  const itemsBefore = initial.reduce((total, entry) => total + (entry.player.inventory.potion ?? 0), 0);

  await Promise.all(ids.map((id, index) => request(baseUrl, 'POST', '/api/telemetry', {
    playerId: id,
    online: true,
    latencyMs: 1 + ((seed + index * 17) % 120),
    timestamp: nextTimestamp(),
  })));

  let completedTrades = 0;
  for (let round = 0; round < rounds; round += 1) {
    const work = ids.map((from, index) => {
      const to = ids[(index + 1) % ids.length];
      return request(baseUrl, 'POST', '/api/trades', {
        from,
        to,
        item: 'potion',
        quantity: 1,
        gold: 1,
      }).then((result) => {
        completedTrades += 1;
        return result;
      });
    });
    work.push(request(baseUrl, 'GET', '/api/leaderboard?limit=3'));
    work.push(request(baseUrl, 'GET', `/api/telemetry?end=${timestamp + playerCount + 1}&windowMs=1000000`));
    await Promise.all(work);
    await Promise.all(ids.map((id, index) => request(baseUrl, 'POST', '/api/telemetry', {
      playerId: id,
      online: true,
      latencyMs: 1 + ((seed + index * 17 + round * 13) % 120),
      timestamp: nextTimestamp(),
    })));
  }

  const live = await request(baseUrl, 'GET', `/api/telemetry?end=${timestamp}&windowMs=1000000`);
  assert.equal(live.onlinePlayers, playerCount);
  assert.ok(live.latencySamples > 0);
  assert.ok(live.averageLatencyMs > 0);

  await Promise.all(ids.map((id, index) => request(baseUrl, 'POST', '/api/telemetry', {
    playerId: id,
    online: false,
    latencyMs: 1 + ((seed + index * 17 + rounds * 13) % 120),
    timestamp: nextTimestamp(),
  })));

  const final = await Promise.all(ids.map((id) => request(baseUrl, 'GET', `/api/players/${encodeURIComponent(id)}`)));
  const goldAfter = final.reduce((total, entry) => total + entry.player.gold, 0);
  const itemsAfter = final.reduce((total, entry) => total + (entry.player.inventory.potion ?? 0), 0);
  assert.equal(goldAfter, goldBefore);
  assert.equal(itemsAfter, itemsBefore);

  const leaderboard = await request(baseUrl, 'GET', '/api/leaderboard?limit=10');
  const telemetry = await request(baseUrl, 'GET', `/api/telemetry?end=${timestamp}&windowMs=1000000`);
  assert.equal(telemetry.onlinePlayers, 0);
  assert.equal(telemetry.churnTotal - live.churnTotal, playerCount);

  return {
    seed,
    players: playerCount,
    rounds,
    trades: completedTrades,
    goldBefore,
    goldAfter,
    itemsBefore,
    itemsAfter,
    onlineAtPeak: live.onlinePlayers,
    finalOnline: telemetry.onlinePlayers,
    churnTotal: telemetry.churnTotal,
    topPlayer: leaderboard.leaderboard[0] ?? null,
  };
}

async function main() {
  const result = await runLoadSimulation({
    baseUrl: process.env.GAME_URL ?? DEFAULT_BASE_URL,
    players: process.env.PLAYERS === undefined ? 6 : Number(process.env.PLAYERS),
    rounds: process.env.ROUNDS === undefined ? 8 : Number(process.env.ROUNDS),
    seed: process.env.SEED === undefined ? 42 : Number(process.env.SEED),
  });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
