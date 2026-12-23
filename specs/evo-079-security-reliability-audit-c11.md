# Evolution Task: Rotating Security & Reliability Audit (Cycle 11)

Focus area for Cycle 11: **src/query/ and src/search/ and src/graph/ (parser DoS/recursion depth, ReDoS, numeric precision, cycle safety)**.
Read `docs/AUDIT_REPORT.md` and `docs/EVOLUTION_LOG.md` so you do NOT repeat already-fixed findings.

1. Audit every file in the focus area for real security, correctness, crash-durability, boundary-input, concurrency, and timer/socket/handle leak issues.
2. Fix any real findings found at the root cause with minimal, clean edits.
3. Add targeted regression tests in `tests/evo-audit-cycle-11.test.mjs`.
4. Append verified findings, fixes, and test results to `docs/EVOLUTION_LOG.md`.

Run `npm test` across the repository and ensure exit code 0.