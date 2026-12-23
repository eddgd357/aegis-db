# AegisDB mini-game backend

This example combines AegisDB's persistent player saves, MVCC transactions, social graph, and time-series database in one small game backend. It uses only Node.js built-in modules and the AegisDB source in this repository.

## Quickstart

Use Node.js 24 or newer. From the repository root, start the server:

```sh
node examples/game-backend/server.mjs
```

The server listens on `http://127.0.0.1:3000` and stores data in `./game-data`. Set `PORT`, `HOST`, or `GAME_DATA_DIR` to change those defaults. Authentication is disabled by default for local development. In another terminal, run the deterministic bot workload:

```sh
node examples/game-backend/load-sim.mjs
```

The simulator creates six players, connects them, runs concurrent item-and-gold trades, checks rankings and live telemetry, disconnects the players, and verifies that total gold and potions are conserved. `GAME_URL`, `PLAYERS`, `ROUNDS`, and `SEED` configure the workload. Reusing a seed reuses its bot IDs; their existing balances are conserved across each additional run.

Stop the server with Ctrl+C. `SIGINT` and `SIGTERM` stop HTTP traffic and close the engine, flushing the graph and TSDB before the process exits.

## Connect a game client

Any HTTP client that can send JSON works. Create two players:

```sh
curl -X POST http://127.0.0.1:3000/api/players \
  -H 'content-type: application/json' \
  -d '{"id":"alice","name":"Alice","gold":100,"inventory":{"sword":1,"potion":2},"score":250}'

curl -X POST http://127.0.0.1:3000/api/players \
  -H 'content-type: application/json' \
  -d '{"id":"bob","name":"Bob","gold":50,"inventory":{"gem":1},"score":300}'
```

Fetch a profile, move one sword and 10 gold from Alice to Bob, and read the leaderboard:

```sh
curl http://127.0.0.1:3000/api/players/alice

curl -X POST http://127.0.0.1:3000/api/trades \
  -H 'content-type: application/json' \
  -d '{"from":"alice","to":"bob","item":"sword","quantity":1,"gold":10}'

curl 'http://127.0.0.1:3000/api/leaderboard?limit=10'
```

A trade can transfer several item types with `"items":{"sword":1,"potion":2}` instead of `item` and `quantity`. Gold and items move in the same direction.

### Atomic two-way swaps

`POST /api/trades/swap` moves both offers in one MVCC transaction. `fromOffer` travels from `from` to `to`, while `toOffer` simultaneously travels in the opposite direction:

```sh
curl -X POST http://127.0.0.1:3000/api/trades/swap \
  -H 'content-type: application/json' \
  -d '{
    "from":"alice",
    "to":"bob",
    "fromOffer":{"gold":5,"items":{"potion":1}},
    "toOffer":{"gold":20,"items":{"gem":1}}
  }'
```

The aliases `offerA`/`offerB` are accepted for `fromOffer`/`toOffer`. `POST /api/trades` also accepts these fields, while its original one-way payload remains unchanged. The embedded API is `game.swap(fromId, toId, fromOffer, toOffer, options)`.

Both balances and every inventory are validated before either save is changed. Both player updates, and the optional idempotency record described below, share one WAL-backed commit. Insufficient gold/items, overflow, conflicts, or a missing player roll back the complete exchange; concurrent swaps cannot duplicate or partially transfer assets.

### Retry safely with idempotency keys

Trades and swaps accept an optional `Idempotency-Key` header:

```sh
curl -X POST http://127.0.0.1:3000/api/trades/swap \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: alice-bob-exchange-0001' \
  -d '{"from":"alice","to":"bob","fromOffer":{"gold":5},"toOffer":{"gold":20}}'
```

The embedded equivalents are `game.trade(from, to, transfer, { idempotencyKey })` and `game.swap(from, to, fromOffer, toOffer, { idempotencyKey })`. The key and normalized request fingerprint are persisted in the same transaction as the player saves. Retrying the same key and logical payload returns the original committed result with `"replayed":true`, without charging either player again, even after reopening the service. Reusing a key for a different operation, player, or offer returns `409` with code `IDEMPOTENCY_CONFLICT`. Keys are retained indefinitely, so production callers should use unique keys and plan their retention policy accordingly.

## Scores and social state

Update a score, create a guild, add members, and establish a friendship:

```sh
curl -X POST http://127.0.0.1:3000/api/players/alice/score \
  -H 'content-type: application/json' -d '{"score":400}'

curl -X POST http://127.0.0.1:3000/api/guilds \
  -H 'content-type: application/json' -d '{"id":"dragons","name":"Dragon Riders"}'

curl -X POST http://127.0.0.1:3000/api/guilds/dragons/members \
  -H 'content-type: application/json' -d '{"playerId":"alice"}'

curl http://127.0.0.1:3000/api/guilds/dragons

curl -X POST http://127.0.0.1:3000/api/friends \
  -H 'content-type: application/json' -d '{"playerId":"alice","friendId":"bob"}'

curl http://127.0.0.1:3000/api/players/alice/friends
```

