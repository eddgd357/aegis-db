# Evolution Task: Runnable Mini-Game Backend Demo

Read `ARCHITECTURE.md`, `src/engine/aegis-engine.mjs` (or `src/storage/lsm-store.mjs`), `src/tsdb/tsdb.mjs`, `src/graph/graph-store.mjs`, `src/server/http-server.mjs`, and `src/server/resp-server.mjs`.

Create a clean, runnable zero-dependency example under `examples/game-backend/`:
- `examples/game-backend/game-service.mjs`: manages player saves (atomic MVCC inventory/gold transfers preventing duplication exploits), sorted leaderboards, friend/guild social graph, and real-time online/latency/churn TSDB metrics.
- `examples/game-backend/server.mjs`: launches an HTTP demo server exposing REST endpoints for player profiles, item trades, leaderboards, guild lookup, and live telemetry, with clean shutdown on SIGINT/SIGTERM.
- `examples/game-backend/load-sim.mjs`: short deterministic bot simulator exercising concurrent players, trades, leaderboard queries, and telemetry checks.
- `examples/game-backend/README.md`: plain-language quickstart explaining how to run the demo and connect a game client.
- `tests/game-backend-demo.test.mjs`: verifies atomic trade conservation (no duplicated gold/items under concurrency), leaderboard ranking, guild lookups, restart persistence, and HTTP demo endpoints.

Run `node --test tests/game-backend-demo.test.mjs` and `npm test` until exit code 0.