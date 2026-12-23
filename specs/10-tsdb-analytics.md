# Task 10: TSDB Window Aggregators, Histograms & Anomaly Detection (`src/tsdb/analytics.mjs`)

Read `ARCHITECTURE.md` and `src/tsdb/tsdb.mjs` first.

Implement a comprehensive streaming & batch time-series analytics module in `src/tsdb/analytics.mjs`:

## Requirements
- **Windowing**:
  - `tumblingWindow(samples, windowMs, alignOrigin)` and `slidingWindow(samples, windowMs, stepMs)` producing deterministic `[windowStart, windowEnd, items]` buckets.
- **Counter / Rate Functions (Prometheus-semantics with reset handling!)**:
  - `rate(samples, rangeMs)` and `irate(samples)` handling counter resets cleanly (when `v[i] < v[i-1]`, treat `v[i]` as accumulated delta after reset) and linear boundary extrapolation for `rate`.
  - `increase(samples, rangeMs)`, `delta(samples, rangeMs)`, `deriv(samples)` (ordinary least-squares linear regression slope).
- **Aggregations**:
  - `sum`, `avg`, `min`, `max`, `count`, `stddev`, `variance`, `sumOverTime`, `avgOverTime`, `quantileOverTime(q, samples)`.
  - `histogramQuantile(q, buckets)` implementing Prometheus linear interpolation across cumulative `le` buckets (including `+Inf` fallback, unsorted buckets, non-monotonic clamping, empty bucket handling).
  - **Streaming T-Digest or P-Square quantile estimator** (`StreamingQuantileEstimator`) for approximate streaming P50/P95/P99 in bounded memory.
- **Smoothing & Forecasting**:
  - `movingAverage(samples, windowSize)` (SMA), `exponentialMovingAverage(samples, alpha)` (EMA), `holtWinters(samples, { alpha, beta, gamma, seasonLength, forecastSteps })` (triple exponential smoothing).
- **Anomaly Detection**:
  - `zScoreAnomalies(samples, { windowSize, threshold })` (rolling z-score flagging spikes/dips).
  - `madAnomalies(samples, { windowSize, threshold })` (robust Median Absolute Deviation detector immune to outlier masking).
  - `ewmaControlChart(samples, { alpha, sigma })`.
- `tests/tsdb-analytics.test.mjs`:
  - Counter reset handling in `rate`/`irate`/`increase` with hand-verified numeric outputs.
  - `deriv` exact slope on linear series with noise tolerance.
  - `histogramQuantile` edge cases (`q=0`, `q=0.5`, `q=0.95`, `q=0.99`, `q=1`, missing `+Inf`, single bucket, non-monotonic counts).
  - `holtWinters` seasonal forecast accuracy on synthetic sine + trend data.
  - `zScoreAnomalies` and `madAnomalies` catching injected 10-sigma spikes with zero false positives on clean baseline.
  - `StreamingQuantileEstimator` accuracy vs exact sort percentiles over 10,000 samples.

Run `node --test tests/tsdb-analytics.test.mjs` and ensure exit code 0.
