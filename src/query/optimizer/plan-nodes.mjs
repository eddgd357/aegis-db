// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { expressionName, isObject, literal } from './shared.mjs';

/** Base class for all logical and physical plan nodes. */
export class PlanNode {
  constructor() {
    this.type = this.constructor.name;
    this.schema = [];
    this.estimatedRows = null;
    this.selectivity = 1;
    this.cost = null;
    this.ioCost = null;
    this.cpuCost = null;
    this.physicalOperator = null;
  }
}

export class Scan extends PlanNode {
  /** @param {string} table @param {object} [options={}] */
  constructor(table, options = {}) {
    super();
    this.table = table;
    this.alias = options.alias ?? table.split('.').at(-1);
    this.columns = [...(options.columns ?? [])];
    this.schema = options.schema ?? this.columns.map((column) => ({
      name: typeof column === 'string' ? column : column.name,
      qualifier: this.alias,
      table,
      ...(typeof column === 'object' ? column : {}),
    }));
    this.predicate = options.predicate ?? null;
    this.rowCount = options.rowCount ?? null;
  }
}

export class Filter extends PlanNode {
  /** @param {PlanNode} input @param {Expression} predicate */
  constructor(input, predicate) {
    super();
    this.input = input;
    this.predicate = predicate;
    this.schema = input.schema;
  }
}

export class Project extends PlanNode {
  /** @param {PlanNode} input @param {object[]} [expressions=[]] @param {object} [options={}] */
  constructor(input, expressions = [], options = {}) {
    super();
    this.input = input;
    this.expressions = expressions.map((expression) => expression.type === 'SelectItem'
      ? expression
      : { type: 'SelectItem', expression, alias: null });
    this.columns = this.expressions;
    this.distinct = Boolean(options.distinct);
    this.alias = options.alias ?? null;
    this.schema = options.schema ?? this.expressions.map((item) => ({
      name: item.alias?.name ?? expressionName(item.expression),
      qualifier: this.alias,
      expression: item.expression,
      source: null,
    }));
  }
}

export class Join extends PlanNode {
  /** @param {PlanNode} left @param {PlanNode} right @param {string|object} [joinType='inner'] @param {Expression|null} [condition=null] */
  constructor(left, right, joinType = 'inner', condition = null) {
    super();
    const options = isObject(joinType) ? joinType : { joinType, condition };
    this.left = left;
    this.right = right;
    this.joinType = String(options.joinType ?? 'inner').toLowerCase();
    if (!['inner', 'left', 'right', 'full', 'cross'].includes(this.joinType)) {
      throw new RangeError(`Unsupported join type: ${this.joinType}`);
    }
    this.condition = options.condition ?? null;
    this.schema = [...left.schema, ...right.schema];
    this.joinAlgorithm = null;
    this.index = null;
  }
}

export class Aggregate extends PlanNode {
  /** @param {PlanNode} input @param {Expression[]|object} [groupBy=[]] @param {Expression[]} [aggregates=[]] */
  constructor(input, groupBy = [], aggregates = []) {
    super();
    const options = Array.isArray(groupBy) ? { groupBy, aggregates } : groupBy;
    this.input = input;
    this.groupBy = [...(options.groupBy ?? [])];
    this.aggregates = [...(options.aggregates ?? [])];
    this.schema = options.schema ?? [
      ...this.groupBy.map((expression) => ({ name: expressionName(expression), expression, source: null })),
      ...this.aggregates.map((expression) => ({ name: expressionName(expression), expression, source: null })),
    ];
  }
}

export class Sort extends PlanNode {
  /** @param {PlanNode} input @param {object[]} [orderBy=[]] */
  constructor(input, orderBy = []) {
    super();
    this.input = input;
    this.orderBy = orderBy;
    this.schema = input.schema;
  }
}

export class Limit extends PlanNode {
  /** @param {PlanNode} input @param {Expression|number} limit @param {Expression|number|null} [offset=null] */
  constructor(input, limit, offset = null) {
    super();
    this.input = input;
    this.limit = typeof limit === 'number' ? literal(limit) : limit;
    this.offset = typeof offset === 'number' ? literal(offset) : offset;
    this.schema = input.schema;
  }
}

export class TopN extends PlanNode {
  /** @param {PlanNode} input @param {object[]} orderBy @param {Expression|number} limit @param {Expression|number|null} [offset=null] */
  constructor(input, orderBy, limit, offset = null) {
    super();
    this.input = input;
    this.orderBy = orderBy;
    this.limit = typeof limit === 'number' ? literal(limit) : limit;
    this.offset = typeof offset === 'number' ? literal(offset) : offset;
    this.schema = input.schema;
  }
}

export class Union extends PlanNode {
  /** @param {PlanNode[]|PlanNode} inputs @param {PlanNode|boolean} [rightOrAll=true] @param {boolean|string} [allOrOperator=true] @param {string} [operator='UNION'] */
  constructor(inputs, rightOrAll = true, allOrOperator = true, operator = 'UNION') {
    super();
    if (Array.isArray(inputs)) {
      this.inputs = inputs;
      this.all = typeof rightOrAll === 'boolean' ? rightOrAll : true;
      this.operator = typeof allOrOperator === 'string'
        ? allOrOperator
        : typeof rightOrAll === 'string' ? rightOrAll : operator;
    } else {
      this.inputs = [inputs, rightOrAll];
      this.all = typeof allOrOperator === 'boolean' ? allOrOperator : true;
      this.operator = typeof allOrOperator === 'string' ? allOrOperator : operator;
    }
    this.operator = this.operator.toUpperCase();
    this.schema = this.inputs[0]?.schema ?? [];
  }
}

export class Window extends PlanNode {
  /** @param {PlanNode} input @param {Expression[]|object[]} [functions=[]] */
  constructor(input, functions = []) {
    super();
    this.input = input;
    this.functions = functions;
    this.schema = input.schema;
  }
}

export class CteRef extends PlanNode {
  /** @param {string} name @param {PlanNode|null} [definition=null] @param {object} [options={}] */
  constructor(name, definition = null, options = {}) {
    super();
    this.name = name;
    this.definition = definition;
    this.columns = [...(options.columns ?? [])];
    this.recursive = Boolean(options.recursive);
    this.schema = options.schema ?? definition?.schema ?? this.columns.map((column) => ({ name: column, qualifier: name }));
  }
}

export class Values extends PlanNode {
  /** @param {Expression[][]} rows @param {Array<string|OutputColumn>} [columns=[]] @param {object} [options={}] */
  constructor(rows, columns = [], options = {}) {
    super();
    this.rows = rows;
    this.columns = columns;
    this.schema = options.schema ?? columns.map((column) => typeof column === 'string' ? { name: column } : column);
    this.alias = options.alias ?? null;
  }
}

/** @param {PlanNode} plan @returns {PlanNode[]} */
export function planChildren(plan) {
  if (Array.isArray(plan.inputs)) return plan.inputs;
  if (plan.left && plan.right) return [plan.left, plan.right];
  if (plan.input) return [plan.input];
  return [];
}

/** @param {PlanNode} plan @returns {PlanNode} */
export function clonePlan(plan) {
  return Object.assign(Object.create(Object.getPrototypeOf(plan)), plan);
}

/** @param {PlanNode} plan @param {PlanNode[]} children @returns {PlanNode} */
export function withChildren(plan, children) {
  const result = clonePlan(plan);
  if (Array.isArray(plan.inputs)) result.inputs = children;
  else if (plan.left && plan.right) [result.left, result.right] = children;
  else if (plan.input) result.input = children[0];
  return result;
}
