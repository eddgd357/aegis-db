// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
/**
 * @typedef {{ timestamp: number, value: number }} Sample
 * @typedef {Sample | readonly [number, number]} SampleInput
 * @typedef {{ sample: SampleInput, timestamp: number, value: number, order: number }} IndexedSample
 */

/** @param {unknown} value @param {string} name @returns {number} */
function finiteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function positiveNumber(value, name) {
  finiteNumber(value, name);
  if (value <= 0) throw new RangeError(`${name} must be positive`);
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function probability(value, name) {
  finiteNumber(value, name);
  if (value < 0 || value > 1) throw new RangeError(`${name} must be between 0 and 1`);
  return value;
}

/** @param {unknown} value @param {string} name @returns {Record<string, any>} */
function optionsObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value;
}

/** @param {unknown} samples @returns {any[]} */
function sampleArray(samples) {
  if (samples === null || samples === undefined || typeof samples[Symbol.iterator] !== 'function') {
    throw new TypeError('samples must be iterable');
  }
  return Array.from(samples);
}

/** @param {unknown} sample @returns {number} */
function valueOf(sample) {
  if (typeof sample === 'number') return finiteNumber(sample, 'sample value');
  if (Array.isArray(sample)) return finiteNumber(sample[1], 'sample value');
  if (sample !== null && typeof sample === 'object') {
    return finiteNumber(sample.value, 'sample value');
  }
  throw new TypeError('sample must be a number, a timestamp/value pair, or a sample object');
}

/** @param {unknown} sample @returns {number} */
function timestampOf(sample) {
  if (Array.isArray(sample)) return finiteNumber(sample[0], 'sample timestamp');
  if (sample !== null && typeof sample === 'object') {
    return finiteNumber(sample.timestamp ?? sample.ts, 'sample timestamp');
  }
  throw new TypeError('timed sample must be a timestamp/value pair or a sample object');
}

/** @param {unknown} samples @returns {IndexedSample[]} */
function orderedSamples(samples) {
  return sampleArray(samples).map((sample, order) => ({
    sample,
    timestamp: timestampOf(sample),
    value: valueOf(sample),
    order,
  })).sort((left, right) => left.timestamp - right.timestamp || left.order - right.order);
}

/** @param {unknown} samples @returns {number[]} */
function valuesOf(samples) {
  return sampleArray(samples).map(valueOf);
}

/** @param {number[]} values @returns {number} */
function arithmeticMean(values) {
  if (values.length === 0) return Number.NaN;
  let mean = 0;
  for (let index = 0; index < values.length; index += 1) {
    const difference = values[index] - mean;
    mean = Number.isFinite(difference)
      ? mean + difference / (index + 1)
      : mean * (index / (index + 1)) + values[index] / (index + 1);
  }
  return mean;
}

/** @param {number} lower @param {number} upper @param {number} fraction @returns {number} */
function interpolate(lower, upper, fraction) {
  const difference = upper - lower;
  if (Number.isFinite(difference)) return lower + fraction * difference;
  return lower * (1 - fraction) + upper * fraction;
}

/** @param {number} left @param {number} leftWeight @param {number} right @param {number} rightWeight @returns {number} */
function weightedMean(left, leftWeight, right, rightWeight) {
  const weight = leftWeight + rightWeight;
  const numerator = left * leftWeight + right * rightWeight;
  if (Number.isFinite(numerator)) return numerator / weight;
  const difference = right - left;
  if (Number.isFinite(difference)) return left + difference * (rightWeight / weight);
  return left * (leftWeight / weight) + right * (rightWeight / weight);
}

/** @param {number[]} values @returns {number} */
function populationVariance(values) {
  if (values.length === 0) return Number.NaN;
  const mean = arithmeticMean(values);
  let sumSquares = 0;
  for (const value of values) sumSquares += (value - mean) ** 2;
  return sumSquares / values.length;
}

/** @param {number[]} values @returns {number} */
function exactQuantile(q, values) {
  probability(q, 'q');
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((left, right) => left - right);
  if (sorted.length === 1 || q === 1) return sorted.at(-1);
  const rank = q * (sorted.length - 1);
  const lower = Math.floor(rank);
  const fraction = rank - lower;
  return interpolate(sorted[lower], sorted[lower + 1], fraction);
}

