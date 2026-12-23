# Task 20: HTTP/1.1 REST, SSE Metrics & Prometheus Exposition Server (`src/server/http-server.mjs`)

Read `ARCHITECTURE.md`, `src/storage/lsm-store.mjs`, `src/tsdb/tsdb.mjs`, `src/query/executor.mjs`, `src/query/promql-executor.mjs`, and `package.json` first.

Implement a zero-dependency HTTP/1.1 server in `src/server/http-server.mjs` using `node:http`:

## Requirements
- **REST & Admin Endpoints**:
  - `GET /healthz` and `GET /readyz`
  - `GET /api/v1/stats` (unified JSON metrics for LSMStore, TSDB, Raft/Cluster if attached, Node process memory/uptime, request latency histograms P50/P95/P99)
  - `GET /api/v1/kv/:key`, `PUT /api/v1/kv/:key`, `DELETE /api/v1/kv/:key`, `GET /api/v1/kv?prefix=...&limit=...`
  - `POST /api/v1/sql` (`{ query, params }`) executing SQL via `src/query/executor.mjs`
  - `POST /api/v1/promql/query` and `POST /api/v1/promql/query_range` executing PromQL over `TSDB`
  - `POST /api/v1/tsdb/ingest` (single or batch metric ingestion)
  - `POST /api/v1/admin/flush`, `POST /api/v1/admin/compact`, `POST /api/v1/admin/explain`
  - `GET /api/v1/raft/status` (optional attached `MultiRaftCluster` / simulator status snapshot)
- **Live Metrics Streaming**:
  - `GET /api/v1/events` (Server-Sent Events pushing periodic JSON metrics snapshots cleanly, disconnecting listeners on socket close)
- **Prometheus Exposition**:
  - `GET /metrics` returning valid Prometheus text format (`# HELP`, `# TYPE`, counters, gauges, histograms for HTTP requests, LSM levels, compactions, block cache hits/misses, TSDB series/samples)
- **Dashboard Static Route**:
  - `GET /` serving the dashboard HTML if `src/server/dashboard.mjs` exists, otherwise a concise JSON service index.
- **Security & Robustness**:
  - Request body size limits, JSON parse error -> 400, SQL/PromQL syntax errors -> 400 with structured `{ error, code, line, col }`, clean 404/405/500 handling, optional bearer token auth middleware, proper CORS/security headers (`X-Content-Type-Options: nosniff`).
  - Graceful `close()` tearing down SSE connections and keep-alive sockets immediately.
- `tests/http-server.test.mjs`:
  - Real loopback HTTP tests via `fetch()` covering every endpoint, SSE event stream receipt + clean disconnect, `/metrics` Prometheus format validation, oversized body -> 413, invalid JSON/SQL -> 400, optional auth 401/200 check, and concurrency burst test (50 parallel requests).

Run `node --test tests/http-server.test.mjs` and ensure exit code 0.
