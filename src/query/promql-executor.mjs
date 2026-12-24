// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import {
  avgOverTime,
  delta,
  deriv,
  histogramQuantile,
  increase,
  irate,
  quantileOverTime,
  rate,
  sumOverTime,
} from '../tsdb/analytics.mjs';
import { canonicalSeriesKey } from '../tsdb/index.mjs';
import { parsePromQL } from './promql-parser.mjs';

/** @typedef {{ labels: Record<string, string>, timestamp: number, value: number }} InstantSample */
/** @typedef {{ labels: Record<string, string>, samples: Array<{ timestamp: number, value: number }> }} MatrixSeries */

export class PromQLExecutionError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'PromQLExecutionError';
  }
}

const MAX_EXPRESSION_DEPTH = 200;
const DEFAULT_MAX_EVALUATION_POINTS = 11_000;

/** @param {unknown} root */
function assertExpressionDepth(root) {
  const pending = [{ value: root, depth: 1, exiting: false }];
  const active = new WeakSet();
  const seen = new WeakSet();
  while (pending.length > 0) {
    const { value, depth, exiting } = pending.pop();
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    if (exiting) {
      active.delete(value);
      seen.add(value);
      continue;
    }
    if (active.has(value)) throw new PromQLExecutionError('PromQL expression must not contain cycles');
    if (depth > MAX_EXPRESSION_DEPTH) {
      throw new PromQLExecutionError(`PromQL expression exceeds maximum nesting depth of ${MAX_EXPRESSION_DEPTH}`);
    }
    active.add(value);
    pending.push({ value, depth, exiting: true });
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) {
        for (const item of child) pending.push({ value: item, depth: depth + 1, exiting: false });
      } else {
        pending.push({ value: child, depth: depth + 1, exiting: false });
      }
    }
  }
}

/** @param {number} value @returns {string} */
function formatValue(value) {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return '+Inf';
  if (value === Number.NEGATIVE_INFINITY) return '-Inf';
  return String(value);
}

/** @param {number} timestamp @returns {number} */
function seconds(timestamp) { return timestamp / 1000; }

/** @param {Record<string, string>} labels @returns {Record<string, string>} */
function withoutMetric(labels) {
  const result = { ...labels };
  delete result.__name__;
  return result;
}

/** @param {Record<string, string>} labels @param {string[]} omitted @returns {Record<string, string>} */
function omitLabels(labels, omitted) {
  const result = { ...labels };
  for (const label of omitted) delete result[label];
  return result;
}

/** @param {Record<string, string>} labels @param {string[]} selected @returns {Record<string, string>} */
function selectLabels(labels, selected) {
  return Object.fromEntries(selected.filter((label) => Object.hasOwn(labels, label)).map((label) => [label, labels[label]]));
}

/** @param {Record<string, string>} labels @param {object|null} matching @returns {string} */
function matchingKey(labels, matching) {
  const selected = matching?.on
    ? selectLabels(labels, matching.labels)
    : omitLabels(labels, ['__name__', ...(matching?.labels ?? [])]);
  return canonicalSeriesKey(selected);
}

/** @param {number[]} values @returns {number} */
function mean(values) {
  if (values.length === 0) return Number.NaN;
  let result = 0;
  for (let index = 0; index < values.length; index += 1) {
    result = result * (index / (index + 1)) + values[index] / (index + 1);
  }
  return result;
}

/** @param {number[]} values @param {boolean} sample @returns {number} */
function variance(values, sample = false) {
  if (values.length === 0 || (sample && values.length < 2)) return Number.NaN;
  const average = mean(values);
  return values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - (sample ? 1 : 0));
}

/** @param {number[]} values @param {boolean} maximum @returns {number} */
function extreme(values, maximum) {
  let result = maximum ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  for (const value of values) {
    if (Number.isNaN(value)) return Number.NaN;
    if ((maximum && (value > result || (value === 0 && result === 0 && Object.is(value, 0))))
      || (!maximum && (value < result || (value === 0 && result === 0 && Object.is(value, -0))))) {
      result = value;
    }
  }
  return result;
}

