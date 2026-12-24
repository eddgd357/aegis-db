# AegisDB Benchmark Report

- Mode: **quick**
- Generated: 2026-12-24T03:29:20.491Z
- Runtime: v24.18.0 on win32/x64
- Deterministic input seed: 714261

All latencies are milliseconds. Cache hit rate and commit ratio are fractions in (0, 1]. RSS and heap columns are absolute memory deltas in bytes.

## YCSB workloads

| Workload | Description | Ops/sec | P50 | P95 | P99 | Max | Write amp. | Cache hit | RSS delta | Heap delta |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A | Update-heavy | 37184.397 | 0.024 | 0.057 | 0.102 | 0.125 | 1.416 | 1 | 471040 | 660720 |
| B | Read-mostly | 61667.489 | 0.008 | 0.053 | 0.135 | 0.278 | 2.516 | 0.985 | 729088 | 634976 |
| C | Read-only | 114547.537 | 0.007 | 0.012 | 0.021 | 0.092 | 1 | 0.990 | 90112 | 521488 |
| D | Read-latest | 81353.726 | 0.008 | 0.058 | 0.087 | 0.089 | 2.674 | 0.986 | 1048576 | 670520 |
| E | Short range scan | 18543.931 | 0.034 | 0.158 | 0.277 | 0.793 | 2.668 | 0.990 | 2965504 | 413280 |
| F | Read-modify-write | 21435.768 | 0.030 | 0.140 | 0.185 | 0.760 | 2.176 | 0.974 | 20480 | 1290040 |

Operation counts and distributions for every workload are available in `results/latest.json`. Read-only write amplification is reported as the neutral value 1.

### YCSB throughput (ops/sec)

```text
Workload A   | ##########...................... 37184.397
Workload B   | #################............... 61667.489
Workload C   | ################################ 114547.537
Workload D   | #######################......... 81353.726
Workload E   | #####........................... 18543.931
Workload F   | ######.......................... 21435.768
```

### YCSB P99 latency (ms)

```text
Workload A   | ############.................... 0.102
Workload B   | ################................ 0.135
Workload C   | ##.............................. 0.021
Workload D   | ##########...................... 0.087
Workload E   | ################################ 0.277
Workload F   | #####################........... 0.185
```

## TSDB

Multi-series input: 6 series × 64 samples = 384 samples.

| Measurement | Value |
|---|---:|
| Sustained ingest (samples/sec) | 61041.521 |
| Ingest duration (ms) | 6.291 |
| Gorilla compressed bytes/sample | 8.487 |
| Gorilla compression ratio (raw/compressed) | 1.885 |
| Instant query P50/P95/P99/max (ms) | 0.029 / 1.323 / 1.323 / 1.323 |
| Range aggregation P50/P95/P99/max (ms) | 0.051 / 6.047 / 6.047 / 6.047 |

### TSDB query P99 latency (ms)

```text
Instant      | #######......................... 1.323
Range agg.   | ################################ 6.047
```

## Deterministic Raft simulation

| Network | Committed | Virtual commits/sec | Wall commits/sec | Simulation speed (virtual ms/wall ms) | Events/sec | Commit P99 (virtual ms) |
|---|---:|---:|---:|---:|---:|---:|
| clean | 20/20 | 104.167 | 1838.658 | 17.651 | 28407.263 | 5 |
| faulty | 20/20 | 104.167 | 2516.135 | 24.155 | 41390.416 | 13 |

The faulty scenario injects deterministic packet loss, duplication, reordering, and variable latency. Raft safety invariants are checked before each result is emitted.

### Raft virtual consensus throughput (commits/sec)

```text
clean        | ################################ 104.167
faulty       | ################################ 104.167
```
