// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { astToSql } from '../sql-parser.mjs';
import { AGGREGATE_FUNCTIONS, isObject, nameKey, referenceQualifier, unqualifiedReferenceName } from './shared.mjs';

/** @param {Expression} expression @returns {Expression[]} */
export function expressionChildren(expression) {
  if (!isObject(expression)) return [];
  switch (expression.type) {
    case 'BinaryExpression': return [expression.left, expression.right];
    case 'UnaryExpression': return [expression.expression];
    case 'IsNullExpression': return [expression.expression];
    case 'InExpression': return [expression.expression, ...expression.values];
    case 'BetweenExpression': return [expression.expression, expression.lower, expression.upper];
    case 'LikeExpression': return [expression.expression, expression.pattern, ...(expression.escape ? [expression.escape] : [])];
    case 'CaseExpression': return [
      ...(expression.operand ? [expression.operand] : []),
      ...expression.whenClauses.flatMap((clause) => [clause.condition, clause.result]),
      ...(expression.else ? [expression.else] : []),
    ];
    case 'CastExpression': return [expression.expression];
    case 'FunctionCall': return [
      ...expression.args,
      ...(expression.over?.type === 'WindowSpec' ? [expression.over] : []),
    ];
    case 'WindowSpec': return [
      ...expression.partitionBy,
      ...expression.orderBy,
      ...(expression.frame ? [expression.frame] : []),
    ];
    case 'OrderTerm': return [expression.expression];
    case 'WindowFrame': return [expression.start, ...(expression.end ? [expression.end] : [])];
    case 'FrameBound': return expression.value ? [expression.value] : [];
    default: return [];
  }
}

/** @param {Expression} expression @param {(node: Expression) => void} visitor */
export function visitExpression(expression, visitor) {
  if (!expression) return;
  visitor(expression);
  for (const child of expressionChildren(expression)) visitExpression(child, visitor);
}

/** @param {Expression|null} expression @returns {Expression[]} */
export function collectColumnRefs(expression) {
  const references = [];
  if (expression) {
    visitExpression(expression, (node) => {
      if (node.type === 'ColumnRef') references.push(node);
    });
  }
  return references;
}

/** @param {Expression} expression @param {(node: Expression) => Expression|null} replacer @returns {Expression} */
export function replaceReferences(expression, replacer) {
  if (expression.type === 'ColumnRef') {
    const replacement = replacer(expression);
    if (replacement) return replacement;
  }
  const result = { ...expression };
  switch (expression.type) {
    case 'BinaryExpression':
      result.left = replaceReferences(expression.left, replacer);
      result.right = replaceReferences(expression.right, replacer);
      break;
    case 'UnaryExpression':
    case 'IsNullExpression':
      result.expression = replaceReferences(expression.expression, replacer);
      break;
    case 'InExpression':
      result.expression = replaceReferences(expression.expression, replacer);
      result.values = expression.values.map((value) => replaceReferences(value, replacer));
      break;
    case 'BetweenExpression':
      result.expression = replaceReferences(expression.expression, replacer);
      result.lower = replaceReferences(expression.lower, replacer);
      result.upper = replaceReferences(expression.upper, replacer);
      break;
    case 'LikeExpression':
      result.expression = replaceReferences(expression.expression, replacer);
      result.pattern = replaceReferences(expression.pattern, replacer);
      if (expression.escape) result.escape = replaceReferences(expression.escape, replacer);
      break;
    case 'CaseExpression':
      if (expression.operand) result.operand = replaceReferences(expression.operand, replacer);
      result.whenClauses = expression.whenClauses.map((clause) => ({
        ...clause,
        condition: replaceReferences(clause.condition, replacer),
        result: replaceReferences(clause.result, replacer),
      }));
      if (expression.else) result.else = replaceReferences(expression.else, replacer);
      break;
    case 'CastExpression':
      result.expression = replaceReferences(expression.expression, replacer);
      break;
    case 'FunctionCall':
      result.args = expression.args.map((argument) => replaceReferences(argument, replacer));
      break;
    default:
      break;
  }
  return result;
}

/** @param {Expression|null} predicate @returns {Expression[]} */
export function splitConjuncts(predicate) {
  if (!predicate) return [];
  if (predicate.type === 'BinaryExpression' && predicate.operator === 'AND') {
    return [...splitConjuncts(predicate.left), ...splitConjuncts(predicate.right)];
  }
  return [predicate];
}

/** @param {Expression[]} predicates @returns {Expression|null} */
export function combinePredicates(predicates) {
  const present = predicates.filter(Boolean);
  if (present.length === 0) return null;
  return present.slice(1).reduce((left, right) => ({
    type: 'BinaryExpression', operator: 'AND', left, right,
  }), present[0]);
}

/** @param {OutputColumn|string} column @returns {string} */
export function outputName(column) {
  return typeof column === 'string' ? column : column.name;
}

/** @param {OutputColumn|string} column @returns {string|null} */
export function outputQualifier(column) {
  return typeof column === 'string' ? null : column.qualifier ?? column.table ?? null;
}

/** @param {PlanNode} plan @param {Expression} reference @returns {OutputColumn[]} */
export function matchingColumns(plan, reference) {
  const qualifier = referenceQualifier(reference);
  const name = unqualifiedReferenceName(reference);
  return plan.schema.filter((column) => {
    if (nameKey(outputName(column)) !== name) return false;
    if (qualifier === null) return true;
    const candidate = outputQualifier(column);
    return candidate !== null && nameKey(candidate) === qualifier;
  });
}

/** @param {Expression|null} predicate @param {PlanNode} input @returns {boolean} */
export function referencesBelongTo(predicate, input) {
  const references = collectColumnRefs(predicate);
  return references.length === 0 || references.every((reference) => matchingColumns(input, reference).length === 1);
}

/** @param {Expression} expression @returns {boolean} */
export function containsWindow(expression) {
  let found = false;
  visitExpression(expression, (node) => {
    if (node.type === 'FunctionCall' && node.over) found = true;
  });
  return found;
}

/** @param {Expression} expression @returns {boolean} */
export function containsAggregate(expression) {
  let found = false;
  visitExpression(expression, (node) => {
    if (node.type === 'FunctionCall' && !node.over && AGGREGATE_FUNCTIONS.has(nameKey(node.name.parts.at(-1).name))) {
      found = true;
    }
  });
  return found;
}

/** @param {Expression[]} expressions @returns {Expression[]} */
export function collectAggregates(expressions) {
  const result = [];
  const seen = new Set();
  for (const expression of expressions.filter(Boolean)) {
    visitExpression(expression, (node) => {
      if (node.type !== 'FunctionCall' || node.over || !AGGREGATE_FUNCTIONS.has(nameKey(node.name.parts.at(-1).name))) return;
      const key = astToSql(node);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(node);
      }
    });
  }
  return result;
}

/** @param {Expression[]} expressions @returns {Expression[]} */
export function collectWindows(expressions) {
  const result = [];
  const seen = new Set();
  for (const expression of expressions.filter(Boolean)) {
    visitExpression(expression, (node) => {
      if (node.type !== 'FunctionCall' || !node.over) return;
      const key = astToSql(node);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(node);
      }
    });
  }
  return result;
}
