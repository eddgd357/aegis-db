// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Catalog } from './catalog.mjs';
import { matchingColumns } from './expressions.mjs';
import { planChildren } from './plan-nodes.mjs';
import { COMPARISONS, DEFAULT_SCAN_ROWS, clamp, isLiteral, literalValue, nameKey, referenceQualifier, unqualifiedReferenceName, valueKey } from './shared.mjs';

/** @param {PlanNode} plan @returns {Scan[]} */
export function collectScans(plan) {
  if (plan.type === 'Scan') return [plan];
  return planChildren(plan).flatMap(collectScans);
}

/** @param {PlanNode} plan @param {Expression} reference @param {Catalog|null} catalog @returns {object|null} */
function columnStatistic(plan, reference, catalog) {
  const match = matchingColumns(plan, reference);
  if (match.length === 1 && match[0].column) return match[0].column;
  if (!catalog) return null;
  const qualifier = referenceQualifier(reference);
  const name = unqualifiedReferenceName(reference);
  const candidates = [];
  for (const scan of collectScans(plan)) {
    const scanNames = [scan.alias, scan.table, scan.table.split('.').at(-1)].filter(Boolean).map(nameKey);
    if (qualifier !== null && !scanNames.includes(qualifier)) continue;
    const column = catalog.getColumn(scan.table, name);
    if (column) candidates.push(column);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

/** @param {Expression} expression @returns {boolean} */
export function isColumnReference(expression) {
  return expression?.type === 'ColumnRef';
}

/** @param {object|null} stats @returns {number} */
function nonNullFraction(stats) {
  return 1 - clamp(stats?.nullFraction ?? 0);
}

/** @param {object|null} stats @returns {number} */
function distinctCount(stats) {
  return Math.max(1, stats?.distinctCount ?? stats?.histogram?.estimateNDV() ?? 10);
}

/** Cardinality estimator using histograms, independence, and join containment. */
export class CardinalityEstimator {
  /** @param {Catalog|null|{ catalog?: Catalog|null }} [catalog=null] */
  constructor(catalog = null) {
    this.catalog = catalog instanceof Catalog || catalog === null ? catalog : catalog.catalog ?? null;
  }

  /** @param {PlanNode} plan @returns {number} */
  estimate(plan) {
    switch (plan.type) {
      case 'Scan': {
        const rows = plan.rowCount ?? this.catalog?.getTable(plan.table)?.rowCount ?? DEFAULT_SCAN_ROWS;
        return rows * (plan.predicate ? this.estimatePredicate(plan.predicate, plan) : 1);
      }
      case 'Values': return plan.rows.length;
      case 'Filter': return this.estimate(plan.input) * this.estimatePredicate(plan.predicate, plan.input);
      case 'Project': {
        const rows = this.estimate(plan.input);
        if (!plan.distinct) return rows;
        const ndv = plan.schema.reduce((product, column) => product * distinctCount(column.column), 1);
        return Math.min(rows, ndv);
      }
      case 'Join': {
        const left = this.estimate(plan.left);
        const right = this.estimate(plan.right);
        if (plan.joinType === 'cross' && !plan.condition) return left * right;
        const selectivity = plan.condition ? this.estimatePredicate(plan.condition, plan) : 1;
        const inner = left * right * selectivity;
        if (plan.joinType === 'left') return Math.max(left, inner);
        if (plan.joinType === 'right') return Math.max(right, inner);
        if (plan.joinType === 'full') return Math.max(left, right, inner);
        return inner;
      }
      case 'Aggregate': {
        const input = this.estimate(plan.input);
        if (plan.groupBy.length === 0) return 1;
        const groups = plan.groupBy.reduce((product, expression) => {
          if (expression.type === 'ColumnRef') {
            return product * distinctCount(columnStatistic(plan.input, expression, this.catalog));
          }
          return product * Math.max(1, Math.min(input, 10));
        }, 1);
        return Math.min(input, Math.max(1, groups));
      }
      case 'Sort':
      case 'Window': return this.estimate(plan.input);
      case 'Limit':
      case 'TopN': {
        const input = this.estimate(plan.input);
        const offset = plan.offset?.type === 'NumberLiteral' ? Math.max(0, plan.offset.value) : 0;
        const available = Math.max(0, input - offset);
        return plan.limit?.type === 'NumberLiteral'
          ? Math.min(available, Math.max(0, plan.limit.value))
          : Math.min(available, DEFAULT_SCAN_ROWS);
      }
      case 'Union': {
        const counts = plan.inputs.map((input) => this.estimate(input));
        if (plan.operator === 'INTERSECT') return Math.min(...counts);
        if (plan.operator === 'EXCEPT') return Math.max(0, counts[0] - (counts[1] ?? 0));
        const total = counts.reduce((sum, count) => sum + count, 0);
        return plan.all ? total : Math.min(total, plan.schema.reduce((product, column) => product * distinctCount(column.column), 1));
      }
      case 'CteRef': return plan.definition ? this.estimate(plan.definition) : DEFAULT_SCAN_ROWS;
      default: throw new TypeError(`Cannot estimate cardinality for plan node ${plan.type}`);
    }
  }

  /** @param {PlanNode} plan @returns {PlanNode} */
  estimatePlan(plan) {
    const children = planChildren(plan);
    for (const child of children) this.estimatePlan(child);
    const inputRows = children.length > 0 ? children.reduce((sum, child) => sum + (child.estimatedRows ?? 0), 0) : null;
    plan.estimatedRows = this.estimate(plan);
    plan.selectivity = inputRows && inputRows > 0 ? clamp(plan.estimatedRows / inputRows, 0, 1) : 1;
    return plan;
  }

  /** @param {Expression} predicate @param {PlanNode} scope @returns {number} */
  estimatePredicate(predicate, scope) {
    if (!predicate) return 1;
    if (predicate.type === 'BooleanLiteral') return predicate.value ? 1 : 0;
    if (predicate.type === 'NullLiteral') return 0;
    if (predicate.type === 'UnaryExpression' && predicate.operator === 'NOT') {
      return clamp(1 - this.estimatePredicate(predicate.expression, scope));
    }
    if (predicate.type === 'BinaryExpression' && predicate.operator === 'AND') {
      return clamp(this.estimatePredicate(predicate.left, scope) * this.estimatePredicate(predicate.right, scope));
    }
    if (predicate.type === 'BinaryExpression' && predicate.operator === 'OR') {
      const left = this.estimatePredicate(predicate.left, scope);
      const right = this.estimatePredicate(predicate.right, scope);
      return clamp(left + right - left * right);
    }
    if (predicate.type === 'IsNullExpression') {
      const stats = isColumnReference(predicate.expression)
        ? columnStatistic(scope, predicate.expression, this.catalog)
        : null;
      const fraction = stats?.nullFraction ?? 0.01;
      return clamp(predicate.negated ? 1 - fraction : fraction);
    }
    if (predicate.type === 'BetweenExpression' && isColumnReference(predicate.expression)
      && isLiteral(predicate.lower) && isLiteral(predicate.upper)) {
      const stats = columnStatistic(scope, predicate.expression, this.catalog);
      const lower = literalValue(predicate.lower);
      const upper = literalValue(predicate.upper);
      const fraction = stats?.histogram?.between(lower, upper) ?? 0.25;
      return clamp((predicate.negated ? 1 - fraction : fraction) * nonNullFraction(stats));
    }
    if (predicate.type === 'InExpression' && isColumnReference(predicate.expression) && !predicate.query
      && predicate.values.every(isLiteral)) {
      const stats = columnStatistic(scope, predicate.expression, this.catalog);
      const values = predicate.values.map(literalValue);
      const fraction = stats?.histogram?.in(values) ?? clamp(new Set(values.map(valueKey)).size / distinctCount(stats));
      return clamp((predicate.negated ? 1 - fraction : fraction) * nonNullFraction(stats));
    }
    if (predicate.type === 'LikeExpression') return predicate.negated ? 0.75 : 0.25;
    if (predicate.type === 'BinaryExpression' && COMPARISONS.has(predicate.operator)) {
      return this.estimateComparison(predicate, scope);
    }
    return 1 / 3;
  }

  /** @param {Expression} predicate @param {PlanNode} scope @returns {number} */
  estimateComparison(predicate, scope) {
    const { left, right, operator } = predicate;
    if (isColumnReference(left) && isColumnReference(right)) {
      const leftStats = columnStatistic(scope, left, this.catalog);
      const rightStats = columnStatistic(scope, right, this.catalog);
      const nulls = nonNullFraction(leftStats) * nonNullFraction(rightStats);
      if (operator === '=') return clamp(nulls / Math.max(distinctCount(leftStats), distinctCount(rightStats)));
      if (operator === '!=' || operator === '<>') return clamp(nulls * (1 - 1 / Math.max(distinctCount(leftStats), distinctCount(rightStats))));
      return clamp(nulls / 3);
    }
    let reference = left;
    let valueExpression = right;
    let normalized = operator;
    if (!isColumnReference(left) && isColumnReference(right)) {
      reference = right;
      valueExpression = left;
      normalized = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' }[operator] ?? operator;
    }
    if (!isColumnReference(reference) || !isLiteral(valueExpression)) return 1 / 3;
    const value = literalValue(valueExpression);
    if (value === null) return 0;
    const stats = columnStatistic(scope, reference, this.catalog);
    const histogram = stats?.histogram;
    let fraction;
    if (histogram) fraction = histogram.selectivity(normalized, value);
    else if (normalized === '=') fraction = 1 / distinctCount(stats);
    else if (normalized === '!=' || normalized === '<>') fraction = 1 - 1 / distinctCount(stats);
    else fraction = 1 / 3;
    return clamp(fraction * nonNullFraction(stats));
  }
}

/** @param {PlanNode} plan @param {Catalog|null} [catalog=null] @returns {number} */
export function estimateCardinality(plan, catalog = null) {
  return new CardinalityEstimator(catalog).estimate(plan);
}

/** @param {Expression} predicate @param {PlanNode} scope @param {Catalog|null} [catalog=null] @returns {number} */
export function estimatePredicateSelectivity(predicate, scope, catalog = null) {
  return new CardinalityEstimator(catalog).estimatePredicate(predicate, scope);
}
