# Evolution Task: Binary RPC Protocol & Client SDK (Cycle 4)

Read `ARCHITECTURE.md`, `src/storage/crc32.mjs`, and `src/storage/lsm-store.mjs`.

Implement a framed multiplexed binary RPC subsystem in `src/rpc/`:
- `src/rpc/protocol.mjs`: length-prefixed binary frame codec (`magic | version | flags | streamId | opCode | payloadLen | payload | crc32c`), streaming decoder handling fragmented/coalesced TCP chunks, optional compression flag, and max-frame DoS guard.
- `src/rpc/rpc-server.mjs`: TCP server exposing `KV`, `BATCH`, `SCAN`, `PING`, and `STATS` RPC handlers over `LSMStore`, supporting concurrent in-flight multiplexed requests, backpressure, and graceful shutdown.
- `src/rpc/rpc-client.mjs`: Client SDK with multiplexed stream IDs, request timeouts, connection pool, exponential backoff retries, circuit breaker, and clean `close()`.
- `tests/rpc.test.mjs`: loopback stress tests with 500 concurrent out-of-order multiplexed calls, split-byte chunk decoding, CRC tamper rejection, timeout cancellation, and server-restart reconnect tests.

Run `node --test tests/rpc.test.mjs` until exit code 0.