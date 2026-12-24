// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { AGGREGATES, isNull, nameKey, QueryExecutionError } from '../shared.mjs';
import { aggregateMapKey, compareValues, EMPTY_GROUP, singleValueKey, stableKey } from '../values.mjs';
import { asOperator, VectorOperator } from './base.mjs';

/**
 * Adds an aggregate input to a running sum, promoting number sums to bigint
 * when an exact bigint value arrives. Mixing bigint with non-integral values
 * is a query error rather than a raw TypeError.
 * @param {any} sum @param {any} value @returns {any}
 */
function addToSum(sum, value) {
  if (typeof value === 'bigint') {
    if (typeof sum === 'number' && !Number.isInteger(sum)) {
      throw new QueryExecutionError('Cannot sum BIGINT and non-integer values');
    }
    return (typeof sum === 'bigint' ? sum : BigInt(sum)) + value;
  }
  if (typeof sum === 'bigint') {
    if (typeof value === 'number' && Number.isInteger(value)) return sum + BigInt(value);
    throw new QueryExecutionError('Cannot sum BIGINT and non-integer values');
  }
  return sum + value;
}

/**
 * Incrementally folds aggregate inputs in row order without materializing
 * per-group row arrays or intermediate value lists.
 */
export class AggregateAccumulator {
  /** @param {string} name @param {boolean} distinct */
  constructor(name, distinct) {
    if (!AGGREGATES.has(name)) throw new QueryExecutionError(`Unsupported aggregate function: ${name}`);
    this.name = name;
    this.distinct = distinct;
    /** @type {Set<any> | null} */
    this.seen = distinct ? new Set() : null;
    this.count = 0;
    this.sum = 0;
    this.best = undefined;
  }

  /** @param {any} value */
  push(value) {
    switch (this.name) {
      case 'count':
        this.count += 1;
        break;
      case 'sum':
      case 'avg':
        this.sum = addToSum(this.sum, value);
        this.count += 1;
        break;
      case 'min':
        if (this.count === 0 || compareValues(value, this.best) < 0) this.best = value;
        this.count += 1;
        break;
      case 'max':
        if (this.count === 0 || compareValues(value, this.best) > 0) this.best = value;
        this.count += 1;
        break;
    }
  }

  /** @returns {any} */
  result() {
    switch (this.name) {
      case 'count': return this.count;
      case 'sum': return this.count === 0 ? null : this.sum;
      case 'avg': return this.count === 0 ? null : (typeof this.sum === 'bigint' ? Number(this.sum) / this.count : this.sum / this.count);
      case 'min':
      case 'max': return this.count === 0 ? null : this.best;
      default: throw new QueryExecutionError(`Unsupported aggregate function: ${this.name}`);
    }
  }
}

/**
 * Evaluates one aggregate's arguments at most once per row and folds the
 * non-null (or distinct) value into its accumulator.
 *
 * @param {AggregateAccumulator} accumulator
 * @param {{ star?: boolean, args?: Function[] }} spec
 * @param {boolean} emptyArgsAreStar
 * @param {any} row
 * @param {import('../shared.mjs').ColumnDescriptor[]} columns
 * @param {(expression: any, row: any, columns: import('../shared.mjs').ColumnDescriptor[]) => Promise<any>} evaluate
 */
export async function foldAggregate(accumulator, spec, emptyArgsAreStar, row, columns, evaluate) {
  const expressions = spec.args ?? [];
  const isStar = Boolean(spec.star) || (emptyArgsAreStar && expressions.length === 0);
  if (expressions.length === 0) {
    if (!isStar) return;
    if (accumulator.distinct) {
      if (accumulator.seen.has(EMPTY_GROUP)) return;
      accumulator.seen.add(EMPTY_GROUP);
    }
    accumulator.push(1);
    return;
  }
  if (expressions.length === 1) {
    const argument = await evaluate(expressions[0], row, columns);
    if (!spec.star && isNull(argument)) return;
    if (accumulator.distinct) {
      const distinctKey = singleValueKey(argument);
      if (accumulator.seen.has(distinctKey)) return;
      accumulator.seen.add(distinctKey);
    }
    accumulator.push(spec.star ? 1 : argument);
    return;
  }
  const args = [];
  for (const expression of expressions) args.push(await evaluate(expression, row, columns));
  const value = spec.star ? 1 : args[0];
  if (!spec.star && isNull(value)) return;
  if (accumulator.distinct) {
    const distinctKey = stableKey(args);
    if (accumulator.seen.has(distinctKey)) return;
    accumulator.seen.add(distinctKey);
  }
  accumulator.push(value);
}

export class HashAggregateOperator extends VectorOperator {
  /**
   * @param {any} input
   * @param {{ groupBy?: Function[], aggregates?: Array<{ name: string, args?: Function[], star?: boolean, distinct?: boolean, alias?: string }> }} [options={}]
   */
  constructor(input, options = {}) {
    super();
    this.input = asOperator(input);
    this.groupBy = options.groupBy ?? [];
    this.aggregates = options.aggregates ?? [];
    this.schema = [
      ...this.groupBy.map((_, index) => ({ name: `group${index + 1}`, key: `c${index}` })),
      ...this.aggregates.map((aggregate, index) => ({ name: aggregate.alias ?? aggregate.name, key: `c${this.groupBy.length + index}` })),
    ];
  }

  async collect() {
    const groups = new Map();
    const evaluate = (expression, row, columns) => expression(row, columns);
    const processRow = async (row, columns) => {
      let key;
      let keys = null;
      if (this.groupBy.length === 0) {
        key = EMPTY_GROUP;
      } else if (this.groupBy.length === 1) {
        const single = await this.groupBy[0](row, columns);
        key = singleValueKey(single);
        keys = [single];
      } else {
        keys = [];
        for (const expression of this.groupBy) keys.push(await expression(row, columns));
        key = aggregateMapKey(keys);
      }
      let group = groups.get(key);
      if (group === undefined) {
        group = {
          keys: keys ?? [],
          accumulators: this.aggregates.map((aggregate) => new AggregateAccumulator(nameKey(aggregate.name), Boolean(aggregate.distinct))),
        };
        groups.set(key, group);
      }
      for (let index = 0; index < this.aggregates.length; index += 1) {
        await foldAggregate(group.accumulators[index], this.aggregates[index], false, row, columns, evaluate);
      }
    };

    if (this.input.next === VectorOperator.prototype.next) {
      const input = await this.input.collect();
      for (const row of input.rows) await processRow(row, input.columns);
    } else {
      await this.input.open();
      try {
        while (true) {
          const batch = await this.input.next();
          if (batch === null) break;
          const rows = batch.toRows();
          for (const row of rows) await processRow(row, this.input.schema);
        }
      } finally {
        await this.input.close();
      }
    }

    if (groups.size === 0 && this.groupBy.length === 0) {
      groups.set(EMPTY_GROUP, {
        keys: [],
        accumulators: this.aggregates.map((aggregate) => new AggregateAccumulator(nameKey(aggregate.name), Boolean(aggregate.distinct))),
      });
    }
    const groupCount = this.groupBy.length;
    const output = [];
    for (const group of groups.values()) {
      const row = {};
      for (let index = 0; index < groupCount; index += 1) row[`c${index}`] = group.keys[index];
      for (let index = 0; index < this.aggregates.length; index += 1) {
        row[`c${groupCount + index}`] = group.accumulators[index].result();
      }
      output.push(row);
    }
    return { columns: this.schema, rows: output };
  }
}