/** @param {number} quantile @param {number[]} values @returns {number} */
function quantile(quantileValue, values) {
  if (values.length === 0) return Number.NaN;
  if (quantileValue < 0 || quantileValue > 1 || Number.isNaN(quantileValue)) return Number.NaN;
  const sorted = [...values].sort((left, right) => left - right);
  if (sorted.length === 1) return sorted[0];
  const rank = quantileValue * (sorted.length - 1);
  const lower = Math.floor(rank);
  const fraction = rank - lower;
  if (fraction === 0) return sorted[lower];
  return sorted[lower] * (1 - fraction) + sorted[lower + 1] * fraction;
}

/** @param {any} value @param {string} type @param {string} description @returns {any} */
function requireType(value, type, description) {
  if (value.type !== type) throw new PromQLExecutionError(`${description} requires ${type}, found ${value.type}`);
  return value.value;
}

/** @param {any} value @returns {number} */
function scalarArgument(value) {
  if (value.type === 'scalar') return value.value;
  if (value.type === 'vector' && value.value.length === 1) return value.value[0].value;
  throw new PromQLExecutionError('Expected a scalar argument');
}

/** @param {number} value @param {string} name @returns {number} */
function timestamp(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new PromQLExecutionError(`${name} must be a safe integer timestamp in milliseconds`);
  return number;
}

/** @param {unknown} value @returns {number} */
function evaluationPointLimit(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new PromQLExecutionError('maxEvaluationPoints must be a positive safe integer');
  }
  return value;
}

/** @param {object} context */
function reserveEvaluationPoint(context) {
  context.evaluation.points += 1;
  if (context.evaluation.points > context.evaluation.maxEvaluationPoints) {
    throw new PromQLExecutionError(`PromQL evaluation exceeds maximum of ${context.evaluation.maxEvaluationPoints} points`);
  }
}

export class PromQLExecutor {
  /** @param {any} tsdb @param {{ lookbackMs?: number, defaultStepMs?: number, maxEvaluationPoints?: number }} [options={}] */
  constructor(tsdb, options = {}) {
    if (tsdb === null || typeof tsdb !== 'object') throw new TypeError('PromQLExecutor requires a TSDB instance');
    this.tsdb = tsdb;
    this.lookbackMs = options.lookbackMs ?? tsdb.options?.lookbackMs ?? 300_000;
    this.defaultStepMs = options.defaultStepMs ?? 60_000;
    this.maxEvaluationPoints = evaluationPointLimit(options.maxEvaluationPoints ?? DEFAULT_MAX_EVALUATION_POINTS);
  }

  /** @param {string|object} expression @param {object|number} [options={}] @returns {Promise<object>} */
  async execute(expression, options = {}) {
    if (typeof options === 'number') options = { time: options };
    if (options.start !== undefined || options.end !== undefined || options.step !== undefined || options.range === true) {
      return this.executeRange(expression, options);
    }
    return this.executeInstant(expression, options);
  }

  query(expression, options = {}) { return this.execute(expression, options); }

  /** @param {string|object} expression @param {object|number} [options={}] @returns {Promise<object>} */
  async executeInstant(expression, options = {}) {
    if (typeof options === 'number') options = { time: options };
    const ast = typeof expression === 'string' ? parsePromQL(expression) : expression;
    if (typeof expression !== 'string') assertExpressionDepth(ast);
    const time = timestamp(options.time ?? options.timestamp ?? options.ts ?? Date.now(), 'query time');
    const context = {
      start: time,
      end: time,
      step: this.defaultStepMs,
      evaluation: {
        points: 0,
        maxEvaluationPoints: evaluationPointLimit(options.maxEvaluationPoints ?? this.maxEvaluationPoints),
      },
    };
    const evaluated = await this._evaluate(ast, time, context);
    if (evaluated.type === 'scalar') return { resultType: 'scalar', result: [seconds(time), formatValue(evaluated.value)] };
    if (evaluated.type === 'string') return { resultType: 'string', result: [seconds(time), evaluated.value] };
    if (evaluated.type !== 'vector') throw new PromQLExecutionError('An instant query must return a scalar, string, or instant vector');
    return {
      resultType: 'vector',
      result: evaluated.value.map((sample) => ({ metric: { ...sample.labels }, value: [seconds(sample.timestamp), formatValue(sample.value)] })),
    };
  }

