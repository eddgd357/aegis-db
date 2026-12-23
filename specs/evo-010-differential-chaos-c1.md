# Evolution Task: Cross-Engine Differential Fuzzing & Audit (Cycle 1)

Inspect existing modules under `src/` and existing tests under `tests/`.

Create a deep, unique differential fuzzing & edge-case verification suite `tests/evo-chaos-cycle-1.test.mjs` (using a fresh deterministic PRNG seed `202697`):
- Exercise multi-module workflows chaining `LSMStore` + `TSDB` + SQL/PromQL executors + `Raft` simulator + `RESP`/`HTTP` servers (and any `btree`/`search`/`graph`/`columnar`/`vector`/`cdc` modules present).
- Fuzz boundary inputs (empty buffers, max unicode, surrogate pairs, huge numbers, rapid crash/reopen loops, concurrent writes + compactions + snapshots).
- If any real bug, race, leak, or edge-case failure is discovered in `src/`, fix it cleanly at the root cause and document the fix in `docs/EVOLUTION_LOG.md` (append a dated entry for Cycle 1).

Run `npm test` across the entire repository and ensure 100% pass rate.