/** @param {SampleInput} sample @param {number} value @returns {Sample} */
function sampleAt(sample, value) {
  return { timestamp: timestampOf(sample), value };
}

/**
 * @param {IndexedSample} entry
 * @param {'zScore' | 'madScore'} scoreName
 * @param {number} score
 * @returns {Sample & { zScore?: number, madScore?: number }}
 */
function scoredSample(entry, scoreName, score) {
  const original = Array.isArray(entry.sample) ? {} : { ...entry.sample };
  return { ...original, timestamp: entry.timestamp, value: entry.value, [scoreName]: score };
}

/**
 * @param {unknown} samples
 * @param {number} windowMs
 * @param {number} [alignOrigin=0]
 * @returns {Array<[number, number, SampleInput[]]>}
 */
export function tumblingWindow(samples, windowMs, alignOrigin = 0) {
  positiveNumber(windowMs, 'windowMs');
  finiteNumber(alignOrigin, 'alignOrigin');
  const ordered = orderedSamples(samples);
  if (ordered.length === 0) return [];
  const result = [];
  let currentStart = null;
  let currentItems = [];
  for (const entry of ordered) {
    const start = Math.floor((entry.timestamp - alignOrigin) / windowMs) * windowMs + alignOrigin;
    if (start !== currentStart) {
      if (currentStart !== null) result.push([currentStart, currentStart + windowMs, currentItems]);
      currentStart = start;
      currentItems = [];
    }
    currentItems.push(entry.sample);
  }
  result.push([currentStart, currentStart + windowMs, currentItems]);
  return result;
}

/**
 * @param {unknown} samples
 * @param {number} windowMs
 * @param {number} stepMs
 * @returns {Array<[number, number, SampleInput[]]>}
 */
export function slidingWindow(samples, windowMs, stepMs) {
  positiveNumber(windowMs, 'windowMs');
  positiveNumber(stepMs, 'stepMs');
  const ordered = orderedSamples(samples);
  if (ordered.length === 0) return [];
  const firstTimestamp = ordered[0].timestamp;
  const lastTimestamp = ordered.at(-1).timestamp;
  const result = [];
  let left = 0;
  for (let start = firstTimestamp; start <= lastTimestamp;) {
    const end = start + windowMs;
    while (left < ordered.length && ordered[left].timestamp < start) left += 1;
    const items = [];
    for (let index = left; index < ordered.length && ordered[index].timestamp < end; index += 1) {
      items.push(ordered[index].sample);
    }
    result.push([start, end, items]);
    if (start === lastTimestamp) break;
    const next = start + stepMs;
    if (next === start) throw new RangeError('stepMs is too small to advance the sliding window');
    start = next;
  }
  return result;
}

/**
 * @param {unknown} samples
 * @param {number} rangeMs
 * @param {boolean} counter
 * @param {boolean} perSecond
 * @returns {number}
 */
function extrapolatedRate(samples, rangeMs, counter, perSecond) {
  positiveNumber(rangeMs, 'rangeMs');
  const ordered = orderedSamples(samples);
  if (ordered.length < 2) return 0;
  const first = ordered[0];
  const last = ordered.at(-1);
  const sampledIntervalSeconds = (last.timestamp - first.timestamp) / 1000;
  if (sampledIntervalSeconds <= 0) return 0;

  let accumulated = last.value - first.value;
  if (counter) {
    accumulated = 0;
    let previous = first.value;
    for (let index = 1; index < ordered.length; index += 1) {
      const current = ordered[index].value;
      accumulated += current < previous ? current : current - previous;
      previous = current;
    }
  }

  const rangeEnd = last.timestamp;
  const rangeStart = rangeEnd - rangeMs;
  let durationToStart = (first.timestamp - rangeStart) / 1000;
  let durationToEnd = (rangeEnd - last.timestamp) / 1000;
  const averageSampleInterval = sampledIntervalSeconds / (ordered.length - 1);
  const threshold = averageSampleInterval * 1.1;

  if (counter && accumulated > 0 && first.value >= 0) {
    const durationToZero = sampledIntervalSeconds * (first.value / accumulated);
    if (durationToZero < durationToStart) durationToStart = durationToZero;
  }

  let extrapolatedInterval = sampledIntervalSeconds;
  extrapolatedInterval += durationToStart < threshold ? durationToStart : averageSampleInterval / 2;
  extrapolatedInterval += durationToEnd < threshold ? durationToEnd : averageSampleInterval / 2;
  let result = accumulated * (extrapolatedInterval / sampledIntervalSeconds);
  if (perSecond) result /= rangeMs / 1000;
  return result;
}