  instant(expression, options = {}) { return this.executeInstant(expression, options); }
  queryInstant(expression, options = {}) { return this.executeInstant(expression, options); }

  /** @param {string|object} expression @param {object|number} [options={}] @param {number} [end] @param {number} [step] @returns {Promise<object>} */
  async executeRange(expression, options = {}, end = undefined, step = undefined) {
    if (typeof options === 'number') options = { start: options, end, step };
    const ast = typeof expression === 'string' ? parsePromQL(expression) : expression;
    if (typeof expression !== 'string') assertExpressionDepth(ast);
    const start = timestamp(options.start ?? options.startTs, 'range start');
    const finish = timestamp(options.end ?? options.endTs, 'range end');
    const interval = Number(options.step ?? options.stepMs ?? this.defaultStepMs);
    if (!Number.isFinite(interval) || interval <= 0) throw new PromQLExecutionError('Range query step must be positive');
    if (start > finish) throw new PromQLExecutionError('Range query start must not exceed end');
    const context = {
      start,
      end: finish,
      step: interval,
      evaluation: {
        points: 0,
        maxEvaluationPoints: evaluationPointLimit(options.maxEvaluationPoints ?? this.maxEvaluationPoints),
      },
    };
    const series = new Map();
    for (let time = start; time <= finish;) {
      reserveEvaluationPoint(context);
      const evaluated = await this._evaluate(ast, time, context);
      if (evaluated.type === 'matrix') throw new PromQLExecutionError('A range query expression must not return a range vector');
      if (evaluated.type === 'string') throw new PromQLExecutionError('A range query expression must not return a string');
      if (evaluated.type === 'scalar') {
        const entry = series.get('') ?? { key: canonicalSeriesKey({}), labels: {}, samples: [] };
        entry.samples.push({ timestamp: time, value: evaluated.value });
        series.set('', entry);
      } else {
        for (const sample of evaluated.value) {
          const key = canonicalSeriesKey(sample.labels);
          const entry = series.get(key) ?? { key, labels: { ...sample.labels }, samples: [] };
          entry.samples.push({ timestamp: time, value: sample.value });
          series.set(key, entry);
        }
      }
      const nextTime = time + interval;
      if (nextTime === time) throw new PromQLExecutionError('Range query step is too small to advance the timestamp');
      if (!Number.isSafeInteger(nextTime)) break;
      time = nextTime;
    }
    return {
      resultType: 'matrix',
      result: [...series.values()].sort((left, right) => left.key.localeCompare(right.key)).map((entry) => ({
        metric: entry.labels,
        values: entry.samples.map((sample) => [seconds(sample.timestamp), formatValue(sample.value)]),
      })),
    };
  }

  range(expression, options = {}, end = undefined, step = undefined) { return this.executeRange(expression, options, end, step); }
  queryRange(expression, options = {}, end = undefined, step = undefined) { return this.executeRange(expression, options, end, step); }

  /** @param {object} node @param {number} time @param {object} context @returns {{ time: number, context: object }} */
  _modifiedTime(node, time, context) {
    let modified = time;
    if (node.at !== null && node.at !== undefined) {
      modified = node.at === 'start' ? context.start : node.at === 'end' ? context.end : Math.round(node.at * 1000);
    }
    modified -= node.offset ?? 0;
    return { time: timestamp(modified, 'modified timestamp'), context };
  }

  /** @param {object} selector @returns {object[]} */
  _matchers(selector) {
    return [
      ...(selector.name === null ? [] : [{ label: '__name__', operator: '=', value: selector.name }]),
      ...selector.matchers,
    ];
  }

