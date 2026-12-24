// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { COMPARISONS, compareValues, isLiteral, literal, literalValue, nameKey } from './shared.mjs';

/** @param {Expression} expression @returns {Expression} */
export function foldExpression(expression) {
  if (!expression) return expression;
  let result = { ...expression };
  switch (expression.type) {
    case 'BinaryExpression':
      result.left = foldExpression(expression.left);
      result.right = foldExpression(expression.right);
      break;
    case 'UnaryExpression':
    case 'IsNullExpression':
      result.expression = foldExpression(expression.expression);
      break;
    case 'InExpression':
      result.expression = foldExpression(expression.expression);
      result.values = expression.values.map(foldExpression);
      break;
    case 'BetweenExpression':
      result.expression = foldExpression(expression.expression);
      result.lower = foldExpression(expression.lower);
      result.upper = foldExpression(expression.upper);
      break;
    case 'LikeExpression':
      result.expression = foldExpression(expression.expression);
      result.pattern = foldExpression(expression.pattern);
      if (expression.escape) result.escape = foldExpression(expression.escape);
      break;
    case 'CaseExpression':
      if (expression.operand) result.operand = foldExpression(expression.operand);
      result.whenClauses = expression.whenClauses.map((clause) => ({
        ...clause,
        condition: foldExpression(clause.condition),
        result: foldExpression(clause.result),
      }));
      if (expression.else) result.else = foldExpression(expression.else);
      break;
    case 'CastExpression':
      result.expression = foldExpression(expression.expression);
      break;
    case 'FunctionCall':
      result.args = expression.args.map(foldExpression);
      break;
    default:
      return expression;
  }

  if (result.type === 'UnaryExpression') {
    const value = result.expression;
    if (result.operator === 'NOT' && isLiteral(value)) {
      const input = literalValue(value);
      return literal(input === null ? null : !input);
    }
    if (['+', '-'].includes(result.operator) && value.type === 'NumberLiteral') {
      return literal(result.operator === '-' ? -value.value : value.value);
    }
    return result;
  }

  if (result.type === 'IsNullExpression' && isLiteral(result.expression)) {
    const isNull = result.expression.type === 'NullLiteral';
    return literal(result.negated ? !isNull : isNull);
  }

  if (result.type === 'BinaryExpression') {
    const { left, right, operator } = result;
    if (operator === 'AND' || operator === 'OR') {
      const truth = (node) => node.type === 'BooleanLiteral' ? node.value : node.type === 'NullLiteral' ? null : undefined;
      const a = truth(left);
      const b = truth(right);
      if (operator === 'AND') {
        if (a === false || b === false) return literal(false);
        if (a === true) return right;
        if (b === true) return left;
        if (a === null && b === null) return literal(null);
      } else {
        if (a === true || b === true) return literal(true);
        if (a === false) return right;
        if (b === false) return left;
        if (a === null && b === null) return literal(null);
      }
      return result;
    }
    if (!isLiteral(left) || !isLiteral(right)) return result;
    const a = literalValue(left);
    const b = literalValue(right);
    if (a === null || b === null) return literal(null);
    // Bigint arithmetic has exact integer semantics in the executor; leaving
    // these folded here would either crash or silently round the operands.
    if (['+', '-', '*', '/', '%'].includes(operator)
      && (typeof a === 'bigint' || typeof b === 'bigint')) return result;
    if (operator === '+') return literal(a + b);
    if (operator === '-') return literal(a - b);
    if (operator === '*') return literal(a * b);
    if (operator === '/') return b === 0 ? result : literal(a / b);
    if (operator === '%') return b === 0 ? result : literal(a % b);
    if (operator === '||') return literal(String(a) + String(b));
    if (COMPARISONS.has(operator)) {
      const comparison = compareValues(a, b);
      switch (operator) {
        case '=': return literal(comparison === 0);
        case '!=':
        case '<>': return literal(comparison !== 0);
        case '<': return literal(comparison < 0);
        case '<=': return literal(comparison <= 0);
        case '>': return literal(comparison > 0);
        case '>=': return literal(comparison >= 0);
        default: break;
      }
    }
    return result;
  }

  if (result.type === 'BetweenExpression' && [result.expression, result.lower, result.upper].every(isLiteral)) {
    const values = [result.expression, result.lower, result.upper].map(literalValue);
    if (values.some((value) => value === null)) return literal(null);
    const inside = compareValues(values[0], values[1]) >= 0 && compareValues(values[0], values[2]) <= 0;
    return literal(result.negated ? !inside : inside);
  }

  if (result.type === 'InExpression' && !result.query && isLiteral(result.expression) && result.values.every(isLiteral)) {
    const value = literalValue(result.expression);
    if (value === null) return literal(null);
    let hasNull = false;
    let found = false;
    for (const candidate of result.values) {
      const item = literalValue(candidate);
      if (item === null) hasNull = true;
      else if (compareValues(value, item) === 0) found = true;
    }
    if (found) return literal(!result.negated);
    if (hasNull) return literal(null);
    return literal(result.negated);
  }

  if (result.type === 'CaseExpression') {
    if (result.operand && isLiteral(result.operand)) {
      const operand = literalValue(result.operand);
      for (const clause of result.whenClauses) {
        if (!isLiteral(clause.condition)) return result;
        const condition = literalValue(clause.condition);
        if (operand !== null && condition !== null && compareValues(operand, condition) === 0) return clause.result;
      }
      return result.else ?? literal(null);
    }
    if (!result.operand) {
      const remaining = [];
      for (const clause of result.whenClauses) {
        if (clause.condition.type === 'BooleanLiteral') {
          if (clause.condition.value) return clause.result;
          continue;
        }
        if (clause.condition.type === 'NullLiteral') continue;
        remaining.push(clause);
      }
      result.whenClauses = remaining;
      if (remaining.length === 0) return result.else ?? literal(null);
    }
  }

  if (result.type === 'CastExpression' && isLiteral(result.expression)) {
    const value = literalValue(result.expression);
    if (value === null) return result;
    // A bigint literal beyond the safe-integer range must reach the executor,
    // which rejects the cast cleanly, instead of folding to a rounded double.
    if (typeof value === 'bigint' && !Number.isSafeInteger(Number(value))) return result;
    const type = nameKey(result.dataType.name);
    if (['int', 'integer', 'bigint', 'smallint'].includes(type) && Number.isSafeInteger(Math.trunc(Number(value)))) {
      return literal(Math.trunc(Number(value)));
    }
    if (['float', 'real', 'double', 'double precision', 'decimal', 'numeric', 'number'].includes(type) && Number.isFinite(Number(value))) {
      return literal(Number(value));
    }
    if (['varchar', 'char', 'text', 'character varying'].includes(type)) return literal(String(value));
    if (['bool', 'boolean'].includes(type) && typeof value === 'boolean') return literal(value);
  }
  return result;
}
