// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { astToSql } from '../sql-parser.mjs';
import { AGGREGATES, COMPARISONS, functionName, isNull, nameKey, QueryExecutionError } from './shared.mjs';
import { arithmetic, coerceType, compareValues, like } from './values.mjs';

export class ExpressionEvaluator {
  /** @param {object} reference @param {import('./shared.mjs').ColumnDescriptor[]} columns @param {boolean} [required=true] @returns {number} */
  _findColumn(reference, columns, required = true) {
    const parts = reference.name.parts;
    const columnName = nameKey(parts.at(-1).name);
    const qualifier = parts.length > 1 ? nameKey(parts.at(-2).name) : null;
    let matches = [];
    for (let index = 0; index < columns.length; index += 1) {
      const column = columns[index];
      if (nameKey(column.name) !== columnName) continue;
      if (qualifier !== null && nameKey(column.qualifier ?? column.source) !== qualifier && nameKey(column.source) !== qualifier) continue;
      matches.push(index);
    }
    if (qualifier === null) {
      const publicMatches = matches.filter((index) => !columns[index].hidden);
      if (publicMatches.length > 0) matches = publicMatches;
    }
    if (matches.length === 0) {
      if (!required) return -1;
      throw new QueryExecutionError(`Unknown column reference: ${parts.map((part) => part.name).join('.')}`);
    }
    if (matches.length > 1) throw new QueryExecutionError(`Ambiguous column reference: ${parts.map((part) => part.name).join('.')}`);
    return matches[0];
  }

