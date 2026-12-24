// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { AGGREGATES, functionName, isNull, QueryExecutionError, WINDOW_FUNCTIONS } from '../shared.mjs';
import { aggregateMapKey, compareValues, singleValueKey, stableKey } from '../values.mjs';
import { AggregateAccumulator, foldAggregate } from './aggregate.mjs';
import { asOperator, VectorOperator } from './base.mjs';

/** @param {object} expression @param {string} name */
function validateWindowSignature(expression, name) {
  const label = name.toUpperCase();
  if (name === 'row_number' || name === 'rank' || name === 'dense_rank') {
    if (expression.star || expression.distinct || expression.args.length > 0) {
      throw new QueryExecutionError(`${label}() does not accept arguments`);
    }
    return;
  }
  if (!AGGREGATES.has(name)) return;
  if (name !== 'count' && expression.star) throw new QueryExecutionError(`${label} does not accept *`);
  if (!expression.star && expression.args.length !== 1) {
    throw new QueryExecutionError(`${label} window function requires exactly one argument`);
  }
}

/** @param {object} frame @param {number} position @param {number} partitionLength @param {number} peerGroup @param {number[]} groupStarts @param {number[]} groupEnds @returns {[number, number]} */
function rowsFrame(frame, position, partitionLength, peerGroup, groupStarts, groupEnds) {
  const start = frame?.start ?? { kind: 'UNBOUNDED PRECEDING', value: null };
  const end = frame?.end ?? { kind: 'CURRENT ROW', value: null };
  const groups = frame?.unit === 'GROUPS';
  const resolve = (bound, isStart) => {
    const offset = bound.value === null || bound.value === undefined ? 0 : Number(bound.value);
    const current = groups ? peerGroup : position;
    switch (bound.kind) {
      case 'UNBOUNDED PRECEDING': return 0;
      case 'UNBOUNDED FOLLOWING': return (groups ? groupStarts.length : partitionLength) - 1;
      case 'CURRENT ROW': return current;
      case 'PRECEDING': return current - offset;
      case 'FOLLOWING': return current + offset;
      default: return isStart ? 0 : current;
    }
  };
  let first = Math.max(0, Math.ceil(resolve(start, true)));
  let last = Math.min((groups ? groupStarts.length : partitionLength) - 1, Math.floor(resolve(end, false)));
  if (groups) {
    first = groupStarts[first] ?? partitionLength;
    last = groupEnds[last] ?? -1;
  }
  return [first, last];
}

