// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { functionName, isNull, nameKey, QueryExecutionError } from './shared.mjs';

/** Maximum nesting depth for values materialized into result keys or stored rows. */
const MAX_VALUE_NESTING = 200;

/**
 * Renders a value for an error message without tripping over types that
 * JSON.stringify cannot encode (bigint, undefined, symbol).
 * @param {unknown} value @returns {string}
 */
export function describeValue(value) {
  if (typeof value === 'bigint') return `${value}n`;
  try {
    return JSON.stringify(value, (_key, nested) => typeof nested === 'bigint' ? `${nested}n` : nested) ?? String(value);
  } catch {
    return '[unserializable value]';
  }
}

/**
 * Applies a SQL arithmetic operator. When either operand is a bigint the other
 * operand must be integral and the operation uses exact BigInt arithmetic;
 * bigint division and modulo truncate toward zero, matching integer semantics.
 * @param {string} operator
 * @param {any} left
 * @param {any} right
 * @returns {any}
 */
export function arithmetic(operator, left, right) {
  if (typeof left !== 'bigint' && typeof right !== 'bigint') {
    switch (operator) {
      case '+': return left + right;
      case '-': return left - right;
      case '*': return left * right;
      case '/': return right === 0 ? null : left / right;
      case '%': return right === 0 ? null : left % right;
      default: throw new QueryExecutionError(`Unsupported binary operator: ${operator}`);
    }
  }
  const toBigInt = (value) => {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
    throw new QueryExecutionError(`Cannot apply ${operator} to a bigint and a non-integer value`);
  };
  const a = toBigInt(left);
  const b = toBigInt(right);
  switch (operator) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': return b === 0n ? null : a / b;
    case '%': return b === 0n ? null : a % b;
    default: throw new QueryExecutionError(`Unsupported binary operator: ${operator}`);
  }
}

/**
 * Validates that a value can round-trip through row JSON serialization.
 * Rejects cycles, excessive nesting, non-finite numbers, bigint, invalid dates,
 * sparse arrays, functions, and non-plain containers with a QueryExecutionError
 * instead of a raw JSON.stringify failure.
 * @param {any} value @param {string} [path] @param {Set<object>} [seen] @param {number} [depth]
 * @returns {any} the validated value
 */
export function assertStorableJson(value, path = 'value', seen = new Set(), depth = 0) {
  if (depth > MAX_VALUE_NESTING) {
    throw new QueryExecutionError(`${path} exceeds maximum nesting depth of ${MAX_VALUE_NESTING}`);
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new QueryExecutionError(`${path} must contain only finite numbers`);
    return value;
  }
  if (typeof value === 'bigint') {
    throw new QueryExecutionError(`${path} must be JSON-serializable; cast the bigint to store it`);
  }
  if (typeof value !== 'object') throw new QueryExecutionError(`${path} must be JSON-serializable`);
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new QueryExecutionError(`${path} must contain only valid dates`);
    return value;
  }
  if (seen.has(value)) throw new QueryExecutionError(`${path} must not contain cycles`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) throw new QueryExecutionError(`${path} must not contain sparse arrays`);
      assertStorableJson(value[index], `${path}[${index}]`, seen, depth + 1);
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new QueryExecutionError(`${path} must contain only plain objects and arrays`);
    }
    for (const [key, child] of Object.entries(value)) {
      assertStorableJson(child, `${path}.${key}`, seen, depth + 1);
    }
  }
  seen.delete(value);
  return value;
}

/**
 * @param {any} value @param {Set<object>} [seen] @param {number} [depth]
 * @returns {any}
 */
export function canonicalValue(value, seen = new Set(), depth = 0) {
  if (depth > MAX_VALUE_NESTING) {
    throw new QueryExecutionError(`Value exceeds maximum nesting depth of ${MAX_VALUE_NESTING}`);
  }
  if (isNull(value)) return ['null'];
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return ['number', 'NaN'];
    if (Object.is(value, -0)) return ['number', 0];
  }
  if (value instanceof Date) return ['date', value.getTime()];
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new QueryExecutionError('Cannot key a cyclic value');
    seen.add(value);
    const result = ['array', value.map((item) => canonicalValue(item, seen, depth + 1))];
    seen.delete(value);
    return result;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) throw new QueryExecutionError('Cannot key a cyclic value');
    seen.add(value);
    const result = ['object', Object.fromEntries(Object.keys(value).sort()
      .map((key) => [key, canonicalValue(value[key], seen, depth + 1)]))];
    seen.delete(value);
    return result;
  }
  return [typeof value, String(value)];
}

/** @param {any} value @returns {string} */
export function stableKey(value) { return JSON.stringify(canonicalValue(value)); }

/** @param {object} row @param {import('./shared.mjs').ColumnDescriptor[]} columns @returns {string} */
export function stableRowKey(row, columns) {
  return stableKey(columns.map((column) => row[column.key]));
}

export const EMPTY_GROUP = Symbol('empty group');
const NULL_GROUP = Symbol('null group');

/** @param {any} value @returns {any} */
export function singleValueKey(value) {
  if (isNull(value)) return NULL_GROUP;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'bigint' || type === 'boolean') return value;
  return stableKey(value);
}