  /** @param {object} node @param {number} time @param {object} context @returns {Promise<{ type: string, value: any }>} */
  async _evaluate(node, time, context) {
    switch (node.type) {
      case 'NumberLiteral': return { type: 'scalar', value: node.value };
      case 'StringLiteral': return { type: 'string', value: node.value };
      case 'ParenExpr': return this._evaluate(node.expr, time, context);
      case 'VectorSelector': {
        const modified = this._modifiedTime(node, time, context);
        const outputTime = node.at === null || node.at === undefined ? time : node.at === 'start' ? context.start : node.at === 'end' ? context.end : Math.round(node.at * 1000);
        const series = this.tsdb.queryLatest(this._matchers(node), { ts: modified.time, lookbackMs: this.lookbackMs });
        return {
          type: 'vector',
          value: series.map((entry) => ({ labels: { ...entry.labels }, timestamp: outputTime, value: entry.samples.at(-1).value })),
        };
      }
      case 'MatrixSelector': {
        const modified = this._modifiedTime(node.selector, time, context);
        const start = timestamp(modified.time - node.range, 'range selector start');
        if (context.readOnlyMatrix && typeof this.tsdb._queryRangeViews === 'function') {
          return { type: 'matrix', value: this.tsdb._queryRangeViews(this._matchers(node.selector), start, modified.time) };
        }
        const series = this.tsdb.query(this._matchers(node.selector), start, modified.time);
        return { type: 'matrix', value: series.map((entry) => ({ labels: { ...entry.labels }, samples: entry.samples.map((sample) => ({ ...sample })) })) };
      }
      case 'SubqueryExpr': {
        const modified = this._modifiedTime(node, time, context);
        const step = node.step ?? context.step ?? this.defaultStepMs;
        if (!Number.isFinite(step) || step <= 0) throw new PromQLExecutionError('Subquery step must be positive');
        const start = timestamp(modified.time - node.range, 'subquery start');
        const series = new Map();
        for (let evaluationTime = start; evaluationTime <= modified.time;) {
          reserveEvaluationPoint(context);
          const evaluated = await this._evaluate(node.expr, evaluationTime, context);
          if (evaluated.type !== 'vector') throw new PromQLExecutionError('A subquery must return an instant vector');
          for (const sample of evaluated.value) {
            const key = canonicalSeriesKey(sample.labels);
            const entry = series.get(key) ?? { labels: sample.labels, samples: [] };
            entry.samples.push({ timestamp: evaluationTime, value: sample.value });
            series.set(key, entry);
          }
          const nextTime = evaluationTime + step;
          if (nextTime === evaluationTime) throw new PromQLExecutionError('Subquery step is too small to advance the timestamp');
          if (!Number.isSafeInteger(nextTime)) break;
          evaluationTime = nextTime;
        }
        return { type: 'matrix', value: [...series.values()] };
      }
      case 'UnaryExpr': {
        const evaluated = await this._evaluate(node.expr, time, context);
        if (evaluated.type === 'scalar') return { type: 'scalar', value: node.op === '-' ? -evaluated.value : evaluated.value };
        if (evaluated.type !== 'vector') throw new PromQLExecutionError('Unary operators require scalar or instant vector input');
        return { type: 'vector', value: evaluated.value.map((sample) => ({ ...sample, value: node.op === '-' ? -sample.value : sample.value })) };
      }
      case 'Call': return this._call(node, time, context);
      case 'AggregateExpr': return this._aggregate(node, time, context);
      case 'BinaryExpr': return this._binary(node, time, context);
      default: throw new PromQLExecutionError(`Unsupported PromQL expression: ${node.type}`);
    }
  }

  /** @param {MatrixSeries[]} matrix @param {number} time @param {(samples: object[], series: MatrixSeries) => number} operation @param {boolean} [minimumTwo=false] @returns {InstantSample[]} */
  _matrixSamples(matrix, time, operation, minimumTwo = false) {
    const output = [];
    for (const series of matrix) {
      if (minimumTwo && series.samples.length < 2) continue;
      if (series.samples.length === 0) continue;
      output.push({
        labels: withoutMetric(series.labels),
        timestamp: time,
        value: operation(series.samples, series),
      });
    }
    return output;
  }