/** @param {unknown} samples @param {number} rangeMs @returns {number} */
export function rate(samples, rangeMs) {
  return extrapolatedRate(samples, rangeMs, true, true);
}

/** @param {unknown} samples @returns {number} */
export function irate(samples) {
  const ordered = orderedSamples(samples);
  if (ordered.length < 2) return 0;
  const previous = ordered.at(-2);
  const last = ordered.at(-1);
  const elapsedSeconds = (last.timestamp - previous.timestamp) / 1000;
  if (elapsedSeconds <= 0) return 0;
  const difference = last.value < previous.value ? last.value : last.value - previous.value;
  return difference / elapsedSeconds;
}

/** @param {unknown} samples @param {number} rangeMs @returns {number} */
export function increase(samples, rangeMs) {
  return extrapolatedRate(samples, rangeMs, true, false);
}

/** @param {unknown} samples @param {number} rangeMs @returns {number} */
export function delta(samples, rangeMs) {
  return extrapolatedRate(samples, rangeMs, false, false);
}

/** @param {unknown} samples @returns {number} */
export function deriv(samples) {
  const ordered = orderedSamples(samples);
  if (ordered.length < 2) return 0;
  const origin = ordered[0].timestamp;
  const times = ordered.map((entry) => (entry.timestamp - origin) / 1000);
  const meanTime = arithmeticMean(times);
  const meanValue = arithmeticMean(ordered.map((entry) => entry.value));
  let covariance = 0;
  let timeVariance = 0;
  for (let index = 0; index < ordered.length; index += 1) {
    const timeDifference = times[index] - meanTime;
    covariance += timeDifference * (ordered[index].value - meanValue);
    timeVariance += timeDifference ** 2;
  }
  return timeVariance === 0 ? 0 : covariance / timeVariance;
}

/** @param {unknown} samples @returns {number} */
export function sum(samples) {
  return valuesOf(samples).reduce((total, value) => total + value, 0);
}

/** @param {unknown} samples @returns {number} */
export function avg(samples) {
  return arithmeticMean(valuesOf(samples));
}

/** @param {unknown} samples @returns {number} */
export function min(samples) {
  const values = valuesOf(samples);
  if (values.length === 0) return Number.NaN;
  let result = values[0];
  for (let index = 1; index < values.length; index += 1) result = Math.min(result, values[index]);
  return result;
}

/** @param {unknown} samples @returns {number} */
export function max(samples) {
  const values = valuesOf(samples);
  if (values.length === 0) return Number.NaN;
  let result = values[0];
  for (let index = 1; index < values.length; index += 1) result = Math.max(result, values[index]);
  return result;
}

/** @param {unknown} samples @returns {number} */
export function count(samples) {
  return sampleArray(samples).length;
}

/** @param {unknown} samples @returns {number} */
export function variance(samples) {
  return populationVariance(valuesOf(samples));
}

/** @param {unknown} samples @returns {number} */
export function stddev(samples) {
  return Math.sqrt(variance(samples));
}

/** @param {unknown} samples @returns {number} */
export function sumOverTime(samples) {
  return sum(samples);
}

/** @param {unknown} samples @returns {number} */
export function avgOverTime(samples) {
  return avg(samples);
}

/** @param {number} q @param {unknown} samples @returns {number} */
export function quantileOverTime(q, samples) {
  return exactQuantile(q, valuesOf(samples));
}