Every friend/guild mutation writes a complete social snapshot to `LSMStore` in an MVCC transaction before the graph file is updated. On reopen, that WAL-protected snapshot is authoritative: the in-memory graph is rebuilt and a stale or missing graph file is repaired. This closes the crash window where the old graph-file-only flow could lose an acknowledged friendship or guild membership after abrupt process termination.

The default `syncOnWrite:true` setting synchronizes WAL writes for operating-system crash durability. Setting `syncOnWrite:false` improves benchmark speed but permits recent acknowledged writes to be lost if the operating system or machine crashes. The graph file is a rebuildable mirror; the LSM social snapshot is the recovery source. Existing pre-hardening graph files are imported into LSM on their first reopen.

## Presence, heartbeat TTL, and telemetry

Record an online sample with latency in milliseconds, then query the live summary:

```sh
curl -X POST http://127.0.0.1:3000/api/telemetry \
  -H 'content-type: application/json' \
  -d '{"playerId":"alice","online":true,"latencyMs":42}'

curl -X POST http://127.0.0.1:3000/api/players/alice/heartbeat \
  -H 'content-type: application/json' -d '{"latencyMs":40}'

curl 'http://127.0.0.1:3000/api/telemetry?windowMs=60000'
```

Send `"online":false` when the player disconnects. `game.heartbeat(playerId, options)` refreshes `lastSeenMs` using the injectable `now` clock. `onlineTtlMs` defaults to `60000` and can be set in `GameService` options. `sweepExpiredOnline()` marks players whose TTL has elapsed offline and increments `churnTotal` once per expired player. Telemetry reads and online/churn count getters sweep automatically, so silent players do not remain zombies. Sweeps are lazy and allocate no timers; `close()` therefore leaves no heartbeat timer behind.

Online presence resets when the server process restarts. Player saves, scores, guilds, friendships, TSDB samples, idempotency records, and the churn counter persist.

`GET /healthz` reports process health, and `GET /` lists all endpoints. Errors use an HTTP error status and a JSON body such as `{"error":"Player not found: alice","code":"PLAYER_NOT_FOUND"}`.

## Optional bearer-token RBAC

Pass an `RBAC` instance through the `auth` server option to require bearer tokens. The scopes are:

- `game:read`: profiles, friends, guilds, leaderboard, and telemetry reads.
- `game:write`: player/score/social writes, telemetry, disconnects, and heartbeats.
- `game:trade`: one-way trades and two-way swaps.

```js
import { RBAC } from './src/security/rbac.mjs';
import { startGameServer } from './examples/game-backend/server.mjs';

const rbac = new RBAC({ tokenSecret: 'replace-with-at-least-32-secret-bytes' });
await rbac.createUser('reader', 'reader-password', [], { permissions: ['game:read'] });
await rbac.createUser('trader', 'trader-password', [], { permissions: ['game:trade'] });
const readerToken = await rbac.authenticate('reader', 'reader-password');

const demo = await startGameServer({
  directory: './game-data',
  service: { rbac },
  server: { auth: { rbac } },
});
```

Send `Authorization: Bearer <token>`. A missing, malformed, expired, or invalid token returns `401`; an authenticated user without the route's scope returns `403`; an allowed request proceeds normally. `/healthz`, `/`, and CORS preflight remain public. Authentication is opt-in, so existing local callers continue to work without headers.

For process-based startup, `REQUIRE_AUTH=1` enables enforcement and `GAME_TOKEN_SECRET` configures the token-signing secret. This environment-only mode starts an otherwise empty RBAC store; provision users and issue tokens through the embedded RBAC API when allowed access is required.

## Embed the service

```js
import { GameService } from './examples/game-backend/game-service.mjs';

const game = await GameService.open('./game-data');
await game.createPlayer('alice', { gold: 100, inventory: { potion: 3 } });
await game.createPlayer('bob', { gold: 25, inventory: { gem: 1 } });
await game.trade('alice', 'bob', { item: 'potion', quantity: 1, gold: 5 }, {
  idempotencyKey: 'opening-gift-1',
});
await game.swap('alice', 'bob', { gold: 2 }, { item: 'gem', quantity: 1 });
console.log(await game.leaderboard());
await game.close();
```

Always close the service during application shutdown. Run the focused verification suites with:

```sh
node --test tests/game-backend-demo.test.mjs tests/game-backend-hardening.test.mjs
```