  /** @param {object} node @param {number} time @param {object} context @returns {Promise<{ type: string, value: any }>} */
  async _call(node, time, context) {
    const name = node.name;
    const rangeFunctions = new Set(['rate', 'irate', 'increase', 'delta', 'deriv', 'avg_over_time', 'sum_over_time', 'min_over_time', 'max_over_time', 'count_over_time', 'stddev_over_time', 'stdvar_over_time', 'quantile_over_time', 'last_over_time']);
    if (rangeFunctions.has(name)) {
      const quantileFunction = name === 'quantile_over_time';
      const expected = quantileFunction ? 2 : 1;
      if (node.args.length !== expected) throw new PromQLExecutionError(`${name} expects ${expected} argument${expected === 1 ? '' : 's'}`);
      let q = null;
      if (quantileFunction) q = scalarArgument(await this._evaluate(node.args[0], time, context));
      const matrixContext = context.readOnlyMatrix ? context : { ...context, readOnlyMatrix: true };
      const matrix = requireType(await this._evaluate(node.args.at(-1), time, matrixContext), 'matrix', name);
      const minimumTwo = ['rate', 'irate', 'increase', 'delta', 'deriv'].includes(name);
      const value = this._matrixSamples(matrix, time, (samples) => {
        switch (name) {
          case 'rate': return rate(samples, node.args.at(-1).range ?? samples.at(-1).timestamp - samples[0].timestamp);
          case 'irate': return irate(samples);
          case 'increase': return increase(samples, node.args.at(-1).range ?? samples.at(-1).timestamp - samples[0].timestamp);
          case 'delta': return delta(samples, node.args.at(-1).range ?? samples.at(-1).timestamp - samples[0].timestamp);
          case 'deriv': return deriv(samples);
          case 'avg_over_time': return avgOverTime(samples);
          case 'sum_over_time': return sumOverTime(samples);
          case 'min_over_time': return extreme(samples.map((sample) => sample.value), false);
          case 'max_over_time': return extreme(samples.map((sample) => sample.value), true);
          case 'count_over_time': return samples.length;
          case 'stddev_over_time': return Math.sqrt(variance(samples.map((sample) => sample.value)));
          case 'stdvar_over_time': return variance(samples.map((sample) => sample.value));
          case 'quantile_over_time': return quantileOverTime(q, samples);
          case 'last_over_time': return samples.at(-1).value;
          default: throw new PromQLExecutionError(`Unsupported range function: ${name}`);
        }
      }, minimumTwo);
      return { type: 'vector', value };
    }
    if (name === 'histogram_quantile') {
      if (node.args.length !== 2) throw new PromQLExecutionError('histogram_quantile expects two arguments');
      const q = scalarArgument(await this._evaluate(node.args[0], time, context));
      const vector = requireType(await this._evaluate(node.args[1], time, context), 'vector', name);
      const groups = new Map();
      for (const sample of vector) {
        if (!Object.hasOwn(sample.labels, 'le')) continue;
        const labels = omitLabels(sample.labels, ['__name__', 'le']);
        const key = canonicalSeriesKey(labels);
        const group = groups.get(key) ?? { labels, buckets: [] };
        group.buckets.push({ le: sample.labels.le === '+Inf' ? Number.POSITIVE_INFINITY : Number(sample.labels.le), count: sample.value });
        groups.set(key, group);
      }
      return {
        type: 'vector',
        value: [...groups.values()].map((group) => ({ labels: group.labels, timestamp: time, value: histogramQuantile(q, group.buckets) })),
      };
    }
    if (name === 'time') {
      if (node.args.length !== 0) throw new PromQLExecutionError('time expects no arguments');
      return { type: 'scalar', value: time / 1000 };
    }
    if (name === 'vector') {
      if (node.args.length !== 1) throw new PromQLExecutionError('vector expects one argument');
      return { type: 'vector', value: [{ labels: {}, timestamp: time, value: scalarArgument(await this._evaluate(node.args[0], time, context)) }] };
    }
    if (name === 'scalar') {
      if (node.args.length !== 1) throw new PromQLExecutionError('scalar expects one argument');
      const vector = requireType(await this._evaluate(node.args[0], time, context), 'vector', name);
      return { type: 'scalar', value: vector.length === 1 ? vector[0].value : Number.NaN };
    }
    if (name === 'sort' || name === 'sort_desc') {
      if (node.args.length !== 1) throw new PromQLExecutionError(`${name} expects one argument`);
      const vector = requireType(await this._evaluate(node.args[0], time, context), 'vector', name);
      return { type: 'vector', value: [...vector].sort((left, right) => (left.value - right.value) * (name === 'sort' ? 1 : -1)) };
    }
    if (name === 'timestamp') {
      if (node.args.length !== 1) throw new PromQLExecutionError('timestamp expects one argument');
      const vector = requireType(await this._evaluate(node.args[0], time, context), 'vector', name);
      return { type: 'vector', value: vector.map((sample) => ({ ...sample, value: sample.timestamp / 1000 })) };
    }
    const vectorFunctions = new Set(['abs', 'ceil', 'floor', 'exp', 'ln', 'log2', 'log10', 'sqrt', 'sgn', 'round']);
    if (vectorFunctions.has(name)) {
      const maximumArguments = name === 'round' ? 2 : 1;
      if (node.args.length < 1 || node.args.length > maximumArguments) throw new PromQLExecutionError(`Invalid argument count for ${name}`);
      const vector = requireType(await this._evaluate(node.args[0], time, context), 'vector', name);
      const to = node.args.length === 2 ? scalarArgument(await this._evaluate(node.args[1], time, context)) : null;
      return {
        type: 'vector',
        value: vector.map((sample) => {
          let value = sample.value;
          if (name === 'abs') value = Math.abs(value);
          else if (name === 'ceil') value = Math.ceil(value);
          else if (name === 'floor') value = Math.floor(value);
          else if (name === 'exp') value = Math.exp(value);
          else if (name === 'ln') value = Math.log(value);
          else if (name === 'log2') value = Math.log2(value);
          else if (name === 'log10') value = Math.log10(value);
          else if (name === 'sqrt') value = Math.sqrt(value);
          else if (name === 'sgn') value = Math.sign(value);
          else if (name === 'round') {
            const nearest = to ?? 1;
            value = Math.round(value / nearest) * nearest;
          }
          return { ...sample, labels: withoutMetric(sample.labels), value };
        }),
      };
    }
    if (name === 'clamp' || name === 'clamp_min' || name === 'clamp_max') {
      const expected = name === 'clamp' ? 3 : 2;
      if (node.args.length !== expected) throw new PromQLExecutionError(`${name} expects ${expected} arguments`);
      const vector = requireType(await this._evaluate(node.args[0], time, context), 'vector', name);
      const first = scalarArgument(await this._evaluate(node.args[1], time, context));
      const second = name === 'clamp' ? scalarArgument(await this._evaluate(node.args[2], time, context)) : null;
      return {
        type: 'vector',
        value: vector.map((sample) => ({
          ...sample,
          value: name === 'clamp_min' ? Math.max(first, sample.value) : name === 'clamp_max' ? Math.min(first, sample.value) : Math.min(second, Math.max(first, sample.value)),
        })),
      };
    }
    throw new PromQLExecutionError(`Unsupported PromQL function: ${name}`);
  }

