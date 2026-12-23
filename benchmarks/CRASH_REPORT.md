# AegisDB Crash-Endurance Report

- Date: 2026-12-24 (UTC+8)
- Runtime: Node.js v24.18.0 on win32/x64
- Harness: `node benchmarks/crash-endurance.mjs --duration-sec 60 --ops-per-cycle 500 --concurrency 12 --report benchmarks/results/crash-endurance.json`
- Mode: `syncOnWrite: true`, `groupCommit: true`, `groupCommitMaxBatch: 64`, `writeBufferSize: 64 KiB`, concurrent puts/deletes + periodic flushes

## Summary

| Metric | Value |
|---|---:|
| Cycles completed | **100** |
| Real OS hard kills | **100** |
| Total elapsed time | **60,381 ms** (~60.4 s) |
| Kill delay window | 132 – 449 ms |
| Recovery + verify cycle time (avg / P50 / P95 / max) | 580 / 588 / 735 / 788 ms |
| Cumulative WAL records replayed across restarts | **20,688** |
| In-flight writes verified via pre-logged `PENDING` intents | **579** |
| Final acknowledged keys verified | **80 / 80** |
| Lost keys / corrupted values / sequence rollbacks / phantoms | **0** |

## Verification invariant

Each worker cycle logs a `fsync`-backed `PENDING` intent before calling `store.put` / `store.delete`, and logs an `ACK` record with the returned sequence number only after `LSMStore` confirms durable WAL `fsync` completion. After the parent process forcefully terminates the worker (`taskkill /T /F` on Windows, `SIGKILL` on POSIX), it removes the stale advisory lock, reopens `LSMStore`, and checks every key:

- Acknowledged keys must exist with `entry.seq >= expected.seq`.
- If `entry.seq === expected.seq`, `type` and UTF-8 value must match byte for byte.
- If `entry.seq > expected.seq`, the entry must match a pre-logged un-acked `PENDING` intent for that key in the killed cycle.
- Un-acked keys must either be absent or match a pre-logged `PENDING` intent from that cycle.

Raw per-cycle records are saved in [`results/crash-endurance.json`](results/crash-endurance.json).

## Related group-commit measurement

Measured with `syncOnWrite: true`, 1 KiB values:

| Workload | Elapsed | Throughput | WAL `fsync` calls | Group commits |
|---|---:|---:|---:|---:|
| Serial (`groupCommit=false`, `c=1`, 200 ops) | 408.5 ms | 490 puts/s | 200 | 0 |
| Concurrent (`groupCommit=false`, `c=32`, 640 ops) | 1,292.3 ms | 495 puts/s | 640 | 0 |
| Concurrent (`groupCommit=true`, `c=32`, 640 ops) | **64.3 ms** | **9,950 puts/s** (**20.1x**) | **20** | **20** |

## Limits

This harness verifies real OS process termination against the local filesystem. It does not simulate hardware power-cut write-cache reordering, kernel panics, or multi-host network partitions. To run longer soak tests (for example, 4 hours):

```sh
node benchmarks/crash-endurance.mjs --duration-sec 14400 --report logs/endurance.json
```
