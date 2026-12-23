# Task 24: Deep Cross-Repo Security, Correctness & Resource-Leak Audit

Read EVERY module under `src/` (`src/storage/`, `src/tsdb/`, `src/query/`, `src/raft/`, `src/server/`, `src/cli/`) carefully and perform a comprehensive engineering audit.

## Audit Checklist
1. **Correctness & Edge Cases**: off-by-one errors, integer overflow/sign issues in binary codecs, UTF-8/Buffer aliasing bugs (returning mutable internal slices), NaN/Infinity/-0 handling, empty input boundaries, null SQL three-valued logic (`TRUE/FALSE/UNKNOWN`).
2. **Durability & Crash Safety**: missing `fsync` before atomic `CURRENT` / manifest / SSTable rename, partial write handling, orphan temp file cleanup, Windows file-handle close-before-unlink/rename correctness!
3. **Security Hardening**: path traversal guards in HTTP/CLI file routes, ReDoS protection in regex label matchers & SQL `LIKE`, prototype pollution guards (`Object.create(null)` or `Map` for arbitrary user keys/labels/table names), DoS size limits in RESP/HTTP/WAL decoders, XSS escaping in dashboard HTML/JS.
4. **Concurrency & Resource Leaks**: unclosed `FileHandle`s on error paths, leaking timers (`unref()` / cleanup on `close()`), dangling socket/SSE listeners, race conditions in flush/compaction refcounts.

## Deliverables
1. Write a thorough audit report in `docs/AUDIT_REPORT.md` documenting every finding (severity, file/line, root cause, fix applied, remaining known limits).
2. Fix all Critical/High/Medium issues found directly in `src/`.
3. Add targeted regression tests in `tests/audit-regressions.test.mjs` proving each fixed bug cannot recur.
4. Run full `npm test` and confirm 100% pass rate with zero open-handle hangs.
