# Evolution Task: Structured Property & Crash-Consistency Fuzz Harness

Read `ARCHITECTURE.md` and scan `src/storage/`, `src/btree/`, `src/tsdb/`, `src/cdc/`, `src/ops/`, and `src/query/`.

Build a reusable deterministic fuzzing framework under `benchmarks/fuzz-harness.mjs` (runnable via `node benchmarks/fuzz-harness.mjs --seed <n> --steps <k>`):
- Seeded action generators for LSM/B+Tree KV + transactions, TSDB ingest/delete/compact/rollup, CDC materialized views, and SQL/PromQL roundtrips.
- Fault-injection helpers simulating truncated WAL suffixes, flipped bytes, unexpected reopens, and delayed flushes.
- Shrinking helper that reduces a failing action sequence to a minimal reproducer!
- Write `tests/fuzz-harness.test.mjs` testing reproducibility, shrinker effectiveness against an injected dummy bug, and a fast multi-seed sweep verifying zero crashes or oracle mismatches.

Run `node --test tests/fuzz-harness.test.mjs` and `npm test` until exit code 0.