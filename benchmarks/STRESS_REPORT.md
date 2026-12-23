# AegisDB Realistic Stress Report

- Mode: **full**
- Generated: 2026-12-22T10:46:05.386Z
- Runtime: v24.18.0 on win32/x64
- Deterministic seed: 714261

Latencies are milliseconds. Cache rates are exact fractions, and memory deltas are signed bytes.

## Cold-disk YCSB and Workload E soak

10000 records × 1536 value bytes; 20000 uniform reads with a 131072-byte block cache. Data reached L4.

| Reads/sec | P50 | P95 | P99 | Max | Cache hit rate | Block read amp. | Write amp. |
|---|---:|---:|---:|---:|---:|---:|---:|
| 11595.600 | 0.071 | 0.133 | 0.390 | 1.743 | 0.007400 | 0.993 | 3.035 |

| Stage | Read bytes | Write bytes | Read amp. | Write amp. |
|---|---:|---:|---:|---:|
| wal | 0 | 15652876 | 0 | 1.009 |
| flush | 0 | 15718781 | 0 | 1.013 |
| compaction | 15693203 | 15727547 | 1.011 | 1.013 |

| Level | SSTables | Bytes |
|---|---:|---:|
| L0 | 1 | 25578 |
| L1 | 2 | 138933 |
| L2 | 9 | 938709 |
| L3 | 42 | 4171648 |
| L4 | 103 | 10478257 |
| L5 | 0 | 0 |
| L6 | 0 | 0 |

Workload E completed 10000 scans in 5 epochs. Heap assessment: **plateau** (-2054640 bytes from first-epoch start to last-epoch end; tolerance ±16777216).

| Epoch | Scans | P50 | P95 | P99 | Max | Heap delta | RSS delta | Cache hit rate |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 2000 | 0.735 | 1.469 | 2.147 | 3.973 | 1040176 | 21676032 | 0.005881 |
| 2 | 2000 | 0.641 | 1.524 | 2.201 | 3.784 | -8512920 | 6828032 | 0.005993 |
| 3 | 2000 | 0.632 | 1.515 | 2.283 | 4.458 | 11263176 | 3436544 | 0.006467 |
| 4 | 2000 | 0.615 | 1.537 | 2.205 | 3.915 | -2056072 | 7962624 | 0.010768 |
| 5 | 2000 | 0.654 | 1.568 | 2.222 | 3.766 | -1681576 | -999424 | 0.008523 |

## Large-scale TSDB

64 series × 1000 samples = 64000 samples. Cold queries are reported once; percentiles use warm queries only.

| Query | Count | Cold | Warm P50 | Warm P95 | Warm P99 | Warm Max |
|---|---:|---:|---:|---:|---:|---:|
| Instant | 200 | 1.357 | 0.008 | 0.030 | 0.059 | 0.149 |
| Range aggregation | 200 | 7.240 | 0.353 | 0.585 | 0.744 | 0.882 |

Root cause: Head range selection previously copied and sorted every historical sample per series on every query. Timestamp order is maintained on ingest; range and instant lookup now use binary-search boundaries.

## Saturated Raft

| Network | Operations | In-flight limit | Observed maximum | Virtual commits/sec | Wall commits/sec | P50 | P95 | P99 | Max |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| clean | 500/500 | 64 | 64 | 12500 | 1132.806 | 5 | 7 | 7 | 7 |
| faulty | 500/500 | 64 | 64 | 6410.256 | 1094.954 | 9 | 14 | 14 | 14 |

The saturated driver submits the next operation as soon as a completion opens a window slot; it uses no fixed pacing delay.