/**
 * @param {number} q
 * @param {Iterable<{ le: number | string, count: number }>} buckets
 * @returns {number}
 */
export function histogramQuantile(q, buckets) {
  probability(q, 'q');
  if (buckets === null || buckets === undefined || typeof buckets[Symbol.iterator] !== 'function') {
    throw new TypeError('buckets must be iterable');
  }
  const normalized = Array.from(buckets, (bucket) => {
    if (bucket === null || typeof bucket !== 'object') throw new TypeError('bucket must be an object');
    const rawUpperBound = bucket.le ?? bucket.upperBound;
    const upperBound = rawUpperBound === '+Inf' || rawUpperBound === Infinity
      ? Number.POSITIVE_INFINITY
      : finiteNumber(rawUpperBound, 'bucket le');
    const bucketCount = finiteNumber(bucket.count, 'bucket count');
    if (bucketCount < 0) throw new RangeError('bucket count must be non-negative');
    return { le: upperBound, count: bucketCount };
  }).sort((left, right) => left.le - right.le);
  if (normalized.length === 0) return Number.NaN;

  let previousCount = 0;
  for (const bucket of normalized) {
    bucket.count = Math.max(previousCount, bucket.count);
    previousCount = bucket.count;
  }
  const total = normalized.at(-1).count;
  if (total <= 0) return Number.NaN;
  const finiteBuckets = normalized.filter((bucket) => Number.isFinite(bucket.le));
  if (finiteBuckets.length === 0) return Number.NaN;
  if (q === 0) return finiteBuckets[0].le <= 0 ? finiteBuckets[0].le : 0;
  if (q === 1) return finiteBuckets.at(-1).le;

  const rank = q * total;
  let index = 0;
  while (index < normalized.length - 1 && normalized[index].count < rank) index += 1;
  let selected = normalized[index];
  if (!Number.isFinite(selected.le)) return finiteBuckets.at(-1).le;

  while (index < normalized.length - 1) {
    selected = normalized[index];
    const priorCount = index === 0 ? 0 : normalized[index - 1].count;
    if (selected.count > priorCount || selected.count >= rank) break;
    index += 1;
  }
  selected = normalized[index];
  if (!Number.isFinite(selected.le)) return finiteBuckets.at(-1).le;
  const priorCount = index === 0 ? 0 : normalized[index - 1].count;
  const bucketCount = selected.count - priorCount;
  if (bucketCount <= 0) return selected.le;
  const lowerBound = index > 0 && Number.isFinite(normalized[index - 1].le)
    ? normalized[index - 1].le
    : selected.le <= 0 ? selected.le : 0;
  const fraction = Math.min(1, Math.max(0, (rank - priorCount) / bucketCount));
  return interpolate(lowerBound, selected.le, fraction);
}

export class StreamingQuantileEstimator {
  /** @param {{ compression?: number } | number} [options={}] */
  constructor(options = {}) {
    const normalized = typeof options === 'number' ? { compression: options } : optionsObject(options, 'options');
    this.compression = positiveInteger(normalized.compression ?? 100, 'compression');
    this.count = 0;
    this.min = Number.POSITIVE_INFINITY;
    this.max = Number.NEGATIVE_INFINITY;
    /** @type {Array<{ mean: number, weight: number }>} */
    this._centroids = [];
    /** @type {number[]} */
    this._buffer = [];
  }

  /** @returns {number} */
  get size() {
    this._compress();
    return this._centroids.length;
  }

  /** @param {number} value @returns {this} */
  add(value) {
    finiteNumber(value, 'value');
    this._buffer.push(value);
    this.count += 1;
    this.min = Math.min(this.min, value);
    this.max = Math.max(this.max, value);
    if (this._buffer.length >= this.compression) this._compress();
    return this;
  }

  /** @param {Iterable<number>} values @returns {this} */
  addAll(values) {
    if (values === null || values === undefined || typeof values[Symbol.iterator] !== 'function') {
      throw new TypeError('values must be iterable');
    }
    for (const value of values) this.add(value);
    return this;
  }

