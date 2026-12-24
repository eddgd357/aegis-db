// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { collectColumnRefs, combinePredicates, containsAggregate, containsWindow, matchingColumns, outputName, outputQualifier, referencesBelongTo, replaceReferences, splitConjuncts } from './expressions.mjs';
import { foldExpression } from './folding.mjs';
import { Filter, Sort, TopN, Values, clonePlan, planChildren, withChildren } from './plan-nodes.mjs';
import { columnReference, expressionName, isObject, nameKey, referenceName, unqualifiedReferenceName } from './shared.mjs';

/** @param {PlanNode} plan @returns {PlanNode} */
function foldPlanExpressions(plan) {
  const result = clonePlan(plan);
  if (result.predicate) result.predicate = foldExpression(result.predicate);
  if (result.condition) result.condition = foldExpression(result.condition);
  if (result.limit) result.limit = foldExpression(result.limit);
  if (result.offset) result.offset = foldExpression(result.offset);
  if (result.expressions) {
    result.expressions = result.expressions.map((item) => ({ ...item, expression: foldExpression(item.expression) }));
    result.columns = result.expressions;
  }
  if (result.groupBy) result.groupBy = result.groupBy.map(foldExpression);
  if (result.aggregates) result.aggregates = result.aggregates.map(foldExpression);
  if (result.orderBy) result.orderBy = result.orderBy.map((term) => ({ ...term, expression: foldExpression(term.expression) }));
  if (result.functions) result.functions = result.functions.map(foldExpression);
  if (result.rows) result.rows = result.rows.map((row) => row.map(foldExpression));
  return result;
}

/** @param {unknown} value @param {Set<string>} seen @returns {unknown} */
function signatureValue(value, seen) {
  if (value === undefined || typeof value === 'function') return undefined;
  if (typeof value === 'bigint') return { bigint: String(value) };
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, item]) => [key, signatureValue(item, seen)]));
  if (value instanceof Set) return [...value].map((item) => signatureValue(item, seen));
  if (!isObject(value) && !Array.isArray(value)) return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => signatureValue(item, seen));
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (['estimatedRows', 'selectivity', 'cost', 'ioCost', 'cpuCost', 'physicalOperator', 'definition', 'columnMap'].includes(key)) continue;
    const normalized = signatureValue(item, seen);
    if (normalized !== undefined) result[key] = normalized;
  }
  return result;
}

/** @param {unknown} value @returns {string} */
function structuralSignature(value) {
  return JSON.stringify(signatureValue(value, new Set()));
}

/** @param {Expression} predicate @param {Project} project @returns {Expression|null} */
function mapPredicateThroughProject(predicate, project) {
  if (containsAggregate(predicate) || containsWindow(predicate)) return null;
  const aliases = new Map();
  for (const item of project.expressions) {
    if (item.expression.type === 'Star') return null;
    aliases.set(nameKey(item.alias?.name ?? expressionName(item.expression)), item.expression);
  }
  const mapped = replaceReferences(predicate, (reference) => {
    if (reference.name.parts.length === 1) return aliases.get(unqualifiedReferenceName(reference)) ?? null;
    return null;
  });
  return referencesBelongTo(mapped, project.input) ? mapped : null;
}

/** @param {Expression} predicate @param {Aggregate} aggregate @returns {boolean} */
function canPushThroughAggregate(predicate, aggregate) {
  if (containsAggregate(predicate) || containsWindow(predicate)) return false;
  const groupNames = new Set();
  for (const group of aggregate.groupBy) {
    for (const reference of collectColumnRefs(group)) {
      groupNames.add(referenceName(reference));
      groupNames.add(unqualifiedReferenceName(reference));
    }
  }
  const references = collectColumnRefs(predicate);
  return references.length > 0 && references.every((reference) =>
    groupNames.has(referenceName(reference)) || groupNames.has(unqualifiedReferenceName(reference)));
}

