# Evolution Task: Streaming CDC & Materialized Views (Cycle 3)

Read `ARCHITECTURE.md`, `src/storage/wal.mjs`, and `src/storage/lsm-store.mjs`.

Implement a Change Data Capture (CDC) & incremental view engine in `src/cdc/`:
- `src/cdc/cdc-log.mjs`: append-only sequenced change stream (`PUT`, `DELETE`, `TX_COMMIT`) with consumer group offset tracking, cursor pagination, retention trimming, compaction by key, and replay from arbitrary LSN.
- `src/cdc/materialized-view.mjs`: declarative incremental views (`filter`, `project`, `groupBy` with `count`/`sum`/`min`/`max`/`avg` handling inserts, updates, and deletes accurately without full table rescans!).
- `tests/cdc.test.mjs`: exact equivalence between incremental materialized view state and full batch recomputation after 5,000 mixed insert/update/delete events, consumer offset replay after restart, and out-of-order / duplicate idempotency tests.

Run `node --test tests/cdc.test.mjs` until exit code 0.