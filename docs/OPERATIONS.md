# AegisDB Operations Handbook

AegisDB requires Node.js 24 or newer and has no npm dependencies. All timestamps in the TSDB API are integer milliseconds; PromQL wire results use seconds.

## Getting started

Install Node.js 24, then verify the checkout:

```sh
node --version
npm test
node src/cli/aegis-cli.mjs --help
```

Open both embedded engines in an ES module:

```js
import { LSMStore } from './src/storage/lsm-store.mjs';
import { TSDB } from './src/tsdb/tsdb.mjs';
import { HTTPServer } from './src/server/http-server.mjs';

const store = await LSMStore.open('./aegis-data', { syncOnWrite: true });
const tsdb = await TSDB.open('./aegis-data/tsdb');
const http = new HTTPServer(store, { tsdb });
await http.listen(8080, '127.0.0.1');

await store.put('greeting', 'hello');
console.log((await store.get('greeting')).toString());
await tsdb.ingest('cpu_usage', { host: 'local' }, Date.now(), 0.25);

// During shutdown, stop ingress first and close servers before their components.
await http.close();
await tsdb.close();
await store.close();
```

The CLI opens an LSM store in `--data` and a TSDB in the `tsdb` child directory:

```sh
node src/cli/aegis-cli.mjs --data ./aegis-data --exec '.put greeting hello'
node src/cli/aegis-cli.mjs --data ./aegis-data --exec '.get greeting'
node src/cli/aegis-cli.mjs --data ./aegis-data
```

Use `--format json` for automation and `--format csv` for tabular exports. The dashboard is at `http://127.0.0.1:8080/`, health is `/healthz`, readiness is `/readyz`, live SSE metrics are `/api/v1/events`, and Prometheus scraping uses `/metrics`. Set `authToken` on `HTTPServer` to require bearer authentication outside health/readiness probes.

## Configuration and tuning

Measure with the intended key sizes, value sizes, snapshot lifetimes, and read/write mix before changing defaults. Close stores after benchmark runs so background intervals do not influence later measurements.

### LSM memory, WAL, and cache

| Option | Default | Operational effect |
|---|---:|---|
| `writeBufferSize` (`maxMemTableSize`) | 4 MiB | Approximate active-MemTable threshold. Larger values reduce L0 flush frequency but increase heap use and WAL replay work. |
| `maxWalSize` (`maxWalFileSize`) | 64 MiB | Rotates the active WAL after the threshold. Rotation also freezes the MemTable. `Infinity` disables size-driven rotation. |
| `maxWalRecordSize` | 64 MiB | Rejects oversized logical records before writing and applies the same ceiling during recovery. |
| `maxWalReadFileSize` | At least 256 MiB | Bounds descriptor-based WAL recovery reads; the derived default also accommodates the rotation threshold and one framed maximum-size record. |
| `blockCacheSize` (`cacheSize`) | 8 MiB | LRU capacity for decoded, uncompressed SSTable blocks. Increase for read-heavy working sets; watch RSS and eviction rates. |
| `syncOnWrite` | `false` | `true` fsyncs each LSM WAL append batch before publication; lower throughput, stronger machine-crash durability. |
| `closeFlush` (`flushOnClose`) | `true` | Flush pending tables during close. With `false`, close syncs the WAL and recovery replays it next time. |
| `backgroundFlushIntervalMs` | 100 ms | Set 0, `backgroundFlush:false`, or `autoFlush:false` to disable periodic flushing. |
| `backgroundCompactionIntervalMs` | 200 ms | Set 0, `backgroundCompaction:false`, or `autoCompaction:false` to disable periodic compaction. |

The MemTable threshold is based on SkipList's approximate retained byte accounting, not an exact heap measurement. `store.stats().memory` separates active and immutable estimates. `store.stats().wal.recovery` records damaged suffixes found during replay.

With `syncOnWrite:true` and `groupCommit:true`, concurrent writes can share one WAL fsync. A write or group-sync failure rejects every caller in that group and truncates the WAL back to its original prefix; retry the complete application operations rather than assuming any member committed. If directory-lock release fails during close, the store retains its handle and lock ownership. Retry `store.close()` before reopening the directory instead of deleting `LOCK` manually.

### Compaction and SSTables

