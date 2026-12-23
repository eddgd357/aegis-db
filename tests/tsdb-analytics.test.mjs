import test from 'node:test';
import assert from 'node:assert/strict';

import {
  StreamingQuantileEstimator,
  avg,
  avgOverTime,
  count,
  delta,
  deriv,
  ewmaControlChart,
  exponentialMovingAverage,
  histogramQuantile,
  holtWinters,
  increase,
  irate,
  madAnomalies,
  max,
  min,
  movingAverage,
  quantileOverTime,
  rate,
  slidingWindow,
  stddev,
  sum,
  sumOverTime,
  tumblingWindow,
  variance,
  zScoreAnomalies,
} from '../src/tsdb/analytics.mjs';

/** @param {number} actual @param {number} expected @param {number} [tolerance=1e-10] */
function closeTo(actual, expected, tolerance = 1e-10) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);
}

/** @param {number[]} values @param {number} q @returns {number} */
function exactPercentile(values, q) {
  const sorted = [...values].sort((left, right) => left - right);
  const rank = q * (sorted.length - 1);
  const lower = Math.floor(rank);
  return sorted[lower] + (rank - lower) * (sorted[lower + 1] - sorted[lower]);
}

const sample = (timestamp, value) => ({ timestamp, value });

test('tumblingWindow sorts samples, honors negative aligned windows, and uses half-open bounds', () => {
  const samples = [sample(10, 10), sample(-5, -5), sample(5, 5), sample(0, 0), sample(15, 15)];
  assert.deepEqual(tumblingWindow(samples, 10), [
    [-10, 0, [samples[1]]],
    [0, 10, [samples[3], samples[2]]],
    [10, 20, [samples[0], samples[4]]],
  ]);
  assert.deepEqual(tumblingWindow(samples, 10, 5), [
    [-5, 5, [samples[1], samples[3]]],
    [5, 15, [samples[2], samples[0]]],
    [15, 25, [samples[4]]],
  ]);
  assert.deepEqual(tumblingWindow([], 10), []);
  assert.throws(() => tumblingWindow(samples, 0), /positive/);
  assert.throws(() => tumblingWindow(samples, Number.NaN), /finite/);
});

test('slidingWindow produces a deterministic overlapping grid', () => {
  const samples = [sample(20, 20), sample(0, 0), sample(10, 10), sample(5, 5)];
  assert.deepEqual(slidingWindow(samples, 10, 5), [
    [0, 10, [samples[1], samples[3]]],
    [5, 15, [samples[3], samples[2]]],
    [10, 20, [samples[2]]],
    [15, 25, [samples[0]]],
    [20, 30, [samples[0]]],
  ]);
  assert.deepEqual(slidingWindow([[10, 1], [0, 0]], 20, 10), [
    [0, 20, [[0, 0], [10, 1]]],
    [10, 30, [[10, 1]]],
  ]);
  assert.deepEqual(slidingWindow([], 10, 5), []);
  assert.throws(() => slidingWindow(samples, 10, -1), /positive/);
});

test('rate, irate, and increase treat a counter drop as a reset with hand-verified results', () => {
  const samples = [sample(0, 10), sample(5000, 20), sample(10000, 5)];
  closeTo(increase(samples, 10000), 15);
  closeTo(rate(samples, 10000), 1.5);
  closeTo(irate(samples), 1);
  closeTo(delta(samples, 10000), -5);
  closeTo(increase([...samples].reverse(), 10000), 15);
});

test('rate and increase linearly extrapolate both boundaries', () => {
  const samples = [sample(1000, 10), sample(9000, 30)];
  closeTo(increase(samples, 10000), 25);
  closeTo(rate(samples, 10000), 2.5);
  closeTo(delta(samples, 10000), 25);
});

test('counter extrapolation caps the start extension at time to zero', () => {
  const samples = [sample(5000, 5), sample(15000, 25)];
  closeTo(increase(samples, 20000), 25);
  closeTo(rate(samples, 20000), 1.25);
});

