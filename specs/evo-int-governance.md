# Evolution Task: Governance (Rate Limiting, Quotas & Slow-Query Log)

Read `ARCHITECTURE.md`, `src/server/http-server.mjs`, `src/server/resp-server.mjs`, and `src/security/rbac.mjs`.

Implement `src/server/governance.mjs`:
- Per-tenant/per-client token-bucket and sliding-window rate limiters (deterministic injectable clock for tests).
- Key/memory/QPS quota enforcement returning structured retry-after hints.
- Bounded ring-buffer slow-query log capturing duration, sanitized query text (never logging raw secrets/tokens), principal, and engine tags.
- Circuit breaker + graceful load-shedding guard with live Prometheus-ready counters.
- Wire optional governance middleware into `HTTPServer` cleanly with zero breaking changes to existing callers.
- Write thorough tests in `tests/governance.test.mjs` covering burst vs refill, multi-tenant isolation, slow-query redaction, ring eviction, load shedding, and HTTP integration (429 + Retry-After).

Run `node --test tests/governance.test.mjs` and `npm test` until exit code 0.