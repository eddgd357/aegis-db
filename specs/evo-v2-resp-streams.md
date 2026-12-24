# Evolution Task: Durable RESP Streams

Inspect `src/server/resp-server.mjs`, `docs/API_REFERENCE.md`, and `tests/resp-server.test.mjs`.
Add a durable, zero-dependency Redis Streams subset backed by `LSMStore`:
- `XADD key * | ms-seq field value [field value ...]` (auto-generating monotonic IDs and rejecting non-increasing explicit IDs with `ERR`).
- `XLEN key`, `XRANGE key start end [COUNT n]`, `XREVRANGE key end start [COUNT n]` (supporting `-`, `+`, and inclusive/exclusive bounds if straightforward).
- `XREAD [COUNT n] STREAMS key [key ...] id [id ...]` (non-blocking snapshot read; supports `0-0` and explicit IDs).
- `XDEL key id [id ...]`, plus `WRONGTYPE` checks when mixed with string/hash/list/zset keys and RBAC `kv:read`/`kv:write` checks.
- Verify durability across `LSMStore` reopen in `tests/resp-streams.test.mjs`.
- Update `docs/API_REFERENCE.md` (RESP command table!) so `tests/docs.test.mjs` passes. Do NOT touch `.github/` or `scripts/`. Run `npm test` until exit code 0.