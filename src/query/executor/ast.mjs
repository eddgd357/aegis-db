// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { astToSql } from '../sql-parser.mjs';
import { AGGREGATES, functionName } from './shared.mjs';

/** @param {object|null} expression @param {(node: object) => void} visit */
export function walkExpression(expression, visit) {
  if (expression === null || expression === undefined) return;
  visit(expression);
  switch (expression.type) {
    case 'BinaryExpression':
      walkExpression(expression.left, visit);
      walkExpression(expression.right, visit);
      break;
    case 'UnaryExpression':
    case 'IsNullExpression':
    case 'CastExpression':
      walkExpression(expression.expression, visit);
      break;
    case 'InExpression':
      walkExpression(expression.expression, visit);
      for (const value of expression.values) walkExpression(value, visit);
      break;
    case 'BetweenExpression':
      walkExpression(expression.expression, visit);
      walkExpression(expression.lower, visit);
      walkExpression(expression.upper, visit);
      break;
    case 'LikeExpression':
      walkExpression(expression.expression, visit);
      walkExpression(expression.pattern, visit);
      walkExpression(expression.escape, visit);
      break;
    case 'CaseExpression':
      walkExpression(expression.operand, visit);
      for (const clause of expression.whenClauses) {
        walkExpression(clause.condition, visit);
        walkExpression(clause.result, visit);
      }
      walkExpression(expression.else, visit);
      break;
    case 'FunctionCall':
      for (const argument of expression.args) walkExpression(argument, visit);
      if (expression.over?.type === 'WindowSpec') {
        for (const partition of expression.over.partitionBy) walkExpression(partition, visit);
        for (const term of expression.over.orderBy) walkExpression(term.expression, visit);
      }
      break;
    default:
      break;
  }
}

/** @param {object[]} expressions @param {boolean} windows @returns {object[]} */
export function specialFunctions(expressions, windows) {
  const result = [];
  const seen = new Set();
  for (const root of expressions.filter(Boolean)) {
    walkExpression(root, (expression) => {
      if (expression.type !== 'FunctionCall') return;
      const special = windows ? expression.over !== null : expression.over === null && AGGREGATES.has(functionName(expression.name));
      if (!special) return;
      const key = astToSql(expression);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(expression);
      }
    });
  }
  return result;
}