/** @param {any[]} values @returns {any} */
export function aggregateMapKey(values) {
  if (values.length === 0) return EMPTY_GROUP;
  if (values.length === 1) return singleValueKey(values[0]);
  return stableKey(values);
}

/** @param {any} left @param {any} right @returns {number} */
export function compareValues(left, right) {
  if (left instanceof Date) left = left.getTime();
  if (right instanceof Date) right = right.getTime();
  if (left === right) return 0;
  if (typeof left === 'number' && typeof right === 'number' && Number.isNaN(left) && Number.isNaN(right)) return 0;
  if (typeof left === 'number' && Number.isNaN(left)) return 1;
  if (typeof right === 'number' && Number.isNaN(right)) return -1;
  if ((typeof left === 'number' || typeof left === 'bigint') && (typeof right === 'number' || typeof right === 'bigint')) {
    if ((typeof left === 'bigint' || Number.isInteger(left))
      && (typeof right === 'bigint' || Number.isInteger(right))) {
      const a = BigInt(left);
      const b = BigInt(right);
      return a === b ? 0 : a < b ? -1 : 1;
    }
    const a = Number(left);
    const b = Number(right);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  return left < right ? -1 : 1;
}

/** @param {any} value @param {object} dataType @returns {any} */
export function coerceType(value, dataType) {
  if (isNull(value)) return null;
  const type = nameKey(dataType.name).replace(/\s+/g, ' ');
  if (['int', 'integer', 'bigint', 'smallint', 'tinyint', 'serial', 'bigserial'].includes(type)) {
    const number = Number(value);
    if (!Number.isFinite(number) || !Number.isSafeInteger(Math.trunc(number))) {
      throw new QueryExecutionError(`Cannot cast ${describeValue(value)} to ${dataType.name}`);
    }
    return Math.trunc(number);
  }
  if (['float', 'real', 'double', 'double precision', 'decimal', 'numeric', 'number'].includes(type)) {
    const number = Number(value);
    if (Number.isNaN(number)) throw new QueryExecutionError(`Cannot cast ${describeValue(value)} to ${dataType.name}`);
    return number;
  }
  if (['varchar', 'char', 'text', 'string', 'character varying', 'character'].includes(type)) return String(value);
  if (['bool', 'boolean'].includes(type)) {
    if (typeof value === 'boolean') return value;
    if (value === 1 || value === '1' || nameKey(value) === 'true') return true;
    if (value === 0 || value === '0' || nameKey(value) === 'false') return false;
    throw new QueryExecutionError(`Cannot cast ${describeValue(value)} to BOOLEAN`);
  }
  if (['date', 'time', 'timestamp', 'datetime', 'timestamp with time zone', 'timestamp without time zone'].includes(type)) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) throw new QueryExecutionError(`Cannot cast ${describeValue(value)} to ${dataType.name}`);
    return date.toISOString();
  }
  if (['json', 'jsonb'].includes(type)) {
    if (typeof value === 'string') {
      try {
        return assertStorableJson(JSON.parse(value));
      } catch (error) {
        if (error instanceof QueryExecutionError) throw error;
        throw new QueryExecutionError(`Cannot cast ${describeValue(value)} to ${dataType.name}`, { cause: error });
      }
    }
    return assertStorableJson(value);
  }
  return assertStorableJson(value);
}

/** @param {string} value @param {string} pattern @param {string|null} escape @returns {boolean} */
export function like(value, pattern, escape) {
  if (escape !== null && [...escape].length !== 1) throw new QueryExecutionError('LIKE ESCAPE must be one character');
  const tokens = [];
  let escaped = false;
  for (const character of pattern) {
    if (escaped) {
      tokens.push({ type: 'literal', value: character });
      escaped = false;
    } else if (character === escape) {
      escaped = true;
    } else if (character === '%') {
      tokens.push({ type: 'anySequence' });
    } else if (character === '_') {
      tokens.push({ type: 'anyCharacter' });
    } else {
      tokens.push({ type: 'literal', value: character });
    }
  }
  if (escaped) tokens.push({ type: 'literal', value: escape });

  const characters = [...value];
  let patternIndex = 0;
  let valueIndex = 0;
  let starIndex = -1;
  let starValueIndex = 0;
  while (valueIndex < characters.length) {
    const token = tokens[patternIndex];
    if (token !== undefined && (token.type === 'anyCharacter'
      || (token.type === 'literal' && token.value === characters[valueIndex]))) {
      patternIndex += 1;
      valueIndex += 1;
    } else if (token?.type === 'anySequence') {
      starIndex = patternIndex;
      patternIndex += 1;
      starValueIndex = valueIndex;
    } else if (starIndex >= 0) {
      patternIndex = starIndex + 1;
      starValueIndex += 1;
      valueIndex = starValueIndex;
    } else {
      return false;
    }
  }
  while (tokens[patternIndex]?.type === 'anySequence') patternIndex += 1;
  return patternIndex === tokens.length;
}

/** @param {any} expression @returns {string} */
export function expressionName(expression) {
  if (expression.type === 'ColumnRef') return expression.name.parts.at(-1).name;
  if (expression.type === 'FunctionCall') return functionName(expression.name);
  return expression.type === 'Star' ? '*' : '?column?';
}