/** @param {Join} join @param {Expression} predicate @returns {'left'|'right'|'both'|'none'} */
function predicateSide(join, predicate) {
  const references = collectColumnRefs(predicate);
  if (references.length === 0) return 'none';
  const left = references.every((reference) => matchingColumns(join.left, reference).length === 1);
  const right = references.every((reference) => matchingColumns(join.right, reference).length === 1);
  if (left && !right) return 'left';
  if (right && !left) return 'right';
  if (!left && !right && references.every((reference) => matchingColumns(join, reference).length >= 1)) return 'both';
  return 'none';
}

/** @param {PlanNode} input @param {Expression[]} predicates @returns {PlanNode} */
function addFilters(input, predicates) {
  return predicates.length > 0 ? new Filter(input, combinePredicates(predicates)) : input;
}

/** @param {Join} original @param {Expression[]} predicates @param {boolean} keepResidualOnJoin @returns {{ plan: PlanNode, remaining: Expression[] }} */
function pushJoinPredicates(original, predicates, keepResidualOnJoin) {
  let join = clonePlan(original);
  const left = [];
  const right = [];
  const remaining = [];
  for (const predicate of predicates) {
    const side = predicateSide(join, predicate);
    const canPushLeft = side === 'left' && ['inner', 'cross', 'left'].includes(join.joinType);
    const canPushRight = side === 'right' && ['inner', 'cross', 'right'].includes(join.joinType);
    if (canPushLeft) left.push(predicate);
    else if (canPushRight) right.push(predicate);
    else remaining.push(predicate);
  }
  join.left = addFilters(join.left, left);
  join.right = addFilters(join.right, right);
  if (keepResidualOnJoin && ['inner', 'cross'].includes(join.joinType)) {
    join.condition = combinePredicates([join.condition, ...remaining].filter(Boolean));
    join.schema = [...join.left.schema, ...join.right.schema];
    return { plan: join, remaining: [] };
  }
  join.schema = [...join.left.schema, ...join.right.schema];
  return { plan: join, remaining };
}

/** @param {PlanNode} plan @param {Set<string>|null} [required=null] @returns {PlanNode} */
function pruneProjections(plan, required = null) {
  const result = clonePlan(plan);
  const needs = (column) => {
    if (required === null) return true;
    const name = nameKey(outputName(column));
    const qualifier = outputQualifier(column);
    return required.has(name) || (qualifier && required.has(`${nameKey(qualifier)}.${name}`));
  };
  const withRequirements = (expressions) => {
    const names = new Set(required ?? []);
    for (const expression of expressions.filter(Boolean)) {
      for (const reference of collectColumnRefs(expression)) {
        names.add(referenceName(reference));
        names.add(unqualifiedReferenceName(reference));
      }
    }
    return names;
  };

  if (plan.type === 'Project') {
    if (required !== null) {
      result.expressions = plan.expressions.filter((item) =>
        item.expression.type === 'Star' || required.has(nameKey(item.alias?.name ?? expressionName(item.expression))));
      result.columns = result.expressions;
      result.schema = plan.schema.filter(needs);
    }
    const childRequired = withRequirements(result.expressions.map((item) => item.expression));
    result.input = pruneProjections(plan.input, childRequired);
    return result;
  }
  if (plan.type === 'Filter') {
    result.input = pruneProjections(plan.input, required === null ? null : withRequirements([plan.predicate]));
    return result;
  }
  if (plan.type === 'Sort' || plan.type === 'TopN') {
    result.input = pruneProjections(plan.input, required === null ? null : withRequirements(plan.orderBy.map((term) => term.expression)));
    return result;
  }
  if (plan.type === 'Aggregate') {
    const childRequired = withRequirements([...plan.groupBy, ...plan.aggregates]);
    result.input = pruneProjections(plan.input, childRequired);
    if (required !== null) result.schema = plan.schema.filter(needs);
    return result;
  }
  if (plan.type === 'Window') {
    result.input = pruneProjections(plan.input, required === null ? null : withRequirements(plan.functions));
    return result;
  }
  if (plan.type === 'Join') {
    if (required === null) {
      result.left = pruneProjections(plan.left, null);
      result.right = pruneProjections(plan.right, null);
      result.schema = [...result.left.schema, ...result.right.schema];
      return result;
    }
    const allRequired = withRequirements([plan.condition]);
    const leftRequired = new Set();
    const rightRequired = new Set();
    for (const referenceName of allRequired) {
      if (!referenceName.includes('.') && [...allRequired].some((name) => name.endsWith(`.${referenceName}`))) continue;
      const reference = columnReference(referenceName);
      if (matchingColumns(plan.left, reference).length === 1) {
        leftRequired.add(referenceName);
        leftRequired.add(unqualifiedReferenceName(reference));
      }
      if (matchingColumns(plan.right, reference).length === 1) {
        rightRequired.add(referenceName);
        rightRequired.add(unqualifiedReferenceName(reference));
      }
    }
    result.left = pruneProjections(plan.left, leftRequired);
    result.right = pruneProjections(plan.right, rightRequired);
    result.schema = [...result.left.schema, ...result.right.schema];
    return result;
  }
  if (plan.type === 'Union') {
    result.inputs = plan.inputs.map((input) => pruneProjections(input, required));
    return result;
  }
  if (plan.type === 'Scan' && required !== null && plan.schema.length > 0) {
    result.schema = plan.schema.filter(needs);
    result.columns = result.schema;
    return result;
  }
  if (plan.input) result.input = pruneProjections(plan.input, required);
  return result;
}

