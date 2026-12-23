# Evolution Task: Unified AegisEngine Facade

Read `ARCHITECTURE.md`, `src/storage/lsm-store.mjs`, `src/tsdb/tsdb.mjs`, `src/security/rbac.mjs`, `src/server/http-server.mjs`, `src/server/resp-server.mjs`, `src/rpc/rpc-server.mjs`, and `src/cdc/cdc-log.mjs`.

Create a single cohesive entry point in `src/engine/aegis-engine.mjs` (and re-export from `src/engine/index.mjs`):
- Wires together `LSMStore`, `BPlusTree` (optional), `TSDB`, `BM25Index`, `GraphStore`, `HNSWIndex`, `RTree`, `ColumnFile`, `CDCLog`, and optional `RBAC`/`EnvelopeCrypto` under one managed lifecycle (`open`, `stats`, `checkpoint`, `close`).
- Automatically mirrors `LSMStore` writes/batches/deletes to `CDCLog` when enabled, exposes unified `http` / `resp` / `rpc` server start/stop hooks on one shared engine instance, and enforces optional RBAC checks consistently across protocols.
- Add `README.md` at the repo root with a quickstart guide (architecture overview, how to run tests/benchmarks/servers/CLI, and module map) matching the actual code.
- Write thorough integration tests in `tests/unified-engine.test.mjs` covering multi-protocol access against the same engine, CDC event emission, RBAC enforcement, clean reopen recovery, and leak-free shutdown.

Run `node --test tests/unified-engine.test.mjs` and `npm test` until exit code 0.