test('irate uses only the last two chronological samples and handles duplicate timestamps', () => {
  closeTo(irate([sample(0, 100), sample(10000, 50), sample(5000, 10)]), 8);
  assert.equal(irate([sample(0, 1), sample(0, 2)]), 0);
  assert.equal(irate([sample(0, 1)]), 0);
  assert.equal(rate([sample(0, 1)], 1000), 0);
  assert.equal(increase([sample(0, 1)], 1000), 0);
});

test('deriv returns the exact per-second least-squares slope and tolerates noise', () => {
  const linear = Array.from({ length: 11 }, (_, second) => sample(second * 1000, 3 + 2 * second));
  closeTo(deriv(linear), 2);
  closeTo(deriv([...linear].reverse()), 2);
  const noisy = linear.map((entry, index) => sample(entry.timestamp, entry.value + (index % 2 === 0 ? 0.05 : -0.05)));
  closeTo(deriv(noisy), 2, 0.02);
  assert.equal(deriv([sample(0, 1)]), 0);
  assert.equal(deriv([sample(0, 1), sample(0, 2)]), 0);
});

test('scalar and over-time aggregations support samples and raw numeric values', () => {
  const samples = [1, 2, 3, 4].map((value, index) => sample(index * 1000, value));
  assert.equal(sum(samples), 10);
  assert.equal(avg(samples), 2.5);
  assert.equal(min(samples), 1);
  assert.equal(max(samples), 4);
  assert.equal(count(samples), 4);
  assert.equal(variance(samples), 1.25);
  closeTo(stddev(samples), Math.sqrt(1.25));
  assert.equal(sumOverTime([1, 2, 3, 4]), 10);
  assert.equal(avgOverTime([1, 2, 3, 4]), 2.5);
  assert.equal(quantileOverTime(0, samples), 1);
  assert.equal(quantileOverTime(0.5, samples), 2.5);
  closeTo(quantileOverTime(0.95, samples), 3.85);
  assert.equal(quantileOverTime(1, samples), 4);
  assert.equal(sum([]), 0);
  assert.equal(count([]), 0);
  assert.ok(Number.isNaN(avg([])));
  assert.ok(Number.isNaN(min([])));
  assert.ok(Number.isNaN(max([])));
  assert.ok(Number.isNaN(variance([])));
  assert.ok(Number.isNaN(quantileOverTime(0.5, [])));
});

test('histogramQuantile interpolates cumulative buckets at all requested quantiles', () => {
  const buckets = [
    { le: 5, count: 30 },
    { le: '+Inf', count: 40 },
    { le: 1, count: 10 },
    { le: 2, count: 20 },
  ];
  assert.equal(histogramQuantile(0, buckets), 0);
  assert.equal(histogramQuantile(0.5, buckets), 2);
  assert.equal(histogramQuantile(0.95, buckets), 5);
  assert.equal(histogramQuantile(0.99, buckets), 5);
  assert.equal(histogramQuantile(1, buckets), 5);
  closeTo(histogramQuantile(0.125, buckets), 0.5);
  closeTo(histogramQuantile(0.625, buckets), 3.5);
});

test('histogramQuantile handles missing infinity, one bucket, clamping, and empty input', () => {
  assert.equal(histogramQuantile(0.5, [{ le: 10, count: 10 }]), 5);
  assert.equal(histogramQuantile(1, [{ le: 10, count: 10 }]), 10);
  assert.ok(Number.isNaN(histogramQuantile(0.5, [{ le: '+Inf', count: 10 }])));
  assert.ok(Number.isNaN(histogramQuantile(0.5, [])));
  assert.ok(Number.isNaN(histogramQuantile(0.5, [{ le: 10, count: 0 }])));
  const nonMonotonic = [
    { le: 3, count: 5 },
    { le: '+Inf', count: 12 },
    { le: 1, count: 10 },
    { le: 2, count: 7 },
  ];
  closeTo(histogramQuantile(0.5, nonMonotonic), 0.6);
  assert.equal(histogramQuantile(0.9, nonMonotonic), 3);
  assert.equal(histogramQuantile(0, [{ le: -1, count: 2 }, { le: '+Inf', count: 2 }]), -1);
  assert.throws(() => histogramQuantile(-0.1, []), /between 0 and 1/);
  assert.throws(() => histogramQuantile(1.1, []), /between 0 and 1/);
});

