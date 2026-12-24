import { resolve } from 'node:path';

import { AegisEngine } from '../../src/engine/aegis-engine.mjs';
import { PromQLExecutor } from '../../src/query/promql-executor.mjs';
import { canonicalSeriesKey, normalizeLabelSet } from '../../src/tsdb/index.mjs';

const STATE_KEY = 'iot-telemetry:state:v1';
const STATE_VERSION = 1;
const DEFAULT_ROLLUP_INTERVAL_MS = 60_000;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ROLLUP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ROLLUP_FUNCTIONS = new Set(['avg', 'min', 'max', 'sum', 'count']);
const ALERT_OPERATORS = new Set(['>', '>=', '<', '<=', '==', '!=']);

/** @typedef {{ timestamp: number, value: number }} Sample */
/** @typedef {{ labels: Record<string, string>, samples: Sample[] }} Series */

export class TelemetryServiceError extends Error {
  /** @param {string} code @param {string} message @param {number} [status=400] @param {object} [options] */
  constructor(code, message, status = 400, options = {}) {
    super(message, options);
    this.name = 'TelemetryServiceError';
    this.code = code;
    this.status = status;
  }
}

/** @param {unknown} value @param {string} name @returns {Record<string, any>} */
function object(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TelemetryServiceError('INVALID_REQUEST', `${name} must be an object`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function safeInteger(value, name) {
  if (!Number.isSafeInteger(value)) {
    throw new TelemetryServiceError('INVALID_TIMESTAMP', `${name} must be a safe integer`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function positiveInteger(value, name) {
  safeInteger(value, name);
  if (value < 1) {
    throw new TelemetryServiceError('INVALID_DURATION', `${name} must be a positive safe integer`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function retentionDuration(value, name) {
  if (value === Number.POSITIVE_INFINITY) return value;
  return positiveInteger(value, name);
}

/** @param {unknown} value @param {string} name @returns {string} */
function nonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TelemetryServiceError('INVALID_REQUEST', `${name} must be a non-empty string`);
  }
  return value;
}

/** @param {unknown} value @returns {number} */
function sampleValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TelemetryServiceError('INVALID_VALUE', 'sample value must be a finite number');
  }
  return value;
}

/** @param {unknown} value @returns {string[]} */
function aggregations(value = ['avg', 'min', 'max']) {
  if (!Array.isArray(value) || value.length === 0 || new Set(value).size !== value.length
    || value.some((entry) => !ROLLUP_FUNCTIONS.has(entry))) {
    throw new TelemetryServiceError(
      'INVALID_ROLLUP',
      'aggregations must contain unique avg, min, max, sum, or count functions',
    );
  }
  return [...value];
}

/** @param {unknown} options @param {number} defaultInterval @param {number} defaultRetention @returns {Array<{ resolutionMs: number, retentionMs: number, aggregations: string[] }>} */
function rollupRules(options, defaultInterval, defaultRetention) {
  if (options.rollups === false) return [];
  const configured = options.rollups ?? [{
    resolutionMs: options.rollupIntervalMs ?? defaultInterval,
    retentionMs: options.rollupRetentionMs ?? defaultRetention,
    aggregations: options.aggregations ?? ['avg', 'min', 'max'],
  }];
  if (!Array.isArray(configured)) {
    throw new TelemetryServiceError('INVALID_ROLLUP', 'rollups must be an array or false');
  }
  const resolutions = new Set();
  return configured.map((entry, index) => {
    object(entry, `rollup rule ${index}`);
    const resolutionMs = positiveInteger(
      entry.resolutionMs ?? entry.intervalMs,
      `rollup rule ${index} resolutionMs`,
    );
    if (resolutions.has(resolutionMs)) {
      throw new TelemetryServiceError('INVALID_ROLLUP', 'rollup resolutions must be unique');
    }
    resolutions.add(resolutionMs);
    return {
      resolutionMs,
      retentionMs: retentionDuration(
        entry.retentionMs ?? defaultRetention,
        `rollup rule ${index} retentionMs`,
      ),
      aggregations: aggregations(entry.aggregations ?? entry.functions),
    };
  });
}

/** @param {unknown} value @returns {Array<{ name: string, expression: string }>} */
function alertRules(value) {
  if (value === false || value === null) return [];
  const configured = value ?? [{ name: 'high-temperature', expression: 'temperature > 80' }];
  if (!Array.isArray(configured)) {
    throw new TelemetryServiceError('INVALID_ALERT', 'alerts must be an array or false');
  }
  const names = new Set();
  return configured.map((entry, index) => {
    object(entry, `alert rule ${index}`);
    const name = nonEmptyString(entry.name ?? entry.id, `alert rule ${index} name`);
    if (names.has(name)) throw new TelemetryServiceError('INVALID_ALERT', 'alert names must be unique');
    names.add(name);
    let expression = entry.expression ?? entry.expr;
    if (expression === undefined && entry.metric !== undefined) {
      const metric = nonEmptyString(entry.metric, `alert rule ${index} metric`);
      if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/u.test(metric)) {
        throw new TelemetryServiceError('INVALID_ALERT', 'alert metric must be a PromQL metric name');
      }
      const operator = entry.operator ?? '>';
      if (!ALERT_OPERATORS.has(operator)) {
        throw new TelemetryServiceError('INVALID_ALERT', `alert rule ${index} has an invalid operator`);
      }
      const threshold = sampleValue(entry.threshold);
      expression = `${metric} ${operator} ${threshold}`;
    }
    nonEmptyString(expression, `alert rule ${index} expression`);
    return { name, expression };
  });
}

/** @param {unknown} record @param {() => number} now @returns {{ metric: string, labels: Record<string, string>, timestamp: number, value: number }} */
function normalizeIngest(record, now) {
  object(record, 'ingest record');
  const timestamp = safeInteger(record.timestamp ?? record.ts ?? now(), 'sample timestamp');
  return {
    metric: nonEmptyString(record.metric, 'metric'),
    labels: normalizeLabelSet(record.labels ?? {}),
    timestamp,
    value: sampleValue(record.value),
  };
}

/** @param {unknown} block @returns {object} */
function blockSummary(block) {
  return {
    id: block.id,
    resolutionMs: block.resolutionMs,
    minTime: block.minTime,
    maxTime: block.maxTime,
    numSeries: block.numSeries,
    numSamples: block.numSamples,
  };
}

/** @param {unknown} status @returns {object} */
function copyAlert(status) {
  return {
    ...status,
    series: status.series.map((entry) => ({
      metric: { ...entry.metric },
      value: [...entry.value],
    })),
  };
}

/** @param {unknown} value @returns {{ completedRollups: Map<string, string>, alerts: Map<string, object> }} */
function decodeState(value) {
  const completedRollups = new Map();
  const alerts = new Map();
  if (value === null) return { completedRollups, alerts };
  try {
    const state = JSON.parse(value.toString('utf8'));
    if (state?.version !== STATE_VERSION || !Array.isArray(state.completedRollups)
      || state.completedRollups.some((entry) => !Array.isArray(entry) || entry.length !== 2
        || typeof entry[0] !== 'string' || typeof entry[1] !== 'string')
      || state.alerts === null || typeof state.alerts !== 'object' || Array.isArray(state.alerts)) {
      throw new Error('invalid state shape');
    }
    for (const [id, revision] of state.completedRollups) completedRollups.set(id, revision);
    for (const [name, status] of Object.entries(state.alerts)) {
      if (typeof name !== 'string' || status === null || typeof status !== 'object'
        || typeof status.firing !== 'boolean' || !Number.isSafeInteger(status.evaluatedAt)
        || (status.since !== null && !Number.isSafeInteger(status.since))) {
        throw new Error('invalid alert state');
      }
      alerts.set(name, {
        firing: status.firing,
        since: status.since,
        evaluatedAt: status.evaluatedAt,
      });
    }
    return { completedRollups, alerts };
  } catch (error) {
    throw new TelemetryServiceError('CORRUPT_STATE', 'Stored telemetry service state is invalid', 500, {
      cause: error,
    });
  }
}

export class TelemetryService {
  /** @param {string | object} directory @param {object} [options] */
  constructor(directory, options = {}) {
    if (directory !== null && typeof directory === 'object') {
      options = directory;
      directory = options.directory ?? options.dataDir ?? options.path;
    }
    if (typeof directory !== 'string' || directory.length === 0) {
      throw new TypeError('TelemetryService directory must be a non-empty string');
    }
    object(options, 'TelemetryService options');
    this.directory = resolve(directory);
    this.options = { ...options };
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    if (typeof this.now !== 'function') {
      throw new TelemetryServiceError('INVALID_CLOCK', 'now must be a function');
    }
    this.retentionMs = retentionDuration(options.retentionMs ?? DEFAULT_RETENTION_MS, 'retentionMs');
    this.rollups = rollupRules(
      options,
      DEFAULT_ROLLUP_INTERVAL_MS,
      DEFAULT_ROLLUP_RETENTION_MS,
    );
    this.alertRules = alertRules(options.alerts);
    this.engine = null;
    this.executor = null;
    this._closed = true;
    this._closePromise = null;
    this._tail = Promise.resolve();
    this._completedRollups = new Map();
    this._alerts = new Map();
    this._lastMaintenance = { rollups: [], pruned: [], alerts: [] };
  }

  /** @param {string | object} directory @param {object} [options] @returns {Promise<TelemetryService>} */
  static async open(directory, options = {}) {
    return new TelemetryService(directory, options).open();
  }

  get closed() { return this._closed; }

  async open() {
    if (!this._closed || this.engine !== null) throw new Error('TelemetryService is already open');
    const syncOnWrite = this.options.syncOnWrite ?? true;
    if (typeof syncOnWrite !== 'boolean') {
      throw new TelemetryServiceError('INVALID_REQUEST', 'syncOnWrite must be boolean');
    }
    this.engine = await AegisEngine.open(this.directory, {
      graph: false,
      search: false,
      vectors: false,
      rtree: false,
      syncOnWrite,
      lsm: {
        backgroundFlush: false,
        backgroundCompaction: false,
        ...this.options.lsm,
      },
      tsdb: {
        retentionMs: this.retentionMs,
        retentionTiers: this.rollups.map((rule) => ({
          resolutionMs: rule.resolutionMs,
          retentionMs: rule.retentionMs,
        })),
        ...this.options.tsdb,
        ...(this.options.lookbackMs === undefined ? {} : { lookbackMs: this.options.lookbackMs }),
      },
    });
    this.executor = new PromQLExecutor(this.engine.tsdb, {
      ...(this.options.lookbackMs === undefined ? {} : { lookbackMs: this.options.lookbackMs }),
      ...(this.options.defaultStepMs === undefined ? {} : { defaultStepMs: this.options.defaultStepMs }),
    });
    try {
      const state = decodeState(await this.engine.store.get(STATE_KEY));
      this._completedRollups = state.completedRollups;
      this._alerts = state.alerts;
      this._closed = false;
      await this._evaluateAlertsNow(safeInteger(this.now(), 'current timestamp'));
      await this._runRollupsNow(safeInteger(this.now(), 'current timestamp'));
      return this;
    } catch (error) {
      this._closed = true;
      await this.engine.close().catch(() => undefined);
      this.engine = null;
      this.executor = null;
      throw error;
    }
  }

  _requireOpen() {
    if (this._closed || this.engine === null) {
      throw new TelemetryServiceError('SERVICE_CLOSED', 'TelemetryService is closed', 503);
    }
  }

  /** @template T @param {() => Promise<T>} operation @returns {Promise<T>} */
  _enqueue(operation) {
    const result = this._tail.then(operation);
    this._tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async _persistStateNow() {
    const alerts = {};
    for (const [name, status] of this._alerts) {
      alerts[name] = {
        firing: status.firing === true,
        since: status.since ?? null,
        evaluatedAt: status.evaluatedAt,
      };
    }
    await this.engine.store.put(STATE_KEY, JSON.stringify({
      version: STATE_VERSION,
      completedRollups: [...this._completedRollups].sort(([left], [right]) => left.localeCompare(right)),
      alerts,
    }));
  }

  /** @param {number} now @returns {Promise<object[]>} */
  async _runRollupsNow(now) {
    safeInteger(now, 'rollup timestamp');
    if (this.rollups.length === 0) return [];
    const raw = this.engine.tsdb.query([], Number.MIN_SAFE_INTEGER, now);
    const buckets = new Map();
    for (const rule of this.rollups) {
      for (const series of raw) {
        const seriesKey = canonicalSeriesKey(series.labels);
        const seriesBuckets = new Map();
        for (const sample of series.samples) {
          const bucketStart = Math.floor(sample.timestamp / rule.resolutionMs) * rule.resolutionMs;
          safeInteger(bucketStart, 'rollup bucket timestamp');
          const bucketEnd = safeInteger(bucketStart + rule.resolutionMs, 'rollup bucket end');
          if (bucketEnd > now) continue;
          const samples = seriesBuckets.get(bucketStart) ?? [];
          samples.push(sample);
          seriesBuckets.set(bucketStart, samples);
        }
        for (const [bucketStart, samples] of seriesBuckets) {
          const bucketEnd = bucketStart + rule.resolutionMs;
          const groupKey = `${rule.resolutionMs}:${bucketStart}`;
          const group = buckets.get(groupKey) ?? {
            rule,
            bucketStart,
            bucketEnd,
            revisions: new Map(),
            pending: false,
          };
          const id = JSON.stringify([rule.resolutionMs, bucketStart, seriesKey]);
          const revision = JSON.stringify(samples);
          group.revisions.set(id, revision);
          if (this._completedRollups.get(id) !== revision) group.pending = true;
          buckets.set(groupKey, group);
        }
      }
    }
    const blocks = [];
    const pending = [...buckets.values()].filter((group) => group.pending)
      .sort((left, right) => left.bucketStart - right.bucketStart
        || left.rule.resolutionMs - right.rule.resolutionMs);
    for (const group of pending) {
      const block = await this.engine.tsdb.downsample({
        resolutionMs: group.rule.resolutionMs,
        sourceResolutionMs: 0,
        aggregations: group.rule.aggregations,
        startTs: group.bucketStart,
        endTs: group.bucketEnd - 1,
      });
      if (block !== null) blocks.push(blockSummary(block));
      for (const [id, revision] of group.revisions) this._completedRollups.set(id, revision);
    }
    if (pending.length > 0) await this._persistStateNow();
    return blocks;
  }

  /** @param {number | object} [options] @returns {Promise<object[]>} */
  runRollups(options = {}) {
    this._requireOpen();
    if (typeof options === 'number') options = { time: options };
    object(options, 'rollup options');
    const now = safeInteger(options.time ?? options.timestamp ?? this.now(), 'rollup timestamp');
    return this._enqueue(async () => {
      const rollups = await this._runRollupsNow(now);
      this._lastMaintenance = { ...this._lastMaintenance, rollups };
      return rollups;
    });
  }

  /** @param {number} now @returns {Promise<object[]>} */
  async _evaluateAlertsNow(now) {
    const statuses = [];
    for (const rule of this.alertRules) {
      const result = await this.executor.executeInstant(rule.expression, { time: now });
      if (result.resultType !== 'vector') {
        throw new TelemetryServiceError(
          'INVALID_ALERT',
          `Alert ${rule.name} must evaluate to an instant vector`,
          500,
        );
      }
      const firing = result.result.length > 0;
      const previous = this._alerts.get(rule.name);
      const status = {
        name: rule.name,
        expression: rule.expression,
        state: firing ? 'firing' : 'inactive',
        firing,
        since: firing ? previous?.firing ? previous.since ?? now : now : null,
        evaluatedAt: now,
        series: result.result.map((entry) => ({
          metric: { ...entry.metric },
          value: [...entry.value],
        })),
      };
      this._alerts.set(rule.name, status);
      statuses.push(copyAlert(status));
    }
    for (const name of this._alerts.keys()) {
      if (!this.alertRules.some((rule) => rule.name === name)) this._alerts.delete(name);
    }
    await this._persistStateNow();
    return statuses;
  }

  /** @param {number | object} [options] @returns {Promise<object[]>} */
  evaluateAlerts(options = {}) {
    this._requireOpen();
    if (typeof options === 'number') options = { time: options };
    object(options, 'alert evaluation options');
    const now = safeInteger(options.time ?? options.timestamp ?? this.now(), 'alert timestamp');
    return this._enqueue(async () => {
      const alerts = await this._evaluateAlertsNow(now);
      this._lastMaintenance = { ...this._lastMaintenance, alerts };
      return alerts;
    });
  }

  /** @returns {object[]} */
  getAlerts() {
    this._requireOpen();
    return [...this._alerts.values()].map(copyAlert);
  }

  alertStatus() { return this.getAlerts(); }

  /** @param {number} now @param {boolean} flush @returns {Promise<{ rollups: object[], pruned: string[], alerts: object[] }>} */
  async _maintainNow(now, flush) {
    const rollups = await this._runRollupsNow(now);
    if (flush) await this.engine.tsdb.flush();
    const pruned = await this.engine.tsdb.applyRetention(now);
    const alerts = await this._evaluateAlertsNow(now);
    this._lastMaintenance = { rollups, pruned, alerts };
    return this._lastMaintenance;
  }

  /** @param {number | object} [options] @returns {Promise<{ rollups: object[], pruned: string[], alerts: object[] }>} */
  maintain(options = {}) {
    this._requireOpen();
    if (typeof options === 'number') options = { time: options };
    object(options, 'maintenance options');
    const now = safeInteger(options.time ?? options.timestamp ?? this.now(), 'maintenance timestamp');
    return this._enqueue(() => this._maintainNow(now, true));
  }

  /** @param {number | object} [options] @returns {Promise<string[]>} */
  pruneRetention(options = {}) {
    this._requireOpen();
    if (typeof options === 'number') options = { time: options };
    object(options, 'retention options');
    const now = safeInteger(options.time ?? options.timestamp ?? this.now(), 'retention timestamp');
    return this._enqueue(async () => {
      const result = await this._maintainNow(now, true);
      return result.pruned;
    });
  }

  /** @param {string | object} metric @param {object} [labels] @param {number} [timestamp] @param {number} [value] @returns {Promise<object>} */
  ingest(metric, labels = {}, timestamp = undefined, value = undefined) {
    this._requireOpen();
    const record = metric !== null && typeof metric === 'object'
      ? metric
      : { metric, labels, timestamp, value };
    const normalized = normalizeIngest(record, this.now);
    return this._enqueue(async () => {
      const sample = await this.engine.tsdb.ingest(
        normalized.metric,
        normalized.labels,
        normalized.timestamp,
        normalized.value,
      );
      await this._maintainNow(safeInteger(this.now(), 'current timestamp'), false);
      return { ...sample, labels: { ...sample.labels } };
    });
  }

  /** @param {Iterable<object>} records @returns {Promise<number>} */
  ingestBatch(records) {
    this._requireOpen();
    if (records === null || records === undefined || typeof records[Symbol.iterator] !== 'function') {
      throw new TelemetryServiceError('INVALID_REQUEST', 'ingest records must be iterable');
    }
    const normalized = Array.from(records, (record) => normalizeIngest(record, this.now));
    return this._enqueue(async () => {
      const count = await this.engine.tsdb.ingestBatch(normalized);
      if (count > 0) await this._maintainNow(safeInteger(this.now(), 'current timestamp'), false);
      return count;
    });
  }

  /** @param {string | object} metric @param {object | number} [labels] @param {number} [startTs] @param {number} [endTs] @param {object} [options] @returns {Promise<Series[]>} */
  query(metric, labels = {}, startTs = undefined, endTs = undefined, options = {}) {
    this._requireOpen();
    if (metric !== null && typeof metric === 'object') {
      const request = metric;
      options = request;
      startTs = request.start ?? request.startTs;
      endTs = request.end ?? request.endTs;
      labels = request.labels ?? {};
      metric = request.metric;
    }
    if (typeof labels === 'number') {
      options = endTs ?? {};
      endTs = startTs;
      startTs = labels;
      labels = {};
    }
    object(labels, 'query labels');
    object(options, 'query options');
    const start = safeInteger(startTs ?? Number.MIN_SAFE_INTEGER, 'query start');
    const end = safeInteger(endTs ?? this.now(), 'query end');
    if (start > end) throw new TelemetryServiceError('INVALID_RANGE', 'query start must not exceed end');
    const matchers = Object.entries(normalizeLabelSet(labels)).map(([label, value]) => ({
      label,
      operator: '=',
      value,
    }));
    if (metric !== undefined && metric !== null) {
      matchers.push({ label: '__name__', operator: '=', value: nonEmptyString(metric, 'metric') });
    }
    return this._enqueue(async () => this.engine.tsdb.query(matchers, start, end, {
      resolutionMs: options.resolutionMs ?? 0,
      includeRollups: options.includeRollups ?? false,
    }));
  }

  /** @param {string} expression @param {object | number} [options] @param {number} [end] @param {number} [step] @returns {Promise<object>} */
  queryRange(expression, options = {}, end = undefined, step = undefined) {
    this._requireOpen();
    nonEmptyString(expression, 'PromQL expression');
    if (typeof options === 'number') options = { start: options, end, step };
    object(options, 'range query options');
    return this._enqueue(() => this.executor.executeRange(expression, options));
  }

  async flush() {
    this._requireOpen();
    return this._enqueue(() => this.engine.flush());
  }

  async compact() {
    this._requireOpen();
    return this._enqueue(async () => {
      await this._runRollupsNow(safeInteger(this.now(), 'current timestamp'));
      return this.engine.compact();
    });
  }

  stats() {
    this._requireOpen();
    return this._enqueue(async () => ({
      directory: this.directory,
      closed: this._closed,
      rollupRules: this.rollups.map((rule) => ({ ...rule, aggregations: [...rule.aggregations] })),
      completedRollups: this._completedRollups.size,
      firingAlerts: [...this._alerts.values()].filter((alert) => alert.firing).length,
      lastMaintenance: {
        rollups: this._lastMaintenance.rollups.map((block) => ({ ...block })),
        pruned: [...this._lastMaintenance.pruned],
        alerts: this._lastMaintenance.alerts.map(copyAlert),
      },
      tsdb: this.engine.tsdb.stats(),
    }));
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    if (this._closed || this.engine === null) return;
    this._closed = true;
    this._closePromise = (async () => {
      await this._tail;
      await this.engine.close();
    })();
    return this._closePromise;
  }
}

export default TelemetryService;
