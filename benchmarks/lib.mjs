import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

/** Deterministic Mulberry32 pseudo-random number generator. */
export class SeededRandom {
  /** @param {number} [seed=1] */
  constructor(seed = 1) {
    if (!Number.isSafeInteger(seed)) throw new TypeError('seed must be a safe integer');
    this.state = seed >>> 0;
  }

  /** @returns {number} An unsigned 32-bit integer. */
  nextUint32() {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let value = this.state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return (value ^ (value >>> 14)) >>> 0;
  }

  /** @returns {number} A number in [0, 1). */
  next() {
    return this.nextUint32() / 0x100000000;
  }

  /** @param {number} maximum @returns {number} An integer in [0, maximum). */
  int(maximum) {
    if (!Number.isSafeInteger(maximum) || maximum < 1) {
      throw new RangeError('maximum must be a positive safe integer');
    }
    return Math.floor(this.next() * maximum);
  }

  /** @param {number} probability @returns {boolean} */
  chance(probability) {
    if (typeof probability !== 'number' || !Number.isFinite(probability)
      || probability < 0 || probability > 1) {
      throw new RangeError('probability must be between 0 and 1');
    }
    return this.next() < probability;
  }
}

/** @param {number} value @returns {number} */
export function positive(value) {
  return Number.isFinite(value) && value > 0 ? value : Number.EPSILON;
}

/** @param {number[]} samples @returns {Record<string, number>} */
export function latencyMetrics(samples) {
  if (!Array.isArray(samples) || samples.length === 0
    || samples.some((sample) => typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0)) {
    throw new TypeError('latency samples must be a non-empty array of non-negative finite numbers');
  }
  const ordered = [...samples].sort((left, right) => left - right);
  const percentile = (fraction) => positive(ordered[Math.max(0, Math.ceil(fraction * ordered.length) - 1)]);
  return {
    p50Ms: percentile(0.50),
    p95Ms: percentile(0.95),
    p99Ms: percentile(0.99),
    maxLatencyMs: positive(ordered.at(-1)),
  };
}

/** @template T @param {() => Promise<T>} operation @returns {Promise<{ value: T, elapsedMs: number }>} */
export async function measureAsync(operation) {
  const started = performance.now();
  const value = await operation();
  return { value, elapsedMs: positive(performance.now() - started) };
}

/** @param {unknown} metrics @param {string} [path='metrics'] */
export function assertPositiveMetrics(metrics, path = 'metrics') {
  if (metrics === null || typeof metrics !== 'object' || Array.isArray(metrics)) {
    throw new TypeError(`${path} must be an object`);
  }
  for (const [name, value] of Object.entries(metrics)) {
    const location = `${path}.${name}`;
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || Number.isNaN(value) || value <= 0) {
        throw new RangeError(`${location} must be finite and positive; received ${value}`);
      }
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      assertPositiveMetrics(value, location);
    } else {
      throw new TypeError(`${location} must be a positive number or a metric group`);
    }
  }
}

/** @param {string} [prefix='aegis-benchmark-'] @returns {Promise<string>} */
export function temporaryBenchmarkDirectory(prefix = 'aegis-benchmark-') {
  return fs.mkdtemp(join(tmpdir(), prefix));
}

/** @param {unknown} value @param {number} [digits=3] @returns {string} */
export function formatNumber(value, digits = 3) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value);
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(digits);
}

/** @param {string} label @param {number} value @param {number} maximum @param {number} [width=32] @returns {string} */
export function asciiBar(label, value, maximum, width = 32) {
  if (!Number.isSafeInteger(width) || width < 1) throw new RangeError('width must be positive');
  const filled = Math.max(1, Math.round((value / maximum) * width));
  return `${label.padEnd(12)} | ${'#'.repeat(Math.min(width, filled))}${'.'.repeat(Math.max(0, width - filled))} ${formatNumber(value)}`;
}
