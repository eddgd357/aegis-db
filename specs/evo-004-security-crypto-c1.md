# Evolution Task: Security, Encryption-at-Rest & RBAC (Cycle 1)

Read `ARCHITECTURE.md`, `src/storage/crc32.mjs`, and `src/server/http-server.mjs`.

Implement zero-dependency security primitives in `src/security/` using `node:crypto`:
- `src/security/envelope-crypto.mjs`: AES-256-GCM authenticated encryption for WAL/SSTable payloads, HKDF/scrypt key derivation, versioned key ring with zero-downtime key rotation, tamper detection, and envelope metadata headers.
- `src/security/rbac.mjs`: users, roles, password hashing via `crypto.scrypt` + timing-safe comparison, scoped permissions (`kv:read`, `kv:write`, `sql:query`, `tsdb:ingest`, `admin:compact`, key-prefix glob ACLs), signed HMAC/Ed25519 session tokens with expiry/revocation, and immutable audit log ring/file writer with hash-chain integrity verification.
- `tests/security.test.mjs`: encryption roundtrip, wrong-key/bitflip/nonce-tamper rejection, multi-key rotation, RBAC allow/deny matrix, token expiry/revocation, and hash-chain tamper detection tests.

Run `node --test tests/security.test.mjs` until exit code 0.