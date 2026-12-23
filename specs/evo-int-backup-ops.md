# Evolution Task: Backup, Incremental Archiving & Disaster Recovery

Read `ARCHITECTURE.md`, `src/storage/lsm-store.mjs`, `src/storage/wal.mjs`, `src/tsdb/tsdb.mjs`, and `src/security/envelope-crypto.mjs`.

Implement a zero-dependency operations & disaster-recovery module in `src/ops/backup.mjs`:
- Full point-in-time backup bundling `LSMStore` checkpoint + `TSDB` blocks + checksummed `backup-manifest.json` (SHA-256 + CRC32C per file, sequence watermarks, optional AES-256-GCM encryption via `EnvelopeCrypto`).
- Incremental WAL/block archive capture and ordered replay/restore into a fresh directory.
- Integrity verifier (`verifyBackup(dir)`) catching missing files, bitflips, wrong encryption keys, and truncated manifests.
- Retention pruner keeping the last N full backups plus dependent incremental chains safely.
- Write thorough tests in `tests/backup-ops.test.mjs` covering full backup/restore equivalence, incremental chain restore across multiple checkpoints, encrypted backup roundtrip, bitflip corruption detection, and retention pruning.

Run `node --test tests/backup-ops.test.mjs` and `npm test` until exit code 0.