/** @param {number[]} ordered @param {Map<number, any[]>} sortKeys @param {any} boundary @param {boolean} descending @returns {number} */
function rangeFrameFirst(ordered, sortKeys, boundary, descending) {
  if (descending) {
    return ordered.length > 0 && compareValues(sortKeys.get(ordered[0])[0], boundary) >= 0 ? 0 : ordered.length;
  }
  let low = 0;
  let high = ordered.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareValues(sortKeys.get(ordered[middle])[0], boundary) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** @param {number[]} ordered @param {Map<number, any[]>} sortKeys @param {any} boundary @param {boolean} descending @returns {number} */
function rangeFrameLast(ordered, sortKeys, boundary, descending) {
  if (descending) {
    return ordered.length > 0 && compareValues(sortKeys.get(ordered.at(-1))[0], boundary) <= 0 ? ordered.length - 1 : -1;
  }
  let low = 0;
  let high = ordered.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareValues(sortKeys.get(ordered[middle])[0], boundary) <= 0) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/**
 * Computes ranking, aggregate, and offset window functions while retaining the
 * input relation's original row order.
 */
export class WindowOperator extends VectorOperator {
  /** @param {any} input @param {Array<object>} functions @param {(expression: object, row: object, columns: import('../shared.mjs').ColumnDescriptor[]) => any} evaluate */
  constructor(input, functions, evaluate) {
    super();
    this.input = asOperator(input);
    this.functions = functions;
    this.evaluate = evaluate;
    const base = this.input.schema;
    this.schema = [
      ...base,
      ...functions.map((expression, index) => ({ name: functionName(expression.name), key: `w${index}`, hidden: true, expression })),
    ];
  }

  async collect() {
    const input = await this.input.collect();
    const output = input.rows.map((row) => ({ ...row }));
    for (let functionIndex = 0; functionIndex < this.functions.length; functionIndex += 1) {
      const expression = this.functions[functionIndex];
      const name = functionName(expression.name);
      if (!WINDOW_FUNCTIONS.has(name)) throw new QueryExecutionError(`Unsupported window function: ${name}`);
      validateWindowSignature(expression, name);
      const spec = expression.over;
      if (spec?.type !== 'WindowSpec') throw new QueryExecutionError('Named window references are not supported by the parser');
      const partitions = new Map();
      const partitionKeys = new Map();
      for (let index = 0; index < input.rows.length; index += 1) {
        const values = [];
        for (const partitionExpression of spec.partitionBy) values.push(await this.evaluate(partitionExpression, input.rows[index], input.columns));
        const key = aggregateMapKey(values);
        const partition = partitions.get(key) ?? [];
        partition.push(index);
        partitions.set(key, partition);
        partitionKeys.set(index, values);
      }
      const key = `w${functionIndex}`;
      for (const partition of partitions.values()) {
        const ordered = [...partition];
        const sortKeys = new Map();
        for (const index of ordered) {
          const keys = [];
          for (const term of spec.orderBy) keys.push(await this.evaluate(term.expression, input.rows[index], input.columns));
          sortKeys.set(index, keys);
        }
        ordered.sort((left, right) => {
          for (let termIndex = 0; termIndex < spec.orderBy.length; termIndex += 1) {
            const term = spec.orderBy[termIndex];
            const a = sortKeys.get(left)[termIndex];
            const b = sortKeys.get(right)[termIndex];
            if (isNull(a) || isNull(b)) {
              if (isNull(a) && isNull(b)) continue;
              const nulls = term.nulls ?? (term.direction === 'DESC' ? 'FIRST' : 'LAST');
              const result = isNull(a) ? -1 : 1;
              return nulls === 'FIRST' ? result : -result;
            }
            const result = compareValues(a, b) * (term.direction === 'DESC' ? -1 : 1);
            if (result !== 0) return result;
          }
          return left - right;
        });
        const positions = new Map();
        const peerStart = new Map();
        const ranks = new Map();
        const groupStarts = [];
        const groupEnds = [];
        let peerIndex = -1;
        let currentPeerStart = 0;
        let previous = null;
        for (let position = 0; position < ordered.length; position += 1) {
          const current = sortKeys.get(ordered[position]);
          const samePeer = spec.orderBy.length === 1
            ? singleValueKey(current[0]) === singleValueKey(previous?.[0])
            : stableKey(current) === stableKey(previous);
          if (position === 0 || !samePeer) {
            if (position > 0) groupEnds.push(position - 1);
            peerIndex += 1;
            currentPeerStart = position;
            groupStarts.push(position);
          }
          peerStart.set(ordered[position], currentPeerStart);
          positions.set(ordered[position], peerIndex);
          ranks.set(ordered[position], currentPeerStart + 1);
          previous = current;
        }
        if (ordered.length > 0) groupEnds.push(ordered.length - 1);
        const frame = spec.frame ?? (spec.orderBy.length > 0
          ? { unit: 'RANGE', start: { kind: 'UNBOUNDED PRECEDING' }, end: { kind: 'CURRENT ROW' } }
          : { unit: 'ROWS', start: { kind: 'UNBOUNDED PRECEDING' }, end: { kind: 'UNBOUNDED FOLLOWING' } });
        if (AGGREGATES.has(name)
          && frame.start.kind === 'UNBOUNDED PRECEDING'
          && frame.end.kind === 'UNBOUNDED FOLLOWING'
          && (frame.exclusion === null || frame.exclusion === undefined || frame.exclusion === 'NO OTHERS')) {
          const accumulator = new AggregateAccumulator(name, Boolean(expression.distinct));
          for (const rowIndex of ordered) {
            await foldAggregate(accumulator, expression, false, input.rows[rowIndex], input.columns, this.evaluate);
          }
          const value = accumulator.result();
          for (const rowIndex of ordered) output[rowIndex][key] = value;
          continue;
        }
        const cumulative = AGGREGATES.has(name)
          && frame.start.kind === 'UNBOUNDED PRECEDING'
          && frame.end.kind === 'CURRENT ROW'
          && (frame.exclusion === null || frame.exclusion === undefined || frame.exclusion === 'NO OTHERS')
          ? new AggregateAccumulator(name, Boolean(expression.distinct))
          : null;
        for (let position = 0; position < ordered.length; position += 1) {
          const rowIndex = ordered[position];
          if (name === 'row_number') output[rowIndex][key] = position + 1;
          else if (name === 'rank') output[rowIndex][key] = ranks.get(rowIndex);
          else if (name === 'dense_rank') output[rowIndex][key] = positions.get(rowIndex) + 1;
          else if (name === 'lag' || name === 'lead') {
            const args = [];
            for (const argument of expression.args) args.push(await this.evaluate(argument, input.rows[rowIndex], input.columns));
            const offset = args[1] === undefined ? 1 : Number(args[1]);
            if (!Number.isInteger(offset) || offset < 0) throw new QueryExecutionError(`${name.toUpperCase()} offset must be a non-negative integer`);
            const targetPosition = position + (name === 'lag' ? -offset : offset);
            if (targetPosition < 0 || targetPosition >= ordered.length) output[rowIndex][key] = args[2] ?? null;
            else output[rowIndex][key] = await this.evaluate(expression.args[0], input.rows[ordered[targetPosition]], input.columns);
          } else {
            if (cumulative !== null) {
              await foldAggregate(cumulative, expression, false, input.rows[rowIndex], input.columns, this.evaluate);
              if (frame.unit === 'ROWS') {
                output[rowIndex][key] = cumulative.result();
              } else if (position === ordered.length - 1
                || positions.get(ordered[position + 1]) !== positions.get(rowIndex)) {
                const value = cumulative.result();
                const firstPeer = groupStarts[positions.get(rowIndex)];
                for (let peerPosition = firstPeer; peerPosition <= position; peerPosition += 1) {
                  output[ordered[peerPosition]][key] = value;
                }
              }
              continue;
            }
            let first = 0;
            let last = ordered.length - 1;
            const resolvedFrame = {
              ...frame,
              start: { ...frame.start },
              end: frame.end === null || frame.end === undefined ? frame.end : { ...frame.end },
            };
            for (const bound of [resolvedFrame.start, resolvedFrame.end]) {
              if (bound?.value !== null && typeof bound?.value === 'object') bound.value = await this.evaluate(bound.value, input.rows[rowIndex], input.columns);
            }
            if (frame.unit === 'ROWS' || frame.unit === 'GROUPS') {
              [first, last] = rowsFrame(resolvedFrame, position, ordered.length, positions.get(rowIndex), groupStarts, groupEnds);
            }
            else {
              const current = sortKeys.get(rowIndex)?.at(-1);
              first = 0;
              last = ordered.length - 1;
              if (frame.start.kind === 'CURRENT ROW') first = peerStart.get(rowIndex);
              else if (frame.start.kind === 'UNBOUNDED FOLLOWING') first = ordered.length;
              else if (frame.start.kind !== 'UNBOUNDED PRECEDING' && spec.orderBy.length === 1) {
                const offset = Number(await this.evaluate(frame.start.value, input.rows[rowIndex], input.columns));
                const boundary = frame.start.kind === 'PRECEDING' ? current - offset : current + offset;
                first = rangeFrameFirst(ordered, sortKeys, boundary, spec.orderBy[0].direction === 'DESC');
              }
              if (frame.end.kind === 'CURRENT ROW') {
                last = groupEnds[positions.get(rowIndex)];
              } else if (frame.end.kind === 'UNBOUNDED PRECEDING') last = -1;
              else if (frame.end.kind !== 'UNBOUNDED FOLLOWING' && spec.orderBy.length === 1) {
                const offset = Number(await this.evaluate(frame.end.value, input.rows[rowIndex], input.columns));
                const boundary = frame.end.kind === 'PRECEDING' ? current - offset : current + offset;
                last = rangeFrameLast(ordered, sortKeys, boundary, spec.orderBy[0].direction === 'DESC');
              }
            }
            let indexes = ordered.slice(first, last + 1);
            if (frame.exclusion === 'CURRENT ROW') indexes = indexes.filter((index) => index !== rowIndex);
            else if (frame.exclusion === 'GROUP') indexes = indexes.filter((index) => positions.get(index) !== positions.get(rowIndex));
            else if (frame.exclusion === 'TIES') indexes = indexes.filter((index) => index === rowIndex || positions.get(index) !== positions.get(rowIndex));
            const accumulator = new AggregateAccumulator(name, Boolean(expression.distinct));
            for (const index of indexes) {
              await foldAggregate(accumulator, expression, false, input.rows[index], input.columns, this.evaluate);
            }
            output[rowIndex][key] = accumulator.result();
          }
        }
      }
    }
    this.schema = [
      ...input.columns,
      ...this.functions.map((expression, index) => ({ name: functionName(expression.name), key: `w${index}`, hidden: true, expression })),
    ];
    return { columns: this.schema, rows: output };
  }
}
