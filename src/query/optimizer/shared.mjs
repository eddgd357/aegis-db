// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
/** @typedef {object} Expression */
/** @typedef {object} SelectStatement */
/** @typedef {{ name: string, qualifier?: string|null, table?: string|null, type?: string,
 * nullable?: boolean, source?: string|null, column?: object|null, expression?: Expression|null }} OutputColumn */

export const DEFAULT_SCAN_ROWS = 1000;
export const COMPARISONS = new Set(['=', '!=', '<>', '<', '<=', '>', '>=']);
export const AGGREGATE_FUNCTIONS = new Set([
  'avg', 'count', 'max', 'min', 'sum', 'stddev', 'stddev_pop', 'stddev_samp',
  'var_pop', 'var_samp', 'variance', 'array_agg', 'string_agg', 'bool_and', 'bool_or',
]);

/** @param {unknown} value @returns {value is object} */
export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {string} */
export function nameKey(value) {
  return String(value).toLocaleLowerCase('en-US');
}

/** @param {number} value @param {number} [minimum=0] @param {number} [maximum=1] @returns {number} */
export function clamp(value, minimum = 0, maximum = 1) {
  return Number.isFinite(value) ? Math.min(maximum, Math.max(minimum, value)) : minimum;
}

/** @param {unknown} value @returns {unknown} */
function comparable(value) {
  return value instanceof Date ? value.getTime() : value;
}

/** @param {unknown} left @param {unknown} right @returns {number} */
export function compareValues(left, right) {
  const a = comparable(left);
  const b = comparable(right);
  if (a === b) return 0;
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    try {
      const bigA = typeof a === 'bigint' ? a : BigInt(a);
      const bigB = typeof b === 'bigint' ? b : BigInt(b);
      return bigA === bigB ? 0 : bigA < bigB ? -1 : 1;
    } catch {
    }
  }
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return 0;
  return a < b ? -1 : 1;
}

/** @param {unknown} value @returns {string} */
export function valueKey(value) {
  const actual = comparable(value);
  if (typeof actual === 'bigint' || (typeof actual === 'number' && Number.isInteger(actual))) {
    return `number:${BigInt(actual)}`;
  }
  return `${typeof actual}:${String(actual)}`;
}

/** @param {unknown} lower @param {unknown} upper @param {unknown} value @returns {number} */
export function rangeFraction(lower, upper, value) {
  const a = comparable(lower);
  const b = comparable(upper);
  const point = comparable(value);
  if (typeof a === 'number' && typeof b === 'number' && typeof point === 'number' && b !== a) {
    return clamp((point - a) / (b - a));
  }
  if (typeof a === 'bigint' && typeof b === 'bigint' && typeof point === 'bigint' && b !== a) {
    return clamp(Number(point - a) / Number(b - a));
  }
  if (typeof a === 'string' && typeof b === 'string' && typeof point === 'string' && a !== b) {
    const length = Math.max(a.length, b.length, point.length, 1);
    const encode = (text) => {
      let result = 0;
      for (let index = 0; index < length; index += 1) {
        result += (text.codePointAt(index) ?? 0) / (0x110000 ** (index + 1));
      }
      return result;
    };
    const low = encode(a);
    const high = encode(b);
    return high === low ? 0.5 : clamp((encode(point) - low) / (high - low));
  }
  return 0.5;
}

/** @param {unknown} value @returns {boolean} */
export function isLiteral(value) {
  return isObject(value) && ['NumberLiteral', 'StringLiteral', 'BooleanLiteral', 'NullLiteral'].includes(value.type);
}

/** @param {unknown} value @returns {Expression} */
export function literal(value) {
  if (value === null || value === undefined) return { type: 'NullLiteral' };
  if (typeof value === 'number' || typeof value === 'bigint') return { type: 'NumberLiteral', value, raw: String(value) };
  if (typeof value === 'string') return { type: 'StringLiteral', value };
  if (typeof value === 'boolean') return { type: 'BooleanLiteral', value };
  throw new TypeError(`Unsupported literal value: ${String(value)}`);
}

/** @param {Expression} expression @returns {unknown} */
export function literalValue(expression) {
  return expression.type === 'NullLiteral' ? null : expression.value;
}

/** @param {string} name @returns {object} */
export function identifier(name) {
  return { type: 'Identifier', name, quoted: false, quote: null };
}

/** @param {string} name @returns {Expression} */
export function columnReference(name) {
  return {
    type: 'ColumnRef',
    name: { type: 'QualifiedName', parts: name.split('.').map(identifier) },
  };
}

/** @param {Expression} expression @returns {string} */
export function expressionName(expression) {
  if (expression.type === 'ColumnRef') return expression.name.parts.at(-1).name;
  if (expression.type === 'FunctionCall') return expression.name.parts.at(-1).name;
  return expression.type;
}

/** @param {Expression} expression @returns {string} */
export function referenceName(expression) {
  return expression.name.parts.map((part) => nameKey(part.name)).join('.');
}

/** @param {Expression} expression @returns {string} */
export function unqualifiedReferenceName(expression) {
  return nameKey(expression.name.parts.at(-1).name);
}

/** @param {Expression} expression @returns {string|null} */
export function referenceQualifier(expression) {
  return expression.name.parts.length > 1
    ? nameKey(expression.name.parts.at(-2).name)
    : null;
}
