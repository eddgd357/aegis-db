// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { clamp, compareValues, isObject, rangeFraction, valueKey } from './shared.mjs';

/**
 * Equi-depth histogram over non-null values. Frequencies are row counts, while
 * selectivity methods return fractions of the non-null population.
 */
export class EquiDepthHistogram {
  /**
   * @param {unknown[]|{ buckets?: object[], values?: unknown[], bucketCount?: number,
   * totalCount?: number, rowCount?: number, nullCount?: number, distinctCount?: number,
   * valueFrequencies?: Map<unknown, number>|Object<string, number> }} [input=[]]
   * @param {number} [bucketCount=16]
   */
  constructor(input = [], bucketCount = 16) {
    if (!Number.isInteger(bucketCount) || bucketCount < 1) {
      throw new RangeError('Histogram bucket count must be a positive integer');
    }
    const options = Array.isArray(input) ? null : input;
    const values = options?.values ?? (Array.isArray(input) ? input : null);
    /** @type {Map<string, { value: unknown, frequency: number }>} */
    this.valueFrequencies = new Map();
    this.rowCount = 0;
    this.nullCount = 0;
    this.totalCount = 0;
    this.buckets = [];
    this.boundaries = [];
    this.bucketBoundaries = this.boundaries;
    this.frequencies = [];
    this._distinctCount = options?.distinctCount ?? null;

    if (values !== null && values !== undefined) {
      this._buildFromValues(values, options?.bucketCount ?? bucketCount);
    } else if (options?.buckets) {
      this._buildFromBuckets(options);
    } else {
      throw new TypeError('EquiDepthHistogram requires values or bucket descriptors');
    }
    this.distinctCount = this.estimateNDV();
    this.ndv = this.distinctCount;
  }

  /** @param {unknown[]} values @param {number} [bucketCount=16] @returns {EquiDepthHistogram} */
  static fromValues(values, bucketCount = 16) {
    return new EquiDepthHistogram(values, bucketCount);
  }

  /** @param {object[]} buckets @param {object} [options={}] @returns {EquiDepthHistogram} */
  static fromBuckets(buckets, options = {}) {
    return new EquiDepthHistogram({ ...options, buckets });
  }

  /** @param {unknown[]} values @param {number} bucketCount */
  _buildFromValues(values, bucketCount) {
    if (!Array.isArray(values)) throw new TypeError('Histogram values must be an array');
    this.rowCount = values.length;
    const nonNull = values.filter((value) => value !== null && value !== undefined);
    this.nullCount = values.length - nonNull.length;
    this.totalCount = nonNull.length;
    nonNull.sort(compareValues);
    for (const value of nonNull) {
      const key = valueKey(value);
      const entry = this.valueFrequencies.get(key);
      if (entry) entry.frequency += 1;
      else this.valueFrequencies.set(key, { value, frequency: 1 });
    }
    if (nonNull.length === 0) return;

    let start = 0;
    while (start < nonNull.length) {
      const remainingValues = nonNull.length - start;
      const remainingBuckets = Math.max(1, bucketCount - this.buckets.length);
      let end = Math.min(nonNull.length, start + Math.ceil(remainingValues / remainingBuckets));
      while (end < nonNull.length && compareValues(nonNull[end - 1], nonNull[end]) === 0) end += 1;
      const distinctValues = new Set();
      for (let index = start; index < end; index += 1) distinctValues.add(valueKey(nonNull[index]));
      this.buckets.push({
        lower: nonNull[start],
        upper: nonNull[end - 1],
        frequency: end - start,
        distinctCount: distinctValues.size,
      });
      start = end;
    }
    this._refreshArrays();
  }

  /** @param {object} options */
  _buildFromBuckets(options) {
    if (!Array.isArray(options.buckets)) throw new TypeError('Histogram buckets must be an array');
    this.buckets = options.buckets.map((bucket) => {
      const lower = bucket.lower ?? bucket.min;
      const upper = bucket.upper ?? bucket.max;
      const frequency = Number(bucket.frequency ?? bucket.count);
      if (lower === undefined || upper === undefined || compareValues(lower, upper) > 0) {
        throw new RangeError('Histogram bucket boundaries must be ordered');
      }
      if (!Number.isFinite(frequency) || frequency < 0) {
        throw new RangeError('Histogram bucket frequencies must be non-negative');
      }
      return {
        lower,
        upper,
        frequency,
        distinctCount: clamp(Math.trunc(bucket.distinctCount ?? bucket.ndv ?? 1), 1, Math.max(1, frequency)),
      };
    }).sort((left, right) => compareValues(left.lower, right.lower));
    this.totalCount = options.totalCount ?? this.buckets.reduce((sum, bucket) => sum + bucket.frequency, 0);
    this.rowCount = options.rowCount ?? this.totalCount + (options.nullCount ?? 0);
    this.nullCount = options.nullCount ?? Math.max(0, this.rowCount - this.totalCount);
    if (options.valueFrequencies instanceof Map) {
      for (const [value, frequency] of options.valueFrequencies) {
        this.valueFrequencies.set(valueKey(value), { value, frequency: Number(frequency) });
      }
    } else if (isObject(options.valueFrequencies)) {
      for (const [value, frequency] of Object.entries(options.valueFrequencies)) {
        this.valueFrequencies.set(valueKey(value), { value, frequency: Number(frequency) });
      }
    }
    this._refreshArrays();
  }

