# Evolution Task: Key Rotation & Audit Chain Verification

Inspect `src/security/envelope-crypto.mjs`, `src/security/rbac.mjs`, `src/cli/aegis-cli.mjs`, `docs/API_REFERENCE.md`, and `tests/security.test.mjs`.
Implement:
1. Seamless key rotation helpers in `src/security/envelope-crypto.mjs` (preserving full compatibility with existing single-key callers and ciphertexts): register a new active key version, re-wrap DEKs without re-encrypting large payloads, verify decrypt across old/new versions, and refuse retired/unknown versions cleanly.
2. A CLI command `.verify-audit <path>` in `src/cli/aegis-cli.mjs` verifying hash-chained audit logs (reporting exact tampered/truncated line number and returning non-zero exit code under `--exec`).
3. Write thorough tests in `tests/crypto-key-rotation.test.mjs` covering rotation, re-wrap, tamper detection, wrong-key failure, CLI exit codes, and zero regressions.
4. Update `docs/API_REFERENCE.md` so `tests/docs.test.mjs` passes. Do NOT touch `.github/` or `scripts/`. Run `npm test` until exit code 0.