  /** @param {number} value @returns {this} */
  observe(value) {
    return this.add(value);
  }

  _compress() {
    if (this._buffer.length === 0) return;
    const buffered = this._buffer.sort((left, right) => left - right);
    this._buffer = [];
    let centroidIndex = 0;
    let bufferIndex = 0;
    const nextEntry = () => {
      if (centroidIndex >= this._centroids.length) return { mean: buffered[bufferIndex++], weight: 1 };
      if (bufferIndex >= buffered.length || this._centroids[centroidIndex].mean <= buffered[bufferIndex]) {
        return this._centroids[centroidIndex++];
      }
      return { mean: buffered[bufferIndex++], weight: 1 };
    };
    const merged = [];
    let current = { ...nextEntry() };
    let cumulativeWeight = 0;
    while (centroidIndex < this._centroids.length || bufferIndex < buffered.length) {
      const next = nextEntry();
      const q = this.count === 0 ? 0 : cumulativeWeight / this.count;
      const maximumWeight = Math.max(1, 4 * this.count * q * (1 - q) / this.compression);
      if (current.mean === next.mean || current.weight + next.weight <= maximumWeight) {
        const weight = current.weight + next.weight;
        current.mean = weightedMean(current.mean, current.weight, next.mean, next.weight);
        current.weight = weight;
      } else {
        merged.push(current);
        cumulativeWeight += current.weight;
        current = { ...next };
      }
    }
    merged.push(current);
    const maximumCentroids = this.compression * 2;
    while (merged.length > maximumCentroids) {
      let mergeIndex = 0;
      let smallestWeight = Number.POSITIVE_INFINITY;
      for (let index = 0; index < merged.length - 1; index += 1) {
        const combinedWeight = merged[index].weight + merged[index + 1].weight;
        if (combinedWeight < smallestWeight) {
          smallestWeight = combinedWeight;
          mergeIndex = index;
        }
      }
      const left = merged[mergeIndex];
      const right = merged[mergeIndex + 1];
      merged.splice(mergeIndex, 2, {
        mean: weightedMean(left.mean, left.weight, right.mean, right.weight),
        weight: smallestWeight,
      });
    }
    this._centroids = merged;
  }

  /** @param {number} q @returns {number} */
  quantile(q) {
    probability(q, 'q');
    if (this.count === 0) return Number.NaN;
    this._compress();
    if (q === 0) return this.min;
    if (q === 1) return this.max;
    if (this._centroids.length === 1) return this._centroids[0].mean;

    const target = q * this.count;
    const positions = [];
    let cumulative = 0;
    for (const centroid of this._centroids) {
      positions.push(cumulative + centroid.weight / 2);
      cumulative += centroid.weight;
    }
    if (target <= positions[0]) {
      if (positions[0] === 0) return this._centroids[0].mean;
      const fraction = target / positions[0];
      return interpolate(this.min, this._centroids[0].mean, fraction);
    }
    if (target >= positions.at(-1)) {
      const last = this._centroids.at(-1);
      const remaining = this.count - positions.at(-1);
      if (remaining === 0) return last.mean;
      const fraction = (target - positions.at(-1)) / remaining;
      return interpolate(last.mean, this.max, fraction);
    }
    for (let index = 1; index < positions.length; index += 1) {
      if (target <= positions[index]) {
        const fraction = (target - positions[index - 1]) / (positions[index] - positions[index - 1]);
        const left = this._centroids[index - 1].mean;
        return interpolate(left, this._centroids[index].mean, fraction);
      }
    }
    return this._centroids.at(-1).mean;
  }

  /** @param {number} q @returns {number} */
  getQuantile(q) {
    return this.quantile(q);
  }

  reset() {
    this.count = 0;
    this.min = Number.POSITIVE_INFINITY;
    this.max = Number.NEGATIVE_INFINITY;
    this._centroids = [];
    this._buffer = [];
  }
}