| Option | Default | Tuning guidance |
|---|---:|---|
| `l0FileTrigger` | 4 files | Lower values compact sooner, reducing read amplification at higher write amplification. Higher values delay compaction and increase lookup/scan candidates. |
| `numLevels` | 7 | Supported range is 2–7. Keep the default unless a measured layout requires fewer levels. |
| `l1MaxBytes` | 64 MiB | Base size budget for L1; deeper-level budgets use `levelMultiplier`. |
| `levelMultiplier` | 10 | Controls geometric level growth. |
| `targetFileSizeBase` | 2 MiB | Base output-file target; smaller files increase metadata/file-handle counts, larger files increase rewrite granularity. |
| `maxCompactionBytes` | 1600 MiB | Caps compaction input selection. |
| `maxGrandparentOverlapBytes` | 10 × target file size | Limits expansion from overlapping grandparent files. |
| `blockSize` | 4096 bytes | Minimum 64. Larger blocks reduce index overhead and improve sequential reads but increase point-read I/O/cache charge. |
| `restartInterval` | 16 entries | Prefix-compression restart frequency. Lower values improve in-block seeks at greater size cost. |
| `compression` | `'deflate'` | Deflate is retained only when smaller. Use `'none'` for CPU-sensitive or already-compressed values. |
| `bloomFalsePositiveRate` | 0.01 | Lower values use more bits and hashes to reduce unnecessary reads. |
| `verifyChecksums` | `true` | Verify compaction outputs. Keep enabled for recovery and production validation. |

Watch `stats().levels[*].compactionScore`, `flush.failures`, `compaction.failures`, `writeAmplification`, and `backgroundError`. `stats().blockCache.hitRate` is cumulative since the last cache statistics reset. Full compaction (`store.compact({ full:true })`) rewrites remaining levels and can temporarily require substantial free disk space.

### MVCC

`isolation` defaults to `SNAPSHOT_ISOLATION`; `SERIALIZABLE` adds point read/write and range-phantom validation. `mode` defaults to `OCC`; `PESSIMISTIC` adds per-key locks, deadlock detection, and `lockTimeout` (1000 ms default). Release snapshots and finish transactions promptly: the oldest active snapshot pins versions and delays reclamation. SQL statements do not automatically create multi-statement transactions; use `store.beginTransaction()` when that scope is required.

### TSDB retention and downsampling

| Option | Default | Operational effect |
|---|---:|---|
| `blockDurationMs` | 2 hours | Head time-span flush threshold and compaction adjacency base. |
| `outOfOrderWindowMs` | `blockDurationMs` | Maximum lateness relative to projected maximum head timestamp. Set 0 for strictly increasing ingestion. |
| `maxHeadSamples` (`maxSamples`, `sampleLimit`) | 100,000 | Head sample-count flush threshold. |
| `lookbackMs` | 5 minutes | Default instant-selector lookback. |
| `syncOnWrite` | `true` | Fsync each TSDB WAL write batch. |
| `retentionMs` | `Infinity` | Default whole-block retention. Expiration requires `applyRetention(nowMs)`. |
| `retentionTiers` | `[]` | Per-resolution `{ resolutionMs, retentionMs }` overrides; raw resolution is 0. |

Retention deletes only blocks whose `maxTime` is older than `nowMs - retentionMs`; it does not delete individual samples or automatically run on a timer. Invoke it on a controlled schedule with a fresh millisecond timestamp. Downsample before removing raw data:

```js
await tsdb.downsample({
  resolutionMs: 60_000,
  sourceResolutionMs: 0,
  aggregations: ['avg', 'min', 'max', 'sum', 'count'],
});
await tsdb.applyRetention(Date.now());
```

Rollups carry `__rollup__` and a nonzero `resolutionMs`. `query()` selects one resolution by default; `includeRollups:true` merges all resolutions. Downsampling is an explicit operation, so schedule it at a lag that accommodates late samples and rerun it when source data changes. Query the resulting block boundaries before shortening raw retention.

Flush, compaction, and retention failures require an explicit retry or restart; there is no automatic maintenance timer. If WAL reset fails after truncation, the flushed block remains active and the head is empty, so retrying `flush()` does not duplicate the samples. Compaction preserves durable replacements and waits for every parent removal; retention and compaction keep failed-to-remove blocks active. Reopen removes parents superseded by valid replacements. After any such error, verify representative queries and block counts before resuming scheduled maintenance.

## Backup, checkpoint, and restore

### LSM online checkpoint