  _refreshArrays() {
    this.boundaries = this.buckets.map((bucket) => bucket.upper);
    this.bucketBoundaries = this.boundaries;
    this.frequencies = this.buckets.map((bucket) => bucket.frequency);
  }

  /** @returns {number} */
  estimateNDV() {
    if (this._distinctCount !== null && this._distinctCount !== undefined) {
      return Math.max(0, Number(this._distinctCount));
    }
    if (this.valueFrequencies.size > 0) return this.valueFrequencies.size;
    return this.buckets.reduce((sum, bucket) => sum + Math.min(bucket.frequency, bucket.distinctCount), 0);
  }

  /** @returns {number} */
  estimateDistinct() {
    return this.estimateNDV();
  }

  /** @param {unknown} value @returns {number} */
  _equalityFrequency(value) {
    const exact = this.valueFrequencies.get(valueKey(value));
    if (exact) return exact.frequency;
    if (this.valueFrequencies.size > 0) return 0;
    const bucket = this.buckets.find((candidate) =>
      compareValues(value, candidate.lower) >= 0 && compareValues(value, candidate.upper) <= 0);
    if (!bucket) return 0;
    return bucket.frequency / Math.max(1, bucket.distinctCount);
  }

  /** @param {unknown} value @returns {number} */
  _lessThanFrequency(value) {
    let result = 0;
    for (const bucket of this.buckets) {
      if (compareValues(value, bucket.lower) <= 0) continue;
      if (compareValues(value, bucket.upper) > 0) {
        result += bucket.frequency;
        continue;
      }
      if (compareValues(value, bucket.upper) === 0) {
        result += Math.max(0, bucket.frequency - this._bucketEqualityFrequency(bucket, value));
        continue;
      }
      if (bucket.distinctCount === 1 || compareValues(bucket.lower, bucket.upper) === 0) continue;
      result += bucket.frequency * rangeFraction(bucket.lower, bucket.upper, value);
    }
    return clamp(result, 0, this.totalCount);
  }

  /** @param {object} bucket @param {unknown} value @returns {number} */
  _bucketEqualityFrequency(bucket, value) {
    const exact = this.valueFrequencies.get(valueKey(value));
    if (exact) return exact.frequency;
    return bucket.frequency / Math.max(1, bucket.distinctCount);
  }

  /** @param {unknown} value @returns {number} */
  equals(value) {
    return this.totalCount === 0 || value === null || value === undefined
      ? 0
      : clamp(this._equalityFrequency(value) / this.totalCount);
  }

  /** @param {unknown} value @returns {number} */
  lessThan(value) {
    return this.totalCount === 0 ? 0 : clamp(this._lessThanFrequency(value) / this.totalCount);
  }

  /** @param {unknown} value @returns {number} */
  lessThanOrEqual(value) {
    return clamp(this.lessThan(value) + this.equals(value));
  }

  /** @param {unknown} value @returns {number} */
  greaterThan(value) {
    return clamp(1 - this.lessThanOrEqual(value));
  }

  /** @param {unknown} value @returns {number} */
  greaterThanOrEqual(value) {
    return clamp(1 - this.lessThan(value));
  }

  /** @param {unknown} lower @param {unknown} upper @returns {number} */
  between(lower, upper) {
    if (lower === null || upper === null || lower === undefined || upper === undefined) return 0;
    if (compareValues(lower, upper) > 0) return 0;
    return clamp(this.lessThanOrEqual(upper) - this.lessThan(lower));
  }

  /** @param {unknown[]} values @returns {number} */
  in(values) {
    if (!Array.isArray(values)) throw new TypeError('IN selectivity expects an array');
    const seen = new Set();
    let result = 0;
    for (const value of values) {
      const key = valueKey(value);
      if (value === null || value === undefined || seen.has(key)) continue;
      seen.add(key);
      result += this.equals(value);
    }
    return clamp(result);
  }

  /**
   * @param {string} operator
   * @param {unknown} [value]
   * @param {unknown} [upper]
   * @returns {number}
   */
  selectivity(operator, value, upper) {
    switch (String(operator).toUpperCase()) {
      case '=':
      case 'EQ': return this.equals(value);
      case '!=':
      case '<>':
      case 'NE': return clamp(1 - this.equals(value));
      case '<':
      case 'LT': return this.lessThan(value);
      case '<=':
      case 'LE': return this.lessThanOrEqual(value);
      case '>':
      case 'GT': return this.greaterThan(value);
      case '>=':
      case 'GE': return this.greaterThanOrEqual(value);
      case 'BETWEEN': return this.between(value, upper);
      case 'NOT BETWEEN': return clamp(1 - this.between(value, upper));
      case 'IN': return this.in(value);
      case 'NOT IN': return clamp(1 - this.in(value));
      default: throw new RangeError(`Unsupported histogram operator: ${operator}`);
    }
  }

  /** @param {string} operator @param {unknown} [value] @param {unknown} [upper] @returns {number} */
  estimateSelectivity(operator, value, upper) {
    return this.selectivity(operator, value, upper);
  }

  /** @param {string} operator @param {unknown} [value] @param {unknown} [upper] @returns {number} */
  getSelectivity(operator, value, upper) {
    return this.selectivity(operator, value, upper);
  }
}