test('movingAverage emits full simple moving averages and EMA is seeded by the first sample', () => {
  const samples = [1, 2, 3, 4, 5].map((value, index) => sample(index, value));
  assert.deepEqual(movingAverage(samples, 3), [sample(2, 2), sample(3, 3), sample(4, 4)]);
  assert.deepEqual(movingAverage(samples, 1), samples);
  assert.deepEqual(movingAverage(samples, 6), []);
  assert.deepEqual(exponentialMovingAverage(samples.slice(0, 3), 0.5), [
    sample(0, 1),
    sample(1, 1.5),
    sample(2, 2.25),
  ]);
  assert.deepEqual(exponentialMovingAverage([], 0.5), []);
  assert.throws(() => movingAverage(samples, 0), /positive/);
  assert.throws(() => exponentialMovingAverage(samples, 0), /greater than 0/);
  assert.throws(() => exponentialMovingAverage(samples, 1.1), /between 0 and 1/);
});

test('holtWinters forecasts synthetic seasonal data with a trend accurately', () => {
  const seasonLength = 24;
  const samples = Array.from({ length: seasonLength * 10 }, (_, index) => sample(
    index * 60_000,
    50 + 0.05 * index + 10 * Math.sin(2 * Math.PI * index / seasonLength),
  ));
  const forecast = holtWinters(samples, {
    alpha: 0.4,
    beta: 0.1,
    gamma: 0.3,
    seasonLength,
    forecastSteps: seasonLength,
  });
  assert.equal(forecast.length, seasonLength);
  let squaredError = 0;
  for (let index = 0; index < forecast.length; index += 1) {
    const actualIndex = samples.length + index;
    const expected = 50 + 0.05 * actualIndex + 10 * Math.sin(2 * Math.PI * actualIndex / seasonLength);
    assert.equal(forecast[index].timestamp, actualIndex * 60_000);
    squaredError += (forecast[index].value - expected) ** 2;
  }
  const rmse = Math.sqrt(squaredError / forecast.length);
  assert.ok(rmse < 1.5, `seasonal forecast RMSE ${rmse} was too high`);
  assert.deepEqual(holtWinters(samples, { seasonLength, forecastSteps: 0 }), []);
  assert.throws(() => holtWinters(samples.slice(0, 5), { seasonLength }), /complete season/);
});

test('zScoreAnomalies catches spikes and dips without clean-baseline false positives', () => {
  const clean = Array.from({ length: 200 }, (_, index) => sample(index * 1000, 100 + Math.sin(index / 7) * 0.2));
  assert.deepEqual(zScoreAnomalies(clean, { windowSize: 50, threshold: 3 }), []);
  const withAnomalies = clean.map((entry) => ({ ...entry }));
  withAnomalies[100].value += 10;
  withAnomalies[150].value -= 10;
  const anomalies = zScoreAnomalies(withAnomalies, { windowSize: 50, threshold: 3 });
  assert.ok(anomalies.some((entry) => entry.timestamp === 100_000 && entry.zScore > 3));
  assert.ok(anomalies.some((entry) => entry.timestamp === 150_000 && entry.zScore < -3));
  const constant = Array.from({ length: 20 }, (_, index) => sample(index, 5));
  constant[19].value = 6;
  const zeroVariance = zScoreAnomalies(constant, { windowSize: 10, threshold: 3 });
  assert.equal(zeroVariance.length, 1);
  assert.equal(zeroVariance[0].zScore, Number.POSITIVE_INFINITY);
  assert.deepEqual(zScoreAnomalies(constant.slice(0, 10), { windowSize: 10, threshold: 3 }), []);
  const pairs = [...Array.from({ length: 10 }, (_, index) => [index, 5]), [10, 50]];
  assert.deepEqual(zScoreAnomalies(pairs, { windowSize: 10, threshold: 3 }), [
    { timestamp: 10, value: 50, zScore: Number.POSITIVE_INFINITY },
  ]);
});