  /** @param {object} node @param {number} time @param {object} context @returns {Promise<{ type: string, value: any }>} */
  async _aggregate(node, time, context) {
    const vector = requireType(await this._evaluate(node.expr, time, context), 'vector', node.op);
    const parameter = node.param === null ? null : node.param.type === 'StringLiteral'
      ? node.param.value
      : scalarArgument(await this._evaluate(node.param, time, context));
    const groups = new Map();
    for (const sample of vector) {
      const labels = node.grouping === null
        ? {}
        : node.without
          ? omitLabels(sample.labels, ['__name__', ...node.grouping])
          : selectLabels(sample.labels, node.grouping);
      const key = canonicalSeriesKey(labels);
      const group = groups.get(key) ?? { labels, samples: [] };
      group.samples.push(sample);
      groups.set(key, group);
    }
    if (['topk', 'bottomk'].includes(node.op)) {
      const k = Number(parameter);
      if (!Number.isInteger(k) || k < 0) throw new PromQLExecutionError(`${node.op} parameter must be a non-negative integer`);
      const output = [];
      for (const group of groups.values()) {
        const ordered = group.samples.map((sample) => ({ sample, key: canonicalSeriesKey(sample.labels) }));
        ordered.sort((left, right) => (right.sample.value - left.sample.value) * (node.op === 'topk' ? 1 : -1)
          || left.key.localeCompare(right.key));
        for (let index = 0; index < Math.min(k, ordered.length); index += 1) output.push(ordered[index].sample);
      }
      return { type: 'vector', value: output };
    }
    const output = [];
    for (const group of groups.values()) {
      const values = group.samples.map((sample) => sample.value);
      let value;
      switch (node.op) {
        case 'sum': value = values.reduce((sum, item) => sum + item, 0); break;
        case 'avg': value = mean(values); break;
        case 'count': value = values.length; break;
        case 'min': value = extreme(values, false); break;
        case 'max': value = extreme(values, true); break;
        case 'stddev': value = Math.sqrt(variance(values)); break;
        case 'stdvar': value = variance(values); break;
        case 'quantile': value = quantile(Number(parameter), values); break;
        case 'count_values': {
          const counts = new Map();
          for (const sample of group.samples) {
            const key = formatValue(sample.value);
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
          for (const [labelValue, count] of counts) {
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(parameter)) throw new PromQLExecutionError('count_values label name is invalid');
            output.push({ labels: { ...group.labels, [parameter]: labelValue }, timestamp: time, value: count });
          }
          continue;
        }
        default: throw new PromQLExecutionError(`Unsupported aggregation: ${node.op}`);
      }
      output.push({ labels: group.labels, timestamp: time, value });
    }
    return { type: 'vector', value: output };
  }