/** @param {unknown} samples @param {number} [windowSize=3] @returns {Sample[]} */
export function movingAverage(samples, windowSize = 3) {
  positiveInteger(windowSize, 'windowSize');
  const ordered = orderedSamples(samples);
  const result = [];
  let runningTotal = 0;
  let useStableMean = false;
  for (let index = 0; index < ordered.length; index += 1) {
    if (!useStableMean) {
      runningTotal += ordered[index].value;
      if (index >= windowSize) runningTotal -= ordered[index - windowSize].value;
      useStableMean = !Number.isFinite(runningTotal);
    }
    if (index >= windowSize - 1) {
      const mean = useStableMean
        ? arithmeticMean(ordered.slice(index - windowSize + 1, index + 1).map((entry) => entry.value))
        : runningTotal / windowSize;
      result.push(sampleAt(ordered[index].sample, mean));
    }
  }
  return result;
}

/** @param {unknown} samples @param {number} [alpha=0.2] @returns {Sample[]} */
export function exponentialMovingAverage(samples, alpha = 0.2) {
  probability(alpha, 'alpha');
  if (alpha === 0) throw new RangeError('alpha must be greater than 0');
  const ordered = orderedSamples(samples);
  if (ordered.length === 0) return [];
  const result = [];
  let smoothed = ordered[0].value;
  result.push(sampleAt(ordered[0].sample, smoothed));
  for (let index = 1; index < ordered.length; index += 1) {
    smoothed = alpha * ordered[index].value + (1 - alpha) * smoothed;
    result.push(sampleAt(ordered[index].sample, smoothed));
  }
  return result;
}

/**
 * @param {unknown} samples
 * @param {{ alpha?: number, beta?: number, gamma?: number, seasonLength?: number, forecastSteps?: number }} [options={}]
 * @returns {Sample[]}
 */
export function holtWinters(samples, options = {}) {
  optionsObject(options, 'options');
  const alpha = options.alpha ?? 0.2;
  const beta = options.beta ?? 0.1;
  const gamma = options.gamma ?? 0.1;
  const seasonLength = options.seasonLength ?? 12;
  const forecastSteps = options.forecastSteps ?? 1;
  probability(alpha, 'alpha');
  probability(beta, 'beta');
  probability(gamma, 'gamma');
  if (alpha === 0 || beta === 0 || gamma === 0) throw new RangeError('alpha, beta, and gamma must be greater than 0');
  positiveInteger(seasonLength, 'seasonLength');
  if (!Number.isSafeInteger(forecastSteps) || forecastSteps < 0) {
    throw new RangeError('forecastSteps must be a non-negative safe integer');
  }
  const ordered = orderedSamples(samples);
  if (ordered.length === 0 || forecastSteps === 0) return [];
  if (ordered.length < seasonLength) throw new RangeError('at least one complete season is required');

  const firstSeason = ordered.slice(0, seasonLength).map((entry) => entry.value);
  let level = arithmeticMean(firstSeason);
  let trend = 0;
  if (ordered.length >= seasonLength * 2) {
    const secondSeason = ordered.slice(seasonLength, seasonLength * 2).map((entry) => entry.value);
    trend = (arithmeticMean(secondSeason) - level) / seasonLength;
  }
  const seasonal = firstSeason.map((value) => value - level);
  for (let index = 0; index < ordered.length; index += 1) {
    const seasonIndex = index % seasonLength;
    const previousLevel = level;
    level = alpha * (ordered[index].value - seasonal[seasonIndex]) + (1 - alpha) * (level + trend);
    trend = beta * (level - previousLevel) + (1 - beta) * trend;
    seasonal[seasonIndex] = gamma * (ordered[index].value - level) + (1 - gamma) * seasonal[seasonIndex];
  }

  let interval = 0;
  for (let index = 1; index < ordered.length; index += 1) {
    const difference = ordered[index].timestamp - ordered[index - 1].timestamp;
    if (difference > 0) interval = difference;
  }
  if (interval === 0) interval = 1;
  const lastTimestamp = ordered.at(-1).timestamp;
  const result = [];
  for (let step = 1; step <= forecastSteps; step += 1) {
    const seasonalIndex = (ordered.length + step - 1) % seasonLength;
    result.push({
      timestamp: lastTimestamp + step * interval,
      value: level + step * trend + seasonal[seasonalIndex],
    });
  }
  return result;
}