test('madAnomalies is robust to outlier masking and handles zero MAD', () => {
  const clean = Array.from({ length: 200 }, (_, index) => sample(index, 50 + Math.sin(index / 5) * 0.1));
  assert.deepEqual(madAnomalies(clean, { windowSize: 50, threshold: 3.5 }), []);
  const withAnomalies = clean.map((entry) => ({ ...entry }));
  withAnomalies[100].value += 10;
  withAnomalies[150].value -= 10;
  const anomalies = madAnomalies(withAnomalies, { windowSize: 50, threshold: 3.5 });
  assert.ok(anomalies.some((entry) => entry.timestamp === 100 && entry.madScore > 3.5));
  assert.ok(anomalies.some((entry) => entry.timestamp === 150 && entry.madScore < -3.5));
  const constant = Array.from({ length: 20 }, (_, index) => sample(index, 5));
  constant[19].value = 4;
  const zeroMad = madAnomalies(constant, { windowSize: 10, threshold: 3.5 });
  assert.equal(zeroMad.length, 1);
  assert.equal(zeroMad[0].madScore, Number.NEGATIVE_INFINITY);
});

test('ewmaControlChart exposes time-varying limits and detects a sustained shift', () => {
  const clean = Array.from({ length: 30 }, (_, index) => sample(index, 10));
  const cleanChart = ewmaControlChart(clean, { alpha: 0.2, sigma: 3 });
  assert.equal(cleanChart.length, clean.length);
  assert.ok(cleanChart.every((entry) => !entry.anomaly && entry.ewma === 10 && entry.ucl === 10 && entry.lcl === 10));
  const shifted = [...Array.from({ length: 100 }, (_, index) => sample(index, 0)),
    ...Array.from({ length: 20 }, (_, index) => sample(index + 100, 100))];
  const chart = ewmaControlChart(shifted, { alpha: 0.2, sigma: 3 });
  assert.ok(chart.some((entry) => entry.anomaly));
  assert.ok(chart[0].ucl - chart[0].lcl < chart.at(-1).ucl - chart.at(-1).lcl);
  assert.deepEqual(ewmaControlChart([], { alpha: 0.2 }), []);
});

test('StreamingQuantileEstimator approximates exact percentiles over 10,000 samples in bounded memory', () => {
  const estimator = new StreamingQuantileEstimator({ compression: 100 });
  const values = [];
  let state = 0x12345678;
  for (let index = 0; index < 10_000; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const value = state / 0x100000000 * 100;
    values.push(value);
    estimator.add(value);
  }
  for (const q of [0.5, 0.95, 0.99]) {
    const exact = exactPercentile(values, q);
    closeTo(estimator.quantile(q), exact, 0.6);
  }
  assert.equal(estimator.quantile(0), Math.min(...values));
  assert.equal(estimator.quantile(1), Math.max(...values));
  assert.equal(estimator.count, 10_000);
  assert.ok(estimator.size <= 200, `estimator retained ${estimator.size} centroids`);
  assert.equal(estimator.getQuantile(0.5), estimator.quantile(0.5));
});

test('StreamingQuantileEstimator supports batching, observation, empty state, and reset', () => {
  const estimator = new StreamingQuantileEstimator(20);
  assert.ok(Number.isNaN(estimator.quantile(0.5)));
  estimator.addAll([1, 2, 3]).observe(4);
  assert.equal(estimator.count, 4);
  closeTo(estimator.quantile(0.5), 2.5, 0.5);
  estimator.reset();
  assert.equal(estimator.count, 0);
  assert.equal(estimator.size, 0);
  assert.ok(Number.isNaN(estimator.quantile(0.5)));
  assert.throws(() => estimator.add(Number.NaN), /finite/);
  assert.throws(() => estimator.quantile(2), /between 0 and 1/);
});

test('public functions reject malformed samples and options', () => {
  assert.throws(() => sum(null), /iterable/);
  assert.throws(() => sum([{ timestamp: 0, value: Number.NaN }]), /finite/);
  assert.throws(() => rate([{ value: 1 }], 1000), /timestamp/);
  assert.throws(() => movingAverage([sample(0, 1)], 1.5), /positive safe integer/);
  assert.throws(() => zScoreAnomalies([], null), /object/);
  assert.throws(() => madAnomalies([], { threshold: 0 }), /positive/);
  assert.throws(() => ewmaControlChart([], { sigma: -1 }), /positive/);
  assert.throws(() => histogramQuantile(0.5, [{ le: 1, count: -1 }]), /non-negative/);
});
