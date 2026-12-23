# AegisDB Benchmark Report

- Mode: **quick**
- Generated: 2026-12-22T05:22:13.003Z
- Runtime: v24.18.0 on win32/x64
- Deterministic input seed: 714261

All latencies are milliseconds. Cache hit rate and commit ratio are fractions in (0, 1]. RSS and heap columns are absolute memory deltas in bytes.

## YCSB workloads

| Workload | Description | Ops/sec | P50 | P95 | P99 | Max | Write amp. | Cache hit | RSS delta | Heap delta |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A | Update-heavy | 26550.552 | 0.032 | 0.107 | 0.134 | 0.196 | 1.416 | 1 | 282624 | 539032 |
| B | Read-mostly | 50030.018 | 0.008 | 0.082 | 0.261 | 0.431 | 2.516 | 0.985 | 434176 | 575200 |
| C | Read-only | 111049.417 | 0.007 | 0.012 | 0.023 | 0.110 | 1 | 0.990 | 167936 | 500968 |
| D | Read-latest | 68068.886 | 0.008 | 0.079 | 0.114 | 0.121 | 2.674 | 0.986 | 937984 | 864152 |
| E | Short range scan | 18141.248 | 0.033 | 0.116 | 0.328 | 0.816 | 2.668 | 0.990 | 2928640 | 871496 |
| F | Read-modify-write | 20838.109 | 0.030 | 0.107 | 0.133 | 1.087 | 2.176 | 1 | 81920 | 1456936 |

Operation counts and distributions for every workload are available in `results/latest.json`. Read-only write amplification is reported as the neutral value 1.

### YCSB throughput (ops/sec)

```text
Workload A   | ########........................ 26550.552
Workload B   | ##############.................. 50030.018
Workload C   | ################################ 111049.417
Workload D   | ####################............ 68068.886
Workload E   | #####........................... 18141.248
Workload F   | ######.......................... 20838.109
```

### YCSB P99 latency (ms)

```text
Workload A   | #############................... 0.134
Workload B   | #########################....... 0.261
Workload C   | ##.............................. 0.023
Workload D   | ###########..................... 0.114
Workload E   | ################################ 0.328
Workload F   | #############................... 0.133
```

## TSDB

Multi-series input: 6 series × 64 samples = 384 samples.

| Measurement | Value |
|---|---:|
| Sustained ingest (samples/sec) | 45078.359 |
| Ingest duration (ms) | 8.518 |
| Gorilla compressed bytes/sample | 8.487 |
| Gorilla compression ratio (raw/compressed) | 1.885 |
| Instant query P50/P95/P99/max (ms) | 0.030 / 1.206 / 1.206 / 1.206 |
| Range aggregation P50/P95/P99/max (ms) | 0.098 / 6.308 / 6.308 / 6.308 |

### TSDB query P99 latency (ms)

```text
Instant      | ######.......................... 1.206
Range agg.   | ################################ 6.308
```

## Deterministic Raft simulation

| Network | Committed | Virtual commits/sec | Wall commits/sec | Simulation speed (virtual ms/wall ms) | Events/sec | Commit P99 (virtual ms) |
|---|---:|---:|---:|---:|---:|---:|
| clean | 20/20 | 104.167 | 408.080 | 3.918 | 6304.836 | 5 |
| faulty | 20/20 | 104.167 | 443.932 | 4.262 | 7302.689 | 13 |

The faulty scenario injects deterministic packet loss, duplication, reordering, and variable latency. Raft safety invariants are checked before each result is emitted.

### Raft virtual consensus throughput (commits/sec)

```text
clean        | ################################ 104.167
faulty       | ################################ 104.167
```