/**
 * @param {unknown} samples
 * @param {{ windowSize?: number, threshold?: number }} [options={}]
 * @returns {Array<Sample & { zScore: number }>}
 */
export function zScoreAnomalies(samples, options = {}) {
  optionsObject(options, 'options');
  const windowSize = options.windowSize ?? 30;
  const threshold = options.threshold ?? 3;
  positiveInteger(windowSize, 'windowSize');
  positiveNumber(threshold, 'threshold');
  const ordered = orderedSamples(samples);
  const result = [];
  if (ordered.length <= windowSize) return result;
  const baseline = new Array(windowSize);
  for (let index = windowSize; index < ordered.length; index += 1) {
    for (let offset = 0; offset < windowSize; offset += 1) {
      baseline[offset] = ordered[index - windowSize + offset].value;
    }
    const mean = arithmeticMean(baseline);
    const deviation = Math.sqrt(populationVariance(baseline));
    const difference = ordered[index].value - mean;
    if (deviation === 0 && difference === 0) continue;
    const zScore = deviation === 0 ? Math.sign(difference) * Number.POSITIVE_INFINITY : difference / deviation;
    if (Math.abs(zScore) >= threshold) result.push(scoredSample(ordered[index], 'zScore', zScore));
  }
  return result;
}

/** @param {number[]} values @returns {number} */
function median(values) {
  return exactQuantile(0.5, values);
}

/**
 * @param {unknown} samples
 * @param {{ windowSize?: number, threshold?: number }} [options={}]
 * @returns {Array<Sample & { madScore: number }>}
 */
export function madAnomalies(samples, options = {}) {
  optionsObject(options, 'options');
  const windowSize = options.windowSize ?? 30;
  const threshold = options.threshold ?? 3.5;
  positiveInteger(windowSize, 'windowSize');
  positiveNumber(threshold, 'threshold');
  const ordered = orderedSamples(samples);
  const result = [];
  for (let index = windowSize; index < ordered.length; index += 1) {
    const baseline = ordered.slice(index - windowSize, index).map((entry) => entry.value);
    const center = median(baseline);
    const absoluteDeviations = baseline.map((value) => Math.abs(value - center));
    const mad = median(absoluteDeviations);
    const difference = ordered[index].value - center;
    if (mad === 0 && difference === 0) continue;
    const madScore = mad === 0 ? Math.sign(difference) * Number.POSITIVE_INFINITY : 0.6744897501960817 * difference / mad;
    if (Math.abs(madScore) >= threshold) result.push(scoredSample(ordered[index], 'madScore', madScore));
  }
  return result;
}

/**
 * @param {unknown} samples
 * @param {{ alpha?: number, sigma?: number }} [options={}]
 * @returns {Array<Sample & { ewma: number, ucl: number, lcl: number, anomaly: boolean }>}
 */
export function ewmaControlChart(samples, options = {}) {
  optionsObject(options, 'options');
  const alpha = options.alpha ?? 0.2;
  const sigma = options.sigma ?? 3;
  probability(alpha, 'alpha');
  if (alpha === 0) throw new RangeError('alpha must be greater than 0');
  positiveNumber(sigma, 'sigma');
  const ordered = orderedSamples(samples);
  if (ordered.length === 0) return [];
  const values = ordered.map((entry) => entry.value);
  const mean = arithmeticMean(values);
  const deviation = Math.sqrt(populationVariance(values));
  let ewma = mean;
  const result = [];
  for (let index = 0; index < ordered.length; index += 1) {
    ewma = alpha * ordered[index].value + (1 - alpha) * ewma;
    const controlWidth = sigma * deviation * Math.sqrt(alpha / (2 - alpha) * (1 - (1 - alpha) ** (2 * (index + 1))));
    const ucl = mean + controlWidth;
    const lcl = mean - controlWidth;
    result.push({
      timestamp: ordered[index].timestamp,
      value: ordered[index].value,
      ewma,
      ucl,
      lcl,
      anomaly: ewma > ucl || ewma < lcl,
    });
  }
  return result;
}