/** Rule-based optimizer with deterministic fixed-point iteration. */
export class RuleBasedOptimizer {
  /** @param {{ maxIterations?: number }} [options={}] */
  constructor(options = {}) {
    this.maxIterations = options.maxIterations ?? 32;
    if (!Number.isInteger(this.maxIterations) || this.maxIterations < 1) throw new RangeError('maxIterations must be positive');
    this.trace = [];
    this.ruleTrace = this.trace;
    this.iterations = 0;
  }

  /** @param {PlanNode} plan @returns {PlanNode} */
  optimize(plan) {
    this.trace = [];
    this.ruleTrace = this.trace;
    this.iterations = 0;
    let current = plan;
    for (let iteration = 1; iteration <= this.maxIterations; iteration += 1) {
      this.iterations = iteration;
      const before = structuralSignature(current);
      current = this.rewriteTree(current, iteration);
      current = this.applyRule(current, iteration, 'ProjectionPruning', (node) => pruneProjections(node));
      if (structuralSignature(current) === before) return current;
    }
    return current;
  }

  /** @param {PlanNode} plan @returns {PlanNode} */
  optimizeFixedPoint(plan) {
    return this.optimize(plan);
  }

  /** @returns {string[]} */
  formatTrace() {
    return this.trace.map((entry) => `iteration ${entry.iteration}: ${entry.rule} at ${entry.node}`);
  }

  /**
   * @param {PlanNode} plan
   * @param {number} iteration
   * @param {string} rule
   * @param {(node: PlanNode) => PlanNode} transform
   * @returns {PlanNode}
   */
  applyRule(plan, iteration, rule, transform) {
    const before = structuralSignature(plan);
    const result = transform(plan);
    if (structuralSignature(result) !== before) {
      this.trace.push({ iteration, rule, node: plan.type, description: `${rule} applied to ${plan.type}` });
    }
    return result;
  }

