# High-Priority Bug Fix: CDC Transactional Atomicity

An external review reproduced a real severe bug in `src/engine/aegis-engine.mjs` (around lines 427-467):
Currently, `AegisEngine` wraps `store.writeBatch` and appends to `CDCLog` *after* the underlying LSM batch commits. When `cdc.put` / `cdc.append` throws mid-batch:
1. A 3-key `writeBatch` rejects to the caller even though all 3 keys committed in LSM, while `CDCLog` contains only 1 event (permanently dropping the other 2).
2. An MVCC `tx.commit()` throws and marks `tx.state = 'aborted'`, yet the value is durably persisted in LSM (surviving reopen) and `CDCLog` contains 0 events.

Fix this at the root cause with zero external dependencies:
- Use a durable **transactional outbox** inside the **exact same LSM `writeBatch` / commit** (e.g., reserved internal prefix such as `\0__aegis_cdc_outbox__:` that is excluded from normal user scans/stats if needed, OR cleanly documented and hidden from public `engine.scan`) so the user data mutation and its pending CDC event envelope commit atomically together in ONE WAL record.
- After the LSM commit succeeds, flush/drain outbox entries into `CDCLog` idempotently (tracking drained sequence/id) and delete drained outbox entries.
- If draining to `CDCLog` fails after LSM already committed (disk error, injected throw): **DO NOT reject the already-committed LSM `writeBatch` or turn `tx.state` into `'aborted'`!** Instead preserve the durable outbox entry, expose the failure via an explicit health/stats counter + optional error callback (e.g. `onCDCError` / `cdcPendingOutbox` in `engine.stats()`), and replay/drain all pending outbox entries automatically on the next successful write, manual drain call, and `AegisEngine.open()`!
- Ensure `tests/unified-engine.test.mjs`, `tests/cdc.test.mjs`, and all existing tests continue to pass 100%.
- Write focused regression tests in `tests/cdc-atomicity.test.mjs` reproducing BOTH exact failure scenarios (3-key batch with injected failure on event #2, and MVCC `tx.commit()` with injected CDC throw), proving:
  1. Caller sees committed success (never fake `aborted`).
  2. All keys AND all pending CDC events survive `close()` + reopen.
  3. After clearing the fault, recovery drains every single missed event exactly once (zero loss, zero duplicates).
- Update `docs/API_REFERENCE.md` if any public option/method is added so `tests/docs.test.mjs` passes. Do NOT touch `.github/`, `scripts/`, or `tests/cli.test.mjs`. Run `npm test` until exit code 0.