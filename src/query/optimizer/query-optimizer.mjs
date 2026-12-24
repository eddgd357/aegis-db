// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { astToSql } from '../sql-parser.mjs';
import { Catalog } from './catalog.mjs';
import { CostBasedOptimizer } from './cost-based.mjs';
import { LogicalPlanner } from './logical-planner.mjs';
import { PlanNode, planChildren } from './plan-nodes.mjs';
import { RuleBasedOptimizer } from './rule-based.mjs';
import { nameKey } from './shared.mjs';

/** Convenience facade for logical planning, RBO, and CBO. */
export class QueryOptimizer {
  /** @param {Catalog|null|{ catalog?: Catalog|null, maxIterations?: number }} [catalog=null] @param {object} [options={}] */
  constructor(catalog = null, options = {}) {
    this.catalog = catalog instanceof Catalog || catalog === null ? catalog : catalog.catalog ?? null;
    this.options = catalog instanceof Catalog || catalog === null ? options : catalog;
    this.planner = new LogicalPlanner(this.catalog);
    this.rbo = new RuleBasedOptimizer(this.options);
    this.cbo = new CostBasedOptimizer(this.catalog, this.options);
    this.logicalPlan = null;
    this.optimizedLogicalPlan = null;
    this.physicalPlan = null;
  }

  /** @param {SelectStatement|string} ast @returns {PlanNode} */
  plan(ast) {
    return this.planner.plan(ast);
  }

  /** @param {SelectStatement|string|PlanNode} input @returns {PlanNode} */
  optimize(input) {
    const logical = input?.type === 'Select' || typeof input === 'string' || input?.type === 'Explain'
      ? this.plan(input)
      : input;
    if (!(logical instanceof PlanNode)) throw new TypeError('QueryOptimizer expects SELECT AST or a plan node');
    this.logicalPlan = logical;
    this.optimizedLogicalPlan = this.rbo.optimize(logical);
    this.physicalPlan = this.cbo.optimize(this.optimizedLogicalPlan);
    return this.physicalPlan;
  }

  /** @returns {string[]} */
  ruleTrace() {
    return this.rbo.formatTrace();
  }
}

/** @param {PlanNode} plan @param {Catalog|null} [catalog=null] @param {object} [options={}] @returns {PlanNode} */
export function optimizePlan(plan, catalog = null, options = {}) {
  return new QueryOptimizer(catalog, options).optimize(plan);
}

/** @param {SelectStatement|string} ast @param {Catalog|null} [catalog=null] @param {object} [options={}] @returns {PlanNode} */
export function optimizeQuery(ast, catalog = null, options = {}) {
  return new QueryOptimizer(catalog, options).optimize(ast);
}

/** @param {number|null|undefined} value @param {number} digits @returns {string} */
function metric(value, digits) {
  return Number.isFinite(value) ? Number(value).toFixed(digits) : '?';
}

/** @param {Expression|null} expression @returns {string} */
function safeSql(expression) {
  if (!expression) return '';
  try {
    return astToSql(expression);
  } catch {
    return expression.type ?? String(expression);
  }
}

/** @param {PlanNode} plan @returns {string} */
function planDetail(plan) {
  switch (plan.type) {
    case 'Scan': return ` ${plan.table}${plan.alias && nameKey(plan.alias) !== nameKey(plan.table.split('.').at(-1)) ? ` AS ${plan.alias}` : ''}`;
    case 'Filter': return ` ${safeSql(plan.predicate)}`;
    case 'Project': return ` ${plan.expressions.map((item) => safeSql(item.expression) + (item.alias ? ` AS ${item.alias.name}` : '')).join(', ')}`;
    case 'Join': return ` ${plan.joinType}${plan.condition ? ` ON ${safeSql(plan.condition)}` : ''}`;
    case 'Aggregate': return `${plan.groupBy.length ? ` GROUP BY ${plan.groupBy.map(safeSql).join(', ')}` : ''}${plan.aggregates.length ? ` AGG ${plan.aggregates.map(safeSql).join(', ')}` : ''}`;
    case 'Sort': return ` ORDER BY ${plan.orderBy.map((term) => safeSql(term.expression) + (term.direction ? ` ${term.direction}` : '')).join(', ')}`;
    case 'TopN': return ` ORDER BY ${plan.orderBy.map((term) => safeSql(term.expression) + (term.direction ? ` ${term.direction}` : '')).join(', ')} LIMIT ${safeSql(plan.limit)}`;
    case 'Limit': return ` ${safeSql(plan.limit)}${plan.offset ? ` OFFSET ${safeSql(plan.offset)}` : ''}`;
    case 'Union': return ` ${plan.operator}${plan.all ? ' ALL' : ''}`;
    case 'Window': return ` ${plan.functions.map(safeSql).join(', ')}`;
    case 'CteRef': return ` ${plan.name}`;
    case 'Values': return ` ${plan.rows.length} row(s)`;
    default: return '';
  }
}

/**
 * Render an ASCII plan tree with estimates, costs, and physical operator hints.
 * @param {PlanNode} plan
 * @returns {string}
 */
export function explainPlan(plan) {
  if (!(plan instanceof PlanNode)) throw new TypeError('explainPlan expects a plan node');
  const lines = [];
  const visit = (node, prefix, connector) => {
    const physical = node.physicalOperator ?? 'logical';
    lines.push(`${prefix}${connector}${node.type} [rows=${metric(node.estimatedRows, 2)}, selectivity=${metric(node.selectivity, 4)}, cost=${metric(node.cost, 2)}, physical=${physical}]${planDetail(node)}`);
    const children = planChildren(node);
    children.forEach((child, index) => {
      const last = index === children.length - 1;
      visit(child, `${prefix}${connector ? (connector.startsWith('└') ? '   ' : '│  ') : ''}`, last ? '└─ ' : '├─ ');
    });
  };
  visit(plan, '', '');
  return lines.join('\n');
}

export default QueryOptimizer;