  /** @param {string} operator @param {number} left @param {number} right @param {boolean} bool @returns {number} */
  _binaryValue(operator, left, right, bool) {
    switch (operator) {
      case '+': return left + right;
      case '-': return left - right;
      case '*': return left * right;
      case '/': return left / right;
      case '%': return left % right;
      case '^': return left ** right;
      case '==': return bool ? Number(left === right) : left;
      case '!=': return bool ? Number(left !== right) : left;
      case '>': return bool ? Number(left > right) : left;
      case '<': return bool ? Number(left < right) : left;
      case '>=': return bool ? Number(left >= right) : left;
      case '<=': return bool ? Number(left <= right) : left;
      default: throw new PromQLExecutionError(`Unsupported binary operator: ${operator}`);
    }
  }

  /** @param {string} operator @param {number} left @param {number} right @param {boolean} bool @returns {boolean} */
  _comparisonMatches(operator, left, right, bool) {
    if (bool || !['==', '!=', '>', '<', '>=', '<='].includes(operator)) return true;
    switch (operator) {
      case '==': return left === right;
      case '!=': return left !== right;
      case '>': return left > right;
      case '<': return left < right;
      case '>=': return left >= right;
      case '<=': return left <= right;
      default: return false;
    }
  }

  /** @param {object} node @param {number} time @param {object} context @returns {Promise<{ type: string, value: any }>} */
  async _binary(node, time, context) {
    const [leftResult, rightResult] = await Promise.all([
      this._evaluate(node.left, time, context),
      this._evaluate(node.right, time, context),
    ]);
    const left = leftResult.value;
    const right = rightResult.value;
    if (leftResult.type === 'scalar' && rightResult.type === 'scalar') {
      const matches = this._comparisonMatches(node.op, left, right, node.bool);
      if (!matches) throw new PromQLExecutionError('Scalar-to-scalar comparisons require the bool modifier');
      return { type: 'scalar', value: this._binaryValue(node.op, left, right, node.bool) };
    }
    if ((leftResult.type === 'scalar' && rightResult.type === 'vector') || (leftResult.type === 'vector' && rightResult.type === 'scalar')) {
      const vectorIsLeft = leftResult.type === 'vector';
      const vector = vectorIsLeft ? left : right;
      const output = [];
      for (const sample of vector) {
        const a = vectorIsLeft ? sample.value : left;
        const b = vectorIsLeft ? right : sample.value;
        if (!this._comparisonMatches(node.op, a, b, node.bool)) continue;
        output.push({
          ...sample,
          labels: withoutMetric(sample.labels),
          value: this._binaryValue(node.op, a, b, node.bool),
        });
      }
      return { type: 'vector', value: output };
    }
    if (leftResult.type !== 'vector' || rightResult.type !== 'vector') throw new PromQLExecutionError(`Binary ${node.op} requires scalar or instant vector operands`);
    const matching = node.matching;
    if (['and', 'or', 'unless'].includes(node.op)) {
      const rightKeys = new Set(right.map((sample) => matchingKey(sample.labels, matching)));
      const leftKeys = new Set(left.map((sample) => matchingKey(sample.labels, matching)));
      if (node.op === 'and') return { type: 'vector', value: left.filter((sample) => rightKeys.has(matchingKey(sample.labels, matching))) };
      if (node.op === 'unless') return { type: 'vector', value: left.filter((sample) => !rightKeys.has(matchingKey(sample.labels, matching))) };
      return { type: 'vector', value: [...left, ...right.filter((sample) => !leftKeys.has(matchingKey(sample.labels, matching)))] };
    }
    const manySide = matching?.group === 'left' ? right : matching?.group === 'right' ? left : null;
    const oneSide = matching?.group === 'left' ? left : matching?.group === 'right' ? right : null;
    if (manySide !== null) {
      const oneKeys = new Set();
      for (const sample of oneSide) {
        const key = matchingKey(sample.labels, matching);
        if (oneKeys.has(key)) throw new PromQLExecutionError('Multiple matches on the one side of vector matching');
        oneKeys.add(key);
      }
    }
    const rightMap = new Map();
    for (const sample of right) {
      const key = matchingKey(sample.labels, matching);
      const bucket = rightMap.get(key) ?? [];
      bucket.push(sample);
      rightMap.set(key, bucket);
    }
    const output = [];
    const matchedLeftKeys = new Set();
    for (const leftSample of left) {
      const key = matchingKey(leftSample.labels, matching);
      const candidates = rightMap.get(key) ?? [];
      if (matching?.group === 'right') {
        for (const rightSample of candidates) this._emitMatched(output, node, leftSample, rightSample, time);
      } else {
        if (candidates.length > 1 && matching?.group !== 'left') throw new PromQLExecutionError('Many-to-many vector matching is not allowed');
        if (candidates.length === 1) {
          if (matching?.group !== 'left' && matchedLeftKeys.has(key)) throw new PromQLExecutionError('Many-to-many vector matching is not allowed');
          matchedLeftKeys.add(key);
          this._emitMatched(output, node, leftSample, candidates[0], time);
        }
      }
    }
    return { type: 'vector', value: output };
  }

  /** @param {InstantSample[]} output @param {object} node @param {InstantSample} left @param {InstantSample} right @param {number} time */
  _emitMatched(output, node, left, right, time) {
    if (!this._comparisonMatches(node.op, left.value, right.value, node.bool)) return;
    const groupRight = node.matching?.group === 'right';
    const labels = { ...(groupRight ? right.labels : left.labels) };
    const one = node.matching?.group === 'left' ? right : groupRight ? left : null;
    if (one !== null) {
      for (const label of node.matching.include) {
        if (Object.hasOwn(one.labels, label)) labels[label] = one.labels[label];
        else delete labels[label];
      }
    }
    output.push({
      labels: withoutMetric(labels),
      timestamp: time,
      value: this._binaryValue(node.op, left.value, right.value, node.bool),
    });
  }
}

export { PromQLExecutor as PromQLQueryExecutor };
export default PromQLExecutor;
