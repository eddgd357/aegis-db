# Evolution Task: Rotating Security & Reliability Audit (Cycle 13)

Focus area for Cycle 13: **src/storage/ and src/btree/ (WAL limits, crash recovery, file handle leaks, CRC checks)**.
Read `docs/AUDIT_REPORT.md` and `docs/EVOLUTION_LOG.md` so you do NOT repeat already-fixed findings.

1. Audit every file in the focus area for real security, correctness, crash-durability, boundary-input, concurrency, and timer/socket/handle leak issues.
2. Fix any real findings found at the root cause with minimal, clean edits.
3. Add targeted regression tests in `tests/evo-audit-cycle-13.test.mjs`.
4. Append verified findings, fixes, and test results to `docs/EVOLUTION_LOG.md`.

Run `npm test` across the repository and ensure exit code 0.