  /** @param {object} expression @param {object} row @param {import('./shared.mjs').ColumnDescriptor[]} columns @param {object} context @returns {Promise<any>} */
  async _evaluate(expression, row, columns, context) {
    if (expression === null || expression === undefined) return null;
    switch (expression.type) {
      case 'NumberLiteral':
      case 'StringLiteral':
      case 'BooleanLiteral': return expression.value;
      case 'NullLiteral': return null;
      case 'Parameter': {
        const execution = this._execution?.getStore();
        const parameters = execution?.parameters ?? this._parameters;
        const index = expression.index === null
          ? (execution ? execution.cursor++ : this._parameterCursor++)
          : expression.index - 1;
        const value = Array.isArray(parameters) ? parameters[index] : parameters?.[index + 1] ?? parameters?.[index];
        if (value === undefined) throw new QueryExecutionError(`Missing query parameter ${index + 1}`);
        return value;
      }
      case 'ColumnRef': {
        const index = this._findColumn(expression, columns, false);
        if (index >= 0) return row[columns[index].key] ?? null;
        for (const scope of context.outer) {
          const outerIndex = this._findColumn(expression, scope.columns, false);
          if (outerIndex >= 0) return scope.row[scope.columns[outerIndex].key] ?? null;
        }
        this._findColumn(expression, columns);
        return null;
      }
      case 'UnaryExpression': {
        const value = await this._evaluate(expression.expression, row, columns, context);
        if (expression.operator === 'NOT') return isNull(value) ? null : !value;
        if (isNull(value)) return null;
        if (expression.operator === '+') return +value;
        if (expression.operator === '-') return -value;
        throw new QueryExecutionError(`Unsupported unary operator: ${expression.operator}`);
      }
      case 'BinaryExpression': {
        if (expression.operator === 'AND') {
          const left = await this._evaluate(expression.left, row, columns, context);
          if (left === false) return false;
          const right = await this._evaluate(expression.right, row, columns, context);
          if (right === false) return false;
          return isNull(left) || isNull(right) ? null : Boolean(left && right);
        }
        if (expression.operator === 'OR') {
          const left = await this._evaluate(expression.left, row, columns, context);
          if (left === true) return true;
          const right = await this._evaluate(expression.right, row, columns, context);
          if (right === true) return true;
          return isNull(left) || isNull(right) ? null : Boolean(left || right);
        }
        const left = await this._evaluate(expression.left, row, columns, context);
        const right = await this._evaluate(expression.right, row, columns, context);
        if (isNull(left) || isNull(right)) return null;
        if (COMPARISONS.has(expression.operator)) {
          const comparison = compareValues(left, right);
          switch (expression.operator) {
            case '=': return comparison === 0;
            case '!=':
            case '<>': return comparison !== 0;
            case '<': return comparison < 0;
            case '<=': return comparison <= 0;
            case '>': return comparison > 0;
            case '>=': return comparison >= 0;
            default: break;
          }
        }
        switch (expression.operator) {
          case '||': return String(left) + String(right);
          case '+':
          case '-':
          case '*':
          case '/':
          case '%':
            return arithmetic(expression.operator, left, right);
          default: throw new QueryExecutionError(`Unsupported binary operator: ${expression.operator}`);
        }
      }
      case 'IsNullExpression': {
        const result = isNull(await this._evaluate(expression.expression, row, columns, context));
        return expression.negated ? !result : result;
      }
      case 'BetweenExpression': {
        const value = await this._evaluate(expression.expression, row, columns, context);
        const lower = await this._evaluate(expression.lower, row, columns, context);
        const upper = await this._evaluate(expression.upper, row, columns, context);
        if ([value, lower, upper].some(isNull)) return null;
        const result = compareValues(value, lower) >= 0 && compareValues(value, upper) <= 0;
        return expression.negated ? !result : result;
      }
      case 'LikeExpression': {
        const value = await this._evaluate(expression.expression, row, columns, context);
        const pattern = await this._evaluate(expression.pattern, row, columns, context);
        const escape = expression.escape === null ? null : await this._evaluate(expression.escape, row, columns, context);
        if (isNull(value) || isNull(pattern) || (expression.escape !== null && isNull(escape))) return null;
        const result = like(String(value), String(pattern), escape === null ? null : String(escape));
        return expression.negated ? !result : result;
      }
      case 'InExpression': {
        const value = await this._evaluate(expression.expression, row, columns, context);
        if (isNull(value)) return null;
        const candidates = [];
        if (expression.query !== null) {
          const subquery = await this._executeSelect(expression.query, [{ row, columns }, ...context.outer], context.ctes);
          const output = this._publicRelation(subquery);
          if (output.columns.length !== 1) throw new QueryExecutionError('IN subquery must return exactly one column');
          for (const subrow of output.rows) candidates.push(subrow[output.columns[0].key] ?? null);
        } else {
          for (const candidate of expression.values) candidates.push(await this._evaluate(candidate, row, columns, context));
        }
        let hasNull = false;
        for (const candidate of candidates) {
          if (isNull(candidate)) hasNull = true;
          else if (compareValues(value, candidate) === 0) return !expression.negated;
        }
        return hasNull ? null : Boolean(expression.negated);
      }
      case 'CaseExpression': {
        if (expression.operand !== null) {
          const operand = await this._evaluate(expression.operand, row, columns, context);
          for (const clause of expression.whenClauses) {
            const condition = await this._evaluate(clause.condition, row, columns, context);
            if (!isNull(operand) && !isNull(condition) && compareValues(operand, condition) === 0) return this._evaluate(clause.result, row, columns, context);
          }
        } else {
          for (const clause of expression.whenClauses) {
            if (await this._evaluate(clause.condition, row, columns, context) === true) return this._evaluate(clause.result, row, columns, context);
          }
        }
        return expression.else === null ? null : this._evaluate(expression.else, row, columns, context);
      }
      case 'CastExpression': return coerceType(await this._evaluate(expression.expression, row, columns, context), expression.dataType);
      case 'ScalarSubquery': {
        const relation = await this._executeSelect(expression.query, [{ row, columns }, ...context.outer], context.ctes);
        const output = this._publicRelation(relation);
        if (output.columns.length !== 1) throw new QueryExecutionError('Scalar subquery must return exactly one column');
        if (output.rows.length > 1) throw new QueryExecutionError('Scalar subquery returned more than one row');
        return output.rows.length === 0 ? null : output.rows[0][output.columns[0].key] ?? null;
      }
      case 'ExistsExpression': {
        const relation = await this._executeSelect(expression.query, [{ row, columns }, ...context.outer], context.ctes);
        return relation.rows.length > 0;
      }
      case 'FunctionCall': return this._evaluateFunction(expression, row, columns, context);
      default: throw new QueryExecutionError(`Unsupported expression node: ${expression.type}`);
    }
  }

