// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { parse } from '../sql-parser.mjs';
import { Catalog } from './catalog.mjs';
import { collectAggregates, collectColumnRefs, collectWindows, combinePredicates, expressionChildren, matchingColumns, outputName, outputQualifier } from './expressions.mjs';
import { Aggregate, CteRef, Filter, Join, Limit, Project, Scan, Sort, Union, Values, Window } from './plan-nodes.mjs';
import { columnReference, expressionName, identifier, nameKey, referenceName } from './shared.mjs';

export class QueryPlannerError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'QueryPlannerError';
  }
}

/** Converts parser SELECT AST nodes into relational algebra. */
export class LogicalPlanner {
  /** @param {Catalog|null|{ catalog?: Catalog|null }} [catalog=null] */
  constructor(catalog = null) {
    this.catalog = catalog instanceof Catalog || catalog === null
      ? catalog
      : catalog.catalog ?? null;
    this.ctes = new Map();
  }

  /** @param {SelectStatement|string} ast @returns {PlanNode} */
  plan(ast) {
    const statement = typeof ast === 'string' ? parse(ast) : ast;
    if (statement?.type === 'Explain') return this.plan(statement.statement);
    if (statement?.type !== 'Select') {
      throw new QueryPlannerError('LogicalPlanner expects a parsed SELECT statement');
    }
    this.ctes = new Map();
    return this.planSelect(statement, []);
  }

  /**
   * @param {SelectStatement} ast
   * @param {PlanNode[]} outerScopes
   * @returns {PlanNode}
   */
  planSelect(ast, outerScopes) {
    const enclosingCtes = this.ctes;
    if (ast.with) this.ctes = new Map(enclosingCtes);
    try {
      return this._planSelect(ast, outerScopes);
    } finally {
      this.ctes = enclosingCtes;
    }
  }

  /** @param {SelectStatement} ast @param {PlanNode[]} outerScopes @returns {PlanNode} */
  _planSelect(ast, outerScopes) {
    if (ast.with) this.planCtes(ast.with, outerScopes);
    let plan = ast.from ? this.planTableFactor(ast.from, outerScopes) : new Values([[]]);
    let scope = plan;

    for (const join of ast.joins) {
      const right = this.planTableFactor(join.table, outerScopes);
      let condition = join.condition;
      if (join.using.length > 0) {
        const leftQualifier = scope.schema.map(outputQualifier).find(Boolean);
        const rightQualifier = right.schema.map(outputQualifier).find(Boolean) ?? join.table.alias?.name;
        condition = combinePredicates(join.using.map((column) => ({
          type: 'BinaryExpression',
          operator: '=',
          left: columnReference(`${leftQualifier}.${column.name}`),
          right: columnReference(`${rightQualifier}.${column.name}`),
        })));
      }
      if (condition) this.validateExpression(condition, [scope, right, ...outerScopes]);
      plan = new Join(scope, right, join.joinType, condition);
      scope = plan;
    }

    if (ast.where) {
      this.validateExpression(ast.where, [scope, ...outerScopes]);
      plan = new Filter(plan, ast.where);
    }

    const selectExpressions = ast.columns.map((item) => item.expression);
    const aggregates = collectAggregates([...selectExpressions, ast.having, ...ast.orderBy.map((term) => term.expression)]);
    if (ast.groupBy.length > 0 || aggregates.length > 0) {
      for (const expression of ast.groupBy) this.validateExpression(expression, [scope, ...outerScopes]);
      plan = new Aggregate(plan, { groupBy: ast.groupBy, aggregates, schema: scope.schema });
    }

    if (ast.having) {
      this.validateExpression(ast.having, [scope, ...outerScopes]);
      plan = new Filter(plan, ast.having);
    }

    const windows = collectWindows([...selectExpressions, ...ast.orderBy.map((term) => term.expression)]);
    if (windows.length > 0) plan = new Window(plan, windows);

    const items = this.expandStars(ast.columns, scope);
    for (const item of items) this.validateExpression(item.expression, [scope, ...outerScopes]);
    const outputSchema = items.map((item) => {
      const sourceColumns = collectColumnRefs(item.expression);
      const source = sourceColumns.length === 1 ? matchingColumns(scope, sourceColumns[0])[0] : null;
      return {
        name: item.alias?.name ?? expressionName(item.expression),
        qualifier: null,
        expression: item.expression,
        source: source?.source ?? null,
        table: source?.table ?? null,
        type: source?.type ?? 'UNKNOWN',
        column: source?.column ?? null,
      };
    });
    plan = new Project(plan, items, { distinct: ast.distinct, schema: outputSchema });
    const projected = plan;

    for (const operation of ast.setOperations) {
      const right = this.planSelect(operation.query, outerScopes);
      if (projected.schema.length > 0 && right.schema.length > 0 && projected.schema.length !== right.schema.length) {
        throw new QueryPlannerError(`${operation.operator} inputs must have the same number of columns`);
      }
      plan = new Union([plan, right], operation.all, operation.operator);
    }

    if (ast.orderBy.length > 0) {
      for (const term of ast.orderBy) {
        const directAlias = term.expression.type === 'ColumnRef'
          && matchingColumns(projected, term.expression).length === 1
          && term.expression.name.parts.length === 1;
        this.validateExpression(term.expression, directAlias ? [projected, ...outerScopes] : [scope, projected, ...outerScopes]);
      }
      plan = new Sort(plan, ast.orderBy);
    }
    if (ast.limit) plan = new Limit(plan, ast.limit, ast.offset);
    return plan;
  }

