# High-Priority Security Fix: RBAC Cross-Module & Tenant Isolation

An external review reproduced real authorization flaws in `src/security/rbac.mjs` and `src/server/http-server.mjs`:
1. No `tsdb:query` permission exists — HTTP PromQL routes check `sql:query`, letting SQL-only users read time-series metrics.
2. HTTP SQL routes check only `sql:query` regardless of statement type (`SELECT` vs `CREATE/DROP/INSERT/UPDATE/DELETE`), and pass `undefined` for the resource/key — so a user granted `sql:query` restricted to `keyPrefix: "tenantA:"` can `SELECT * FROM secret_users` AND `DROP TABLE secret_users`!
3. Authenticated zero-permission users get `200 OK` from `GET /api/v1/stats`, exposing internal filesystem paths and component details.

Fix cleanly at the root cause:
- Add `tsdb:query`, `sql:write` (or enforce `sql:write` / `kv:write` for DDL/DML), and `stats:read` (or require at least one valid read/admin permission) to `src/security/rbac.mjs`. Keep existing `*` wildcard admin and `game:*` permissions working cleanly. Check all existing tests that construct RBAC roles/users so nothing breaks unexpectedly.
- In `src/server/http-server.mjs`:
  - Gate `POST /api/v1/promql/query` and `POST /api/v1/promql/query_range` on `tsdb:query`.
  - For `POST /api/v1/sql` and `POST /api/v1/admin/explain`: parse/classify the SQL statement to determine read (`sql:query`) vs write/DDL (`sql:write`) AND extract referenced table names, passing the real table/resource name (e.g. `table:<name>` or matching table prefix/keyPrefix rules cleanly — verify `grantMatches` checks prefixes strictly and denies unscoped wildcard access when restricted by `keyPrefix`). Reject multi-statement smuggling or unparseable statements cleanly with `403`/`400`.
  - Gate `GET /api/v1/stats` and `GET /api/v1/events` behind RBAC when RBAC is enabled (deny zero-permission users with `403`), and redact absolute host directory paths from unprivileged HTTP stats responses (keep `/healthz` and `/readyz` public as standard probes).
- Write thorough regression tests in `tests/rbac-isolation.test.mjs` covering:
  - SQL-only user denied PromQL (`403`), `tsdb:query` user allowed PromQL (`200`), `tsdb:ingest`-only denied PromQL (`403`).
  - `keyPrefix: "tenantA:"` scoped SQL user denied `SELECT * FROM secret_users` and `DROP TABLE secret_users` (`403`), allowed `tenantA_*` read (and write only with write permission).
  - Zero-permission authenticated user denied `GET /api/v1/stats` (`403`), and no absolute local paths leaked to non-admin users.
- Update `docs/API_REFERENCE.md` and `aegis-start.mjs`/docs as needed so `tests/docs.test.mjs` and full `npm test` pass 100%. Do NOT touch `.github/` or `scripts/`.