`store.checkpoint(destination)` flushes MemTables, syncs the WAL, compacts the manifest, and copies or hard-links all referenced SSTables plus `CURRENT`, the manifest, and `CHECKPOINT`. The destination must be empty and different from the live store directory. Hard links are attempted first, with copy fallback on unsupported filesystems. Treat a hard-linked checkpoint as immutable: SSTables and manifests are designed to be immutable, but administrators must never edit either directory's files.

```js
const checkpoint = await store.checkpoint('./backups/lsm-2026-12-21');
console.log(checkpoint.sequence, checkpoint.files);
```

The CLI equivalent is `.checkpoint ./backups/lsm-2026-12-21`. `CHECKPOINT` is written and fsynced through a temporary file, renamed, and followed by a directory sync. A failed checkpoint removes copied files and `.tmp` staging files from the destination, leaving that same empty destination available for an exact retry. Copy the completed checkpoint to independent storage for protection against disk failure.

### Unified-engine checkpoints

`AegisEngine.checkpoint(destination)` creates an empty-destination snapshot containing `lsm/`, flushed `tsdb/`, optional `btree.agb` and `cdc/`, enabled search/graph/vector/RTree snapshots, `columns/`, and `engine.json`. Reopen that directory with the same component enablement options (notably `btree`, `cdc`, and vector dimension). Engine checkpoints are serialized with engine close, and `close()` persists the same auxiliary snapshots in the live directory. Capture uses a sibling `.checkpoint-tmp` staging directory followed by atomic rename; failed captures remove staging and leave the requested destination absent for retry. The CDC snapshot uses the completed LSM checkpoint sequence as its watermark: mirrored events above that sequence are excluded, direct events are retained, and consumer offsets are capped at the copied high-water mark. For an application-consistent view across independent LSM and TSDB writes, pause application writes before checkpointing.

### Verified full and incremental archives

`src/ops/backup.mjs` adds chain verification, per-file SHA-256/CRC32C checksums, optional AES-256-GCM payload encryption, incremental WAL suffixes and deletions, staged restore, and retention pruning. Full capture flushes TSDB and takes an LSM checkpoint while holding the relevant engine queues. Incremental capture syncs both WALs and records only changed files, append suffixes, and deleted paths. Every destination must be new or empty.

```js
import { BackupManager } from './src/ops/backup.mjs';
import { LSMStore } from './src/storage/lsm-store.mjs';
import { TSDB } from './src/tsdb/tsdb.mjs';

const backups = new BackupManager({
  store: engine.store,
  tsdb: engine.tsdb,
  directory: './backups',
  // Optional: key: Buffer.alloc(32, 7), keyId: 'nightly',
});
const full = await backups.full();
await engine.put('later-change', 'captured incrementally');
const incremental = await backups.incremental();
console.log((await backups.verify()).filesVerified);

const restored = await backups.restore('./restored-aegis', {
  backupDir: incremental.directory,
});
const restoredLSM = await LSMStore.open(restored.lsmDir);
const restoredTSDB = await TSDB.open(restored.tsdbDir);
// Validate application invariants before using the restore.
await restoredTSDB.close();
await restoredLSM.close();
```

Supply the same `key`, `keyId`, or an equivalent `EnvelopeCrypto` instance to verification and restore when encryption is enabled. A crypto facade backed by a `KeyRing` may rotate its active key between full and incremental captures; retain every referenced historical version so the verifier can decrypt each manifest's recorded `keyId`. An incomplete ring fails authentication before restore publication and leaves no destination or staging artifacts. `verifyBackup()` authenticates the manifest and every archived payload before replay. `restoreBackup()` can target the full backup or any incremental and returns the ordered `chain`, `lsmDir`, and `tsdbDir`; the restored files are independent of the source. `pruneBackups(root, retainFull)` retains the newest full chains and every incremental belonging to them.

Creation and restore publish through a sibling `.backup-tmp` staging directory. Failures remove staging and leave the requested destination absent; a nonempty live destination is never replaced. Keep the entire parent directory structure because incremental manifests resolve their parent by relative directory name. Copy verified archives to independent storage for disk-failure protection.

### Coordinated LSM + TSDB backup

The LSM checkpoint does not include TSDB blocks, TSDB tombstones, or `head.wal`. The verified backup manager above automates this combined capture; the manual procedure remains useful when copying files directly. For a consistent combined backup:

1. Stop HTTP, RESP, CLI, and application writes and wait for in-flight ingestion.
2. Call `await tsdb.flush()` so head samples become a persistent block.
3. Create the LSM checkpoint with `await store.checkpoint(lsmDestination)`.
4. Close the TSDB with `await tsdb.close()` to sync and close its WAL.
5. Copy the TSDB directory recursively (`head.wal`, `tombstones.json` when present, and every `block-*` directory) to a new empty destination.
6. Record both checkpoint locations together. Reopen the live TSDB before resuming writes.
7. Reopen the backup in a separate process and validate representative LSM reads and TSDB queries before marking the backup successful.

Keeping the LSM store open while TSDB files are copied is valid only if the restored system is intended to represent the TSDB flush/LSM checkpoint sequence established above. For the simplest whole-system restore, close both engines before copying.

### Restore into a new directory

1. Stop every process using the target directories. Never restore over a running store.
2. Preserve the current directories by renaming them for forensic comparison; use new empty restore paths.
3. Copy the checkpoint's SSTables, selected `MANIFEST-*`, `CURRENT`, and `CHECKPOINT` into the LSM restore path. Copy all files listed in the checkpoint's `files` array; do not add stale SSTables from another generation.
4. Copy the complete backed-up TSDB directory into its restore path.
5. Open both engines normally. LSM recovery rebuilds state from the manifest; TSDB validates every block and replays any valid `head.wal` records.
6. Verify the LSM `lastSequence`, expected keys/ranges, TSDB series counts, block counts, and representative latest/range results before reopening network ingress.
7. Keep the pre-restore directories until the replacement has passed application-level validation.

## Corruption recovery

Make a byte-for-byte copy of the affected directory before any repair. Recovery commands below operate on explicit files and should target a forensic copy where possible.

### WAL and manifest damage

Inspect without modifying the WAL:

```sh
node src/cli/aegis-cli.mjs --data ./aegis-data --exec '.inspect-wal ./aegis-data/000007.wal'
```

`WALReader` stops at the first damaged logical record and reports `corruptedOffset`, `validOffset`, `fileSize`, `recoveredRecords`, `droppedFragments`, and `reason`. Default non-strict LSM opening replays complete preceding records and fsyncs truncation to `validOffset`; strict `WALReader` use throws `WALCorruptionError` instead. Recovery also derives a sequence watermark from SSTable metadata and skips operations already flushed, so a stale WAL segment left by a crash cannot overwrite newer SSTable values. To perform the same bounded repair explicitly:

```js
import { WALReader } from './src/storage/wal.mjs';
const reader = new WALReader('./forensic-copy/000007.wal');
const before = await reader.readAll({ strict: false });
console.log(before.diagnostics);
if (before.diagnostics.reason !== null) console.log(await reader.truncateToValid());
```

Consequences:

- A torn or corrupt suffix loses all records from the first damaged logical record onward. Do not interpret the repaired WAL as proof that no writes were lost; compare the recovered sequence with external application records.
- Damage in the middle cannot be skipped safely. Restore a checkpoint or reconstruct later records from a trusted source.
- `ManifestLog.recover()` similarly truncates a damaged physical tail before applying JSON `VersionEdit` records. Invalid JSON or file metadata in a complete frame still requires checkpoint restoration/manual format repair.
- TSDB `head.wal` uses independent length/CRC frames. `TSDB.open()` truncates its first malformed suffix automatically and reports `walDiscardedBytes` and `walRecoveredRecords` in `stats()`.

After repair, flush and checkpoint immediately, then compare sequence counts and application invariants.

### SSTable damage

Inspect a file while the owning store is closed:

```sh
node src/cli/aegis-cli.mjs --data ./aegis-data --exec '.inspect-sst ./aegis-data/000009.sst'
```

`SSTableReader.verifyChecksum()` validates the footer, metadata, filter, index, and every data block. `SSTableChecksumError` identifies block type, offset, and expected/actual CRC; `SSTableFormatError` covers malformed handles, metadata, ordering, and sizes. A manifest-referenced damaged SSTable cannot be safely skipped because that would silently lose key ranges.

1. Restore the same numbered file from a checkpoint whose `CURRENT`/manifest generation references it, or restore the complete checkpoint.
2. If the file is unreferenced garbage from an interrupted write, confirm that no live manifest references its file number before quarantining it. `VersionSet.deleteObsoleteFiles()` performs normal unreferenced-file cleanup after readers close.
3. Never renumber an SSTable or edit base64 keys/CRC fields to force acceptance. Rebuild from valid MemTables/WALs or a checkpoint instead.
4. Open the store, run point/range validation, run compaction with `verifyChecksums:true`, and create a fresh checkpoint.

### TSDB block damage

`PersistentBlock.open()` validates `meta.json`, `index.bin`, `chunks.bin`, both index/chunk CRCs, each Gorilla chunk, contiguous series IDs, and metadata/sample counts. A bad block fails TSDB opening. Restore that `block-<id>` directory and matching metadata from backup. If no backup exists, quarantining the block permits opening the remaining data but permanently loses that block's series/time range; record this explicitly and re-ingest from the source where possible.

## Monitoring and Prometheus

`HTTPServer.prometheus()` exports:

- `aegis_http_requests_total{method,route,status}`, `aegis_http_errors_total`, `aegis_http_requests_in_flight`, and the `aegis_http_request_duration_seconds` histogram;
- `aegis_sse_connections`, process RSS and uptime;
- `aegis_lsm_level_files{level}`, `aegis_lsm_level_bytes{level}`, compaction totals, and block-cache hit/miss totals;
- `aegis_tsdb_series` and `aegis_tsdb_samples`;
- when governance is configured, `aegis_governance_*` admission/rejection/completion counters, rate/quota/load-shed totals, slow-query counters, circuit state, in-flight operations, and memory gauges.

A minimal scrape configuration:

```yaml
scrape_configs:
  - job_name: aegis-db
    static_configs:
      - targets: ['127.0.0.1:8080']
```

Example alert rules (tune thresholds to the deployment):

```yaml
groups:
  - name: aegis-db
    rules:
      - alert: AegisDBDown
        expr: up{job="aegis-db"} == 0
        for: 2m
        labels: { severity: critical }
        annotations:
          summary: AegisDB scrape target is unavailable
      - alert: AegisDBHTTPServerErrors
        expr: rate(aegis_http_errors_total[5m]) > 0.1
        for: 5m
        labels: { severity: warning }
        annotations:
          summary: AegisDB is returning repeated 5xx responses
      - alert: AegisDBHighP99Latency
        expr: histogram_quantile(0.99, sum by (le) (rate(aegis_http_request_duration_seconds_bucket[5m]))) > 0.5
        for: 10m
        labels: { severity: warning }
        annotations:
          summary: AegisDB HTTP P99 exceeds 500 ms
      - alert: AegisDBL0Backlog
        expr: aegis_lsm_level_files{level="0"} > 8
        for: 10m
        labels: { severity: warning }
        annotations:
          summary: L0 remains above twice the default compaction trigger
      - alert: AegisDBLowBlockCacheHitRate
        expr: rate(aegis_lsm_block_cache_hits_total[15m]) / clamp_min(rate(aegis_lsm_block_cache_hits_total[15m]) + rate(aegis_lsm_block_cache_misses_total[15m]), 0.001) < 0.8
        for: 15m
        labels: { severity: info }
        annotations:
          summary: LSM block-cache hit rate is below 80 percent
      - alert: AegisDBHighMemory
        expr: aegis_process_resident_memory_bytes > 1073741824
        for: 15m
        labels: { severity: warning }
        annotations:
          summary: AegisDB RSS exceeds 1 GiB
```

During incident response, inspect `/api/v1/stats` for `backgroundError`, flush/compaction failures, WAL recovery diagnostics, immutable-table backlog, oldest active snapshot, and TSDB discarded WAL bytes. Alert thresholds based on cumulative counters should use `rate()` or `increase()` as above; cache and level metrics are gauges/counters exported from point-in-time store statistics.

## Tests and benchmarks

```sh
npm test
node --test tests/evo-integration-cycle-17.test.mjs
node --test tests/docs.test.mjs
node benchmarks/run-all.mjs --quick --output-dir ./tmp/benchmark-results
node benchmarks/run-all.mjs --full --output-dir ./tmp/benchmark-results-full
node benchmarks/optimization-profile.mjs
```

Without `--output-dir`, `benchmarks/run-all.mjs --quick` regenerates `benchmarks/REPORT.md` and `benchmarks/results/latest.json`. The commands above instead write `REPORT.md` and `results/latest.json` beneath the selected temporary output directory, preserving checked-in measurements; remove those temporary directories after inspection. Each run covers YCSB A–F, TSDB compression/ingest/query, and clean/faulty deterministic Raft results. Reports are machine-local measurements; retain runtime, operating system, seed, and command when comparing runs. The optimization profile measures selected hot paths rather than end-to-end database throughput.