  /** @param {object} withClause @param {PlanNode[]} outerScopes */
  planCtes(withClause, outerScopes) {
    const declared = new Set();
    for (const cte of withClause.ctes) {
      const key = nameKey(cte.name.name);
      if (declared.has(key)) throw new QueryPlannerError(`Duplicate CTE name: ${cte.name.name}`);
      declared.add(key);
      const declaredColumns = new Set();
      for (const column of cte.columns) {
        const columnKey = nameKey(column.name);
        if (declaredColumns.has(columnKey)) throw new QueryPlannerError(`CTE ${cte.name.name} contains duplicate column ${column.name}`);
        declaredColumns.add(columnKey);
      }
      if (withClause.recursive) {
        const placeholder = new CteRef(cte.name.name, null, {
          columns: cte.columns.map((column) => column.name),
          recursive: true,
        });
        this.ctes.set(key, { ...placeholder, definition: null, columns: cte.columns.map((column) => column.name) });
      }
      const definition = this.planSelect(cte.query, outerScopes);
      if (cte.columns.length > 0 && definition.schema.length > 0 && cte.columns.length !== definition.schema.length) {
        throw new QueryPlannerError(`CTE ${cte.name.name} declares the wrong number of columns`);
      }
      const columns = cte.columns.length > 0
        ? cte.columns.map((column) => column.name)
        : definition.schema.map(outputName);
      const schema = definition.schema.map((column, index) => ({
        ...column,
        name: columns[index] ?? outputName(column),
        qualifier: cte.name.name,
      }));
      definition.schema = schema;
      this.ctes.set(key, {
        name: cte.name.name,
        definition,
        columns,
        schema,
        recursive: withClause.recursive,
      });
    }
  }

  /** @param {object} factor @param {PlanNode[]} outerScopes @returns {PlanNode} */
  planTableFactor(factor, outerScopes) {
    const alias = factor.alias?.name ?? null;
    if (factor.type === 'SubqueryRef') {
      const input = this.planSelect(factor.query, outerScopes);
      input.schema = input.schema.map((column) => ({ ...column, qualifier: alias }));
      return input;
    }
    if (factor.type !== 'TableRef') throw new QueryPlannerError(`Unsupported table factor: ${factor.type}`);
    const tableName = factor.name.parts.map((part) => part.name).join('.');
    const shortName = factor.name.parts.at(-1).name;
    const cte = factor.name.parts.length === 1 ? this.ctes.get(nameKey(shortName)) : undefined;
    if (cte) {
      return new CteRef(cte.name, cte.definition, {
        columns: cte.columns,
        recursive: cte.recursive,
        schema: cte.schema.map((column) => ({ ...column, qualifier: alias ?? cte.name })),
      });
    }
    const table = this.catalog?.requireTable(tableName) ?? this.catalog?.requireTable(shortName);
    if (this.catalog && !table) throw new QueryPlannerError(`Unknown table: ${tableName}`);
    const qualifier = alias ?? shortName;
    const schema = table
      ? table.columns.map((column) => ({
        name: column.name,
        qualifier,
        table: table.name,
        source: table.name,
        type: column.type,
        nullable: column.nullable,
        column,
      }))
      : [];
    return new Scan(table?.name ?? tableName, {
      alias: qualifier,
      columns: table?.columns ?? [],
      schema,
      rowCount: table?.rowCount ?? null,
    });
  }

  /** @param {object[]} items @param {PlanNode} scope @returns {object[]} */
  expandStars(items, scope) {
    const result = [];
    for (const item of items) {
      if (item.expression.type !== 'Star') {
        result.push(item);
        continue;
      }
      const qualifier = item.expression.qualifier?.at(-1)?.name;
      const columns = scope.schema.filter((column) =>
        qualifier === undefined || nameKey(outputQualifier(column)) === nameKey(qualifier));
      if (columns.length === 0) {
        if (this.catalog) throw new QueryPlannerError(`Cannot expand ${qualifier ? `${qualifier}.` : ''}*`);
        result.push(item);
        continue;
      }
      for (const column of columns) {
        const prefix = outputQualifier(column);
        result.push({
          type: 'SelectItem',
          expression: columnReference(`${prefix ? `${prefix}.` : ''}${outputName(column)}`),
          alias: identifier(outputName(column)),
        });
      }
    }
    return result;
  }

  /** @param {Expression} expression @param {PlanNode[]} scopes */
  validateExpression(expression, scopes) {
    if (!expression) return;
    if (expression.type === 'ScalarSubquery' || expression.type === 'ExistsExpression') {
      this.planSelect(expression.query, scopes);
      return;
    }
    if (expression.type === 'InExpression' && expression.query) {
      this.validateExpression(expression.expression, scopes);
      for (const value of expression.values) this.validateExpression(value, scopes);
      this.planSelect(expression.query, scopes);
      return;
    }
    if (expression.type === 'ColumnRef') {
      if (!this.catalog) return;
      const matches = scopes.flatMap((scope) => matchingColumns(scope, expression));
      const unique = new Set(matches.map((column) => `${nameKey(outputQualifier(column))}.${nameKey(outputName(column))}`));
      if (matches.length === 0) {
        throw new QueryPlannerError(`Unknown column reference: ${referenceName(expression)}`);
      }
      if (matches.length > 1 && unique.size > 1) {
        throw new QueryPlannerError(`Ambiguous column reference: ${referenceName(expression)}`);
      }
      return;
    }
    if (expression.type === 'Star') return;
    for (const child of expressionChildren(expression)) this.validateExpression(child, scopes);
  }
}

/** @param {SelectStatement|string} ast @param {Catalog|null} [catalog=null] @returns {PlanNode} */
export function planQuery(ast, catalog = null) {
  return new LogicalPlanner(catalog).plan(ast);
}
