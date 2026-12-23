# Task 19: RESP2/RESP3 TCP Server (`src/server/resp-server.mjs`)

Read `ARCHITECTURE.md`, `src/storage/lsm-store.mjs`, and `package.json` first.

Implement a Redis-compatible RESP2/RESP3 TCP protocol server in `src/server/resp-server.mjs` backed by `LSMStore` (plus in-memory structures persisted cleanly or synced to `LSMStore` JSON/binary records):

## Requirements
- **Streaming RESP2/RESP3 Parser & Encoder** (`src/server/resp-codec.mjs`):
  - Handles partial TCP chunks, pipelined back-to-back commands, inline commands (e.g. `PING\r\n`), simple strings (`+`), errors (`-`), integers (`:`), bulk strings (`$`), arrays (`*`), RESP3 nulls (`_`), booleans (`#`), maps (`%`), sets (`~`), doubles (`,`).
  - Strict max bulk/array size guards against OOM/DoS payloads.
- **Supported Commands**:
  - Connection/Meta: `PING`, `ECHO`, `HELLO [2|3]`, `INFO`, `DBSIZE`, `FLUSHDB`, `COMMAND`, `QUIT`, `CLIENT SETNAME`.
  - Strings/KV (backed by `LSMStore`): `GET`, `SET [EX|PX|NX|XX]`, `MGET`, `MSET`, `DEL`, `EXISTS`, `INCR`, `INCRBY`, `DECR`, `DECRBY`, `APPEND`, `STRLEN`, `EXPIRE`, `TTL`, `PERSIST`, `KEYS`, `SCAN`.
  - Hashes: `HSET`, `HGET`, `HMGET`, `HGETALL`, `HDEL`, `HEXISTS`, `HLEN`.
  - Lists: `LPUSH`, `RPUSH`, `LPOP`, `RPOP`, `LLEN`, `LRANGE`.
  - Sorted Sets (ZSet): `ZADD`, `ZREM`, `ZSCORE`, `ZRANGE`, `ZREVRANGE`, `ZCARD`, `ZRANGEBYSCORE`.
  - Pub/Sub: `SUBSCRIBE`, `UNSUBSCRIBE`, `PUBLISH`, `PSUBSCRIBE`.
  - Transactions: `MULTI`, `EXEC`, `DISCARD` (atomic execution!).
- **Lifecycle**: clean `listen(port, host)`, `close()` destroying open sockets cleanly so tests exit immediately with zero dangling handles.
- `tests/resp-server.test.mjs`:
  - Codec unit tests with split byte-by-byte chunks, multi-command pipelining, RESP3 types, oversized frame rejection.
  - Real loopback TCP socket tests (`net.createConnection`) covering all command families, TTL expiration, `MULTI`/`EXEC`, Pub/Sub across 2 clients, pipelined batch of 200 commands, and persistence across `LSMStore` reopen.

Run `node --test tests/resp-server.test.mjs` and ensure exit code 0.
