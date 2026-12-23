# Evolution Task: Game Backend Hardening

Read `ARCHITECTURE.md`, `examples/game-backend/game-service.mjs`, `examples/game-backend/server.mjs`, `examples/game-backend/README.md`, `src/security/rbac.mjs`, and `tests/game-backend-demo.test.mjs`.

Upgrade `examples/game-backend/` to address all four production gaps **without breaking existing demo callers or `tests/game-backend-demo.test.mjs`**:

1. **Atomic Two-Way Exchange (`swap` & `POST /api/trades/swap`)**:
   - Support simultaneous bidirectional swaps (e.g., player A offers `{ gold, items }` and player B offers `{ gold, items }`) inside a single MVCC transaction (all-or-nothing, zero duplication or partial transfer under concurrency).
   - Keep existing one-way `trade(from, to, transfer)` and `POST /api/trades` fully backward-compatible (and optionally allow `POST /api/trades` to accept `offerA`/`offerB` or `fromOffer`/`toOffer`).

2. **Idempotency Keys (Prevent Double Execution on Retries)**:
   - Support optional `idempotencyKey` argument and HTTP `Idempotency-Key` header on trades and swaps.
   - Persist idempotency records (with request payload fingerprint) atomically inside the **same MVCC transaction** in `LSMStore`.
   - Replaying the same key + identical payload returns the original committed result with `replayed: true` (even after server restart!) without charging twice. Reusing the same key with a different payload throws/returns `409 IDEMPOTENCY_CONFLICT`.

3. **Crash-Safe Social Durability & Heartbeat TTL Auto-Offline**:
   - Mirror friend/guild mutations atomically into `LSMStore` (WAL-protected!) alongside `engine.graph`, and rebuild/verify consistency on reopen so abrupt crashes cannot lose acknowledged social state.
   - Add configurable heartbeat TTL (`onlineTtlMs`, e.g. default 60,000 ms, using the injectable `this.now` clock) tracking `lastSeenMs` per online player. Add `heartbeat(playerId, opts)` and `sweepExpiredOnline()` (called automatically when reading telemetry/online counts), automatically marking silent players offline and incrementing `churnTotal` to eliminate zombie online counts. Zero leaked timers on `close()`.

4. **Optional RBAC / Token Auth & Updated Docs**:
   - Add optional RBAC / bearer-token enforcement to `GameServer` (disabled by default for local quickstart compatibility, enabled via `auth` option or `REQUIRE_AUTH=1` env flag in `server.mjs`), checking scoped permissions (`game:read`, `game:write`, `game:trade`).
   - Update `examples/game-backend/README.md` clearly documenting two-way swaps, `Idempotency-Key`, heartbeat TTL, crash-durability guarantees/limits, and optional auth mode.

5. **Comprehensive Verification (`tests/game-backend-hardening.test.mjs`)**:
   - Cover atomic two-way swap success, insufficient-balance rollback, and concurrent gold/item conservation.
   - Cover idempotency key replay (same result, zero double charge, survives reopen) and payload mismatch `409`.
   - Cover heartbeat TTL expiry (silent player auto-offlines and increments churn; active heartbeat stays online; zero timer leaks).
   - Cover social WAL durability/recovery and optional RBAC allow/deny matrix (`401`/`403`/`200`).

Run `node --test tests/game-backend-demo.test.mjs tests/game-backend-hardening.test.mjs` and `npm test` until exit code 0.