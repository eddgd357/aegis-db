# HNSW Vector Benchmark Report

- Mode: **quick**
- Generated: 2026-12-24T01:10:37.494Z
- Runtime: v24.18.0 on win32/x64
- Deterministic input seed: 714261
- HNSW parameters: M=16, efConstruction=160, efSearch=100

Exact brute-force kNN supplies ground truth for recall@10. Recall is the mean per-query intersection with the exact top 10 IDs. Search QPS excludes dataset generation, index construction, warmups, and snapshots. All durations and latencies are milliseconds.

## Throughput, build time, and recall

| Dimension | Metric | Vectors | Queries | HNSW build | HNSW QPS | Exact QPS | QPS speedup | Recall@10 |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 8D | cosine | 350 | 32 | 28.662 | 11718.178 | 18025.123 | 0.650× | 1 |
| 8D | l2 | 350 | 32 | 25.093 | 24632.438 | 23161.552 | 1.064× | 1 |
| 8D | dot | 350 | 32 | 19.123 | 25250.533 | 25354.568 | 0.996× | 1 |
| 32D | cosine | 350 | 32 | 23.017 | 18555.027 | 20291.693 | 0.914× | 1 |
| 32D | l2 | 350 | 32 | 22.734 | 19583.843 | 19049.887 | 1.028× | 1 |
| 32D | dot | 350 | 32 | 19.654 | 18795.888 | 21340.447 | 0.881× | 1 |
| 128D | cosine | 350 | 32 | 39.819 | 11188.029 | 12483.420 | 0.896× | 1 |
| 128D | l2 | 350 | 32 | 28.804 | 13939.104 | 16093.341 | 0.866× | 1 |
| 128D | dot | 350 | 32 | 35.107 | 12374.802 | 14528.944 | 0.852× | 1 |

## Search latency

| Dimension | Metric | Engine | P50 | P95 | P99 | Max |
|---:|---|---|---:|---:|---:|---:|
| 8D | cosine | HNSW | 0.070 | 0.174 | 0.312 | 0.312 |
| 8D | cosine | Exact | 0.043 | 0.121 | 0.192 | 0.192 |
| 8D | l2 | HNSW | 0.039 | 0.055 | 0.055 | 0.055 |
| 8D | l2 | Exact | 0.040 | 0.048 | 0.135 | 0.135 |
| 8D | dot | HNSW | 0.037 | 0.045 | 0.107 | 0.107 |
| 8D | dot | Exact | 0.038 | 0.045 | 0.075 | 0.075 |
| 32D | cosine | HNSW | 0.054 | 0.056 | 0.064 | 0.064 |
| 32D | cosine | Exact | 0.047 | 0.050 | 0.114 | 0.114 |
| 32D | l2 | HNSW | 0.050 | 0.058 | 0.063 | 0.063 |
| 32D | l2 | Exact | 0.050 | 0.070 | 0.077 | 0.077 |
| 32D | dot | HNSW | 0.050 | 0.065 | 0.135 | 0.135 |
| 32D | dot | Exact | 0.044 | 0.067 | 0.103 | 0.103 |
| 128D | cosine | HNSW | 0.089 | 0.093 | 0.108 | 0.108 |
| 128D | cosine | Exact | 0.075 | 0.082 | 0.205 | 0.205 |
| 128D | l2 | HNSW | 0.071 | 0.076 | 0.087 | 0.087 |
| 128D | l2 | Exact | 0.058 | 0.073 | 0.168 | 0.168 |
| 128D | dot | HNSW | 0.081 | 0.083 | 0.085 | 0.085 |
| 128D | dot | Exact | 0.069 | 0.070 | 0.071 | 0.071 |

## Snapshot persistence

| Dimension | Metric | Bytes | Save time | Load time | Round-trip verified |
|---:|---|---:|---:|---:|---|
| 8D | cosine | 98408 | 7.887 | 2.902 | yes |
| 8D | l2 | 97631 | 4.965 | 1.484 | yes |
| 8D | dot | 97400 | 5.445 | 1.377 | yes |
| 32D | cosine | 272584 | 7.048 | 2.601 | yes |
| 32D | l2 | 269194 | 6.733 | 2.166 | yes |
| 32D | dot | 271848 | 5.425 | 2.345 | yes |
| 128D | cosine | 940833 | 11.332 | 4.303 | yes |
| 128D | l2 | 937097 | 9.834 | 4.367 | yes |
| 128D | dot | 940141 | 9.848 | 4.218 | yes |