  /** @param {object} expression @param {object} row @param {import('./shared.mjs').ColumnDescriptor[]} columns @param {object} context @returns {Promise<any>} */
  async _evaluateFunction(expression, row, columns, context) {
    const signature = astToSql(expression);
    const computed = columns.find((column) => column.expression && astToSql(column.expression) === signature && Object.hasOwn(row, column.key));
    if (computed) return row[computed.key];
    const name = functionName(expression.name);
    if (expression.over !== null || AGGREGATES.has(name)) throw new QueryExecutionError(`Aggregate or window function was not initialized: ${signature}`);
    if (name === 'coalesce') {
      for (const argument of expression.args) {
        const value = await this._evaluate(argument, row, columns, context);
        if (!isNull(value)) return value;
      }
      return null;
    }
    const args = [];
    for (const argument of expression.args) args.push(await this._evaluate(argument, row, columns, context));
    if (name === 'nullif') return isNull(args[0]) || isNull(args[1]) ? args[0] : compareValues(args[0], args[1]) === 0 ? null : args[0];
    if (name === 'concat') return args.some(isNull) ? null : args.map(String).join('');
    if (name === 'greatest' || name === 'least') {
      const values = args.filter((value) => !isNull(value));
      if (values.length === 0) return null;
      return values.reduce((best, value) => (name === 'greatest' ? compareValues(value, best) > 0 : compareValues(value, best) < 0) ? value : best);
    }
    if (name === 'now') return new Date().toISOString();
    if (args.some(isNull)) return null;
    switch (name) {
      case 'lower': return String(args[0]).toLocaleLowerCase('en-US');
      case 'upper': return String(args[0]).toLocaleUpperCase('en-US');
      case 'length':
      case 'char_length':
      case 'character_length': return [...String(args[0])].length;
      case 'substr':
      case 'substring': {
        const text = [...String(args[0])];
        const start = Math.max(0, Number(args[1]) - 1);
        return text.slice(start, args.length > 2 ? start + Number(args[2]) : undefined).join('');
      }
      case 'trim': return String(args[0]).trim();
      case 'ltrim': return String(args[0]).trimStart();
      case 'rtrim': return String(args[0]).trimEnd();
      case 'abs': return typeof args[0] === 'bigint' ? (args[0] < 0n ? -args[0] : args[0]) : Math.abs(args[0]);
      case 'ceil':
      case 'ceiling': return typeof args[0] === 'bigint' ? args[0] : Math.ceil(args[0]);
      case 'floor': return typeof args[0] === 'bigint' ? args[0] : Math.floor(args[0]);
      case 'round': {
        if (typeof args[0] === 'bigint') {
          const digits = Number(args[1] ?? 0);
          if (!Number.isSafeInteger(digits)) throw new QueryExecutionError('ROUND digits must be a safe integer');
          if (digits >= 0) return args[0];
          const places = -digits;
          const negative = args[0] < 0n;
          const magnitude = (negative ? -args[0] : args[0]).toString();
          if (places > magnitude.length) return 0n;
          if (places === magnitude.length) {
            const belowHalf = magnitude[0] < '5';
            const aboveHalf = magnitude[0] > '5' || (magnitude[0] === '5' && /[1-9]/.test(magnitude.slice(1)));
            if (belowHalf || (negative && !aboveHalf)) return 0n;
            return (negative ? -1n : 1n) * 10n ** BigInt(places);
          }
          const factor = 10n ** BigInt(places);
          const quotient = args[0] / factor;
          const remainder = args[0] % factor;
          const doubled = (remainder < 0n ? -remainder : remainder) * 2n;
          if (!negative && doubled >= factor) return (quotient + 1n) * factor;
          if (negative && doubled > factor) return (quotient - 1n) * factor;
          return quotient * factor;
        }
        const digits = Number(args[1] ?? 0);
        if (!Number.isSafeInteger(digits)) throw new QueryExecutionError('ROUND digits must be a safe integer');
        const factor = 10 ** digits;
        if (digits >= 0) {
          if (!Number.isFinite(factor)) return args[0];
          const scaled = args[0] * factor;
          if (!Number.isFinite(scaled)) return args[0];
          return Math.round(scaled) / factor;
        }
        if (factor === 0) return args[0] < 0 || Object.is(args[0], -0) ? -0 : 0;
        return Math.round(args[0] * factor) / factor;
      }
      case 'sqrt': return Math.sqrt(Number(args[0]));
      case 'power': {
        const [base, exponent] = args;
        const integral = (item) => typeof item === 'bigint' || (typeof item === 'number' && Number.isInteger(item));
        if (integral(base) && integral(exponent)) {
          const e = typeof exponent === 'bigint' ? exponent : BigInt(exponent);
          if (e >= 0n && e <= 1024n) {
            return (typeof base === 'bigint' ? base : BigInt(base)) ** e;
          }
          return Number(base) ** Number(exponent);
        }
        if (typeof base === 'bigint' || typeof exponent === 'bigint') {
          throw new QueryExecutionError('Cannot apply power() to a bigint and a non-integer value');
        }
        return base ** exponent;
      }
      case 'mod': return arithmetic('%', args[0], args[1]);
      default: throw new QueryExecutionError(`Unsupported SQL function: ${name}`);
    }
  }
}