  /** @param {PlanNode} original @param {number} iteration @returns {PlanNode} */
  rewriteTree(original, iteration) {
    let plan = withChildren(original, planChildren(original).map((child) => this.rewriteTree(child, iteration)));
    plan = this.applyRule(plan, iteration, 'ConstantFolding', foldPlanExpressions);

    if (plan.type === 'Filter') {
      plan = this.applyRule(plan, iteration, 'DeadFilterElimination', (node) => {
        if (node.predicate.type === 'BooleanLiteral') {
          if (node.predicate.value) return node.input;
          return new Values([], [], { schema: node.schema });
        }
        if (node.predicate.type === 'NullLiteral') return new Values([], [], { schema: node.schema });
        return node;
      });
      if (plan.type === 'Filter' && plan.input.type === 'Filter') {
        plan = this.applyRule(plan, iteration, 'PredicateMerge', (node) =>
          new Filter(node.input.input, combinePredicates([node.input.predicate, node.predicate])));
      }
      if (plan.type === 'Filter' && plan.input.type === 'Project') {
        plan = this.applyRule(plan, iteration, 'PredicatePushdownThroughProject', (node) => {
          const pushable = [];
          const remaining = [];
          for (const predicate of splitConjuncts(node.predicate)) {
            const mapped = mapPredicateThroughProject(predicate, node.input);
            (mapped ? pushable : remaining).push(mapped ?? predicate);
          }
          if (pushable.length === 0) return node;
          const project = clonePlan(node.input);
          project.input = addFilters(project.input, pushable);
          return remaining.length > 0 ? new Filter(project, combinePredicates(remaining)) : project;
        });
      }
      if (plan.type === 'Filter' && plan.input.type === 'Aggregate') {
        plan = this.applyRule(plan, iteration, 'PredicatePushdownThroughAggregate', (node) => {
          const pushable = [];
          const remaining = [];
          for (const predicate of splitConjuncts(node.predicate)) {
            (canPushThroughAggregate(predicate, node.input) ? pushable : remaining).push(predicate);
          }
          if (pushable.length === 0) return node;
          const aggregate = clonePlan(node.input);
          aggregate.input = addFilters(aggregate.input, pushable);
          return remaining.length > 0 ? new Filter(aggregate, combinePredicates(remaining)) : aggregate;
        });
      }
      if (plan.type === 'Filter' && plan.input.type === 'Join') {
        plan = this.applyRule(plan, iteration, 'PredicatePushdownIntoJoin', (node) => {
          const pushed = pushJoinPredicates(node.input, splitConjuncts(node.predicate), true);
          return pushed.remaining.length > 0 ? new Filter(pushed.plan, combinePredicates(pushed.remaining)) : pushed.plan;
        });
      }
      if (plan.type === 'Filter' && plan.input.type === 'Sort') {
        plan = this.applyRule(plan, iteration, 'PredicatePushdownThroughSort', (node) => {
          const sort = clonePlan(node.input);
          sort.input = new Filter(sort.input, node.predicate);
          return sort;
        });
      }
    }

    if (plan.type === 'Join' && ['inner', 'cross'].includes(plan.joinType) && plan.condition) {
      plan = this.applyRule(plan, iteration, 'JoinConditionPushdown', (node) => {
        const pushed = pushJoinPredicates(node, splitConjuncts(node.condition), false);
        const result = pushed.plan;
        result.condition = combinePredicates(pushed.remaining);
        return result;
      });
    }

    if (plan.type === 'Limit') {
      plan = this.applyRule(plan, iteration, 'DeadLimitElimination', (node) => {
        if (node.limit.type === 'NumberLiteral' && node.limit.value <= 0) return new Values([], [], { schema: node.schema });
        return node;
      });
      if (plan.type === 'Limit' && plan.input.type === 'Sort') {
        plan = this.applyRule(plan, iteration, 'LimitPushdownToTopN', (node) =>
          new TopN(node.input.input, node.input.orderBy, node.limit, node.offset));
      }
    }

    if (plan.type === 'Sort') {
      plan = this.applyRule(plan, iteration, 'RedundantSortElimination', (node) => {
        if (node.input.type === 'Sort') return new Sort(node.input.input, node.orderBy);
        if (node.input.type === 'Values' && node.input.rows.length <= 1) return node.input;
        if (node.input.type === 'Aggregate' && node.input.groupBy.length === 0) return node.input;
        return node;
      });
    }
    return plan;
  }
}

export { RuleBasedOptimizer as RBO };
