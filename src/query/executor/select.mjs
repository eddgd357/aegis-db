// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { specialFunctions, walkExpression } from './ast.mjs';
import { ExpressionEvaluator } from './expression.mjs';
import { AggregateAccumulator, foldAggregate } from './operators/aggregate.mjs';
import { HashJoinOperator } from './operators/join.mjs';
import { SetOpOperator } from './operators/set.mjs';
import { SortOperator, TopNOperator } from './operators/sort.mjs';
import { TableScanOperator } from './operators/table-scan.mjs';
import { FilterOperator } from './operators/transform.mjs';
import { WindowOperator } from './operators/window.mjs';
import { distinctRows } from './relations.mjs';
import { COMPARISONS, functionName, isNull, nameKey, QueryExecutionError, tableName } from './shared.mjs';
import { encodeKey, indexPrefix, prefixEnd, rowPrefix } from './storage.mjs';
import { aggregateMapKey, compareValues, EMPTY_GROUP, expressionName, singleValueKey, stableKey } from './values.mjs';

export class SelectExecutor extends ExpressionEvaluator {
  /** @param {object} expression @returns {object[]} */
  _conjuncts(expression) {
    if (expression?.type === 'BinaryExpression' && expression.operator === 'AND') return [...this._conjuncts(expression.left), ...this._conjuncts(expression.right)];
    return expression ? [expression] : [];
  }

  /** @param {object} schema @param {object|null} predicate @param {object} context @returns {Promise<object>} */
  async _indexAccess(schema, predicate, context) {
    for (const index of schema.indexes) {
      const values = [];
      let matched = true;
      for (const column of index.columns) {
        const conjunct = this._conjuncts(predicate).find((candidate) => candidate.type === 'BinaryExpression' && candidate.operator === '='
          && ((candidate.left.type === 'ColumnRef' && nameKey(candidate.left.name.parts.at(-1).name) === nameKey(column) && candidate.right.type !== 'ColumnRef')
            || (candidate.right.type === 'ColumnRef' && nameKey(candidate.right.name.parts.at(-1).name) === nameKey(column) && candidate.left.type !== 'ColumnRef')));
        if (!conjunct) {
          matched = false;
          break;
        }
        const expression = conjunct.left.type === 'ColumnRef' ? conjunct.right : conjunct.left;
        values.push(await this._evaluate(expression, {}, [], context));
      }
      if (matched) return { index, values };
    }
    return null;
  }

  /** @param {object} expression @returns {boolean} */
  _selfContained(expression) {
    let contained = true;
    walkExpression(expression, (node) => {
      if (node.type === 'ScalarSubquery' || node.type === 'ExistsExpression'
        || (node.type === 'InExpression' && node.query !== null)) contained = false;
    });
    return contained;
  }

  /**
   * Restricts a predicate to the conjuncts this table can evaluate by itself:
   * no subqueries and no references to columns outside the given descriptors.
   * @param {object|null} predicate @param {import('./shared.mjs').ColumnDescriptor[]} columns @returns {object|null}
   */
  _pushablePredicate(predicate, columns) {
    const conjuncts = this._conjuncts(predicate).filter((conjunct) => {
      if (!this._selfContained(conjunct)) return false;
      let local = true;
      walkExpression(conjunct, (node) => {
        if (node.type === 'ColumnRef' && this._findColumn(node, columns, false) < 0) local = false;
      });
      return local;
    });
    if (conjuncts.length === 0) return null;
    return conjuncts.slice(1).reduce((left, right) => ({
      type: 'BinaryExpression', operator: 'AND', left, right,
    }), conjuncts[0]);
  }

  /** @param {object} schema @param {string} alias @param {object|null} [predicate=null] @param {object} [context={ outer: [], ctes: new Map() }] @returns {Promise<import('./shared.mjs').Relation>} */
  async _scanTable(schema, alias, predicate = null, context = { outer: [], ctes: new Map() }) {
    const columns = schema.columns.map((column, index) => ({
      name: column.name,
      qualifier: alias,
      source: schema.name,
      type: column.dataType.name,
      key: `c${index}`,
    }));
    predicate = this._pushablePredicate(predicate, columns);
    const access = await this._indexAccess(schema, predicate, context);
    if (access !== null) {
      const prefix = Buffer.concat([Buffer.from(indexPrefix(schema.key, access.index.name)), encodeKey(access.values)]);
      const rows = [];
      for await (const [, suffix] of this.store.scan(prefix, prefixEnd(prefix))) {
        const bytes = await this.store.get(Buffer.concat([Buffer.from(rowPrefix(schema.key)), suffix]));
        if (bytes === null) continue;
        const stored = JSON.parse(bytes.toString('utf8'));
        rows.push(Object.fromEntries(stored.values.map((value, index) => [`c${index}`, value])));
      }
      return { columns, rows };
    }
    const options = { alias, batchSize: this.batchSize };
    if (predicate !== null) {
      options.predicate = async (row) => (await this._evaluate(predicate, row, columns, context)) === true;
    }
    if (schema.primaryKey.length === 1) {
      const primary = schema.primaryKey[0];
      for (const conjunct of this._conjuncts(predicate)) {
        if (conjunct.type !== 'BinaryExpression' || !COMPARISONS.has(conjunct.operator)) continue;
        let operator = conjunct.operator;
        let reference = conjunct.left;
        let literal = conjunct.right;
        if (literal.type === 'ColumnRef' && reference.type !== 'ColumnRef') {
          [reference, literal] = [literal, reference];
          operator = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' }[operator] ?? operator;
        }
        if (reference.type !== 'ColumnRef' || literal.type === 'ColumnRef' || nameKey(reference.name.parts.at(-1).name) !== nameKey(primary)) continue;
        const value = await this._evaluate(literal, {}, [], context);
        if (operator === '=') {
          options.lowerBound = [value];
          options.upperBound = [value];
        } else if (operator === '>' || operator === '>=') options.lowerBound = [value];
        else if (operator === '<' || operator === '<=') options.upperBound = [value];
      }
    }
    return new TableScanOperator(this.store, schema, options).collect();
  }

  /** @param {object} factor @param {object} context @param {Map<string, import('./shared.mjs').Relation>} ctes @param {object|null} [predicate=null] @returns {Promise<import('./shared.mjs').Relation>} */
  async _source(factor, context, ctes, predicate = null) {
    if (factor.type === 'SubqueryRef') {
      const relation = await this._executeSelect(factor.query, context.outer, ctes);
      const columns = relation.columns.filter((column) => !column.hidden).map((column) => ({ ...column, qualifier: factor.alias?.name ?? null, hidden: false }));
      return { columns, rows: relation.rows };
    }
    const name = tableName(factor.name);
    const shortName = factor.name.parts.at(-1).name;
    const cte = factor.name.parts.length === 1 ? ctes.get(nameKey(shortName)) : undefined;
    if (cte !== undefined) {
      return {
        columns: cte.columns.filter((column) => !column.hidden).map((column) => ({ ...column, qualifier: factor.alias?.name ?? shortName, hidden: false })),
        rows: cte.rows.map((row) => ({ ...row })),
      };
    }
    const schema = await this._requireSchema(name);
    return this._scanTable(schema, factor.alias?.name ?? shortName, predicate, context);
  }

  /** @param {object} withClause @param {object[]} outer @param {Map<string, import('./shared.mjs').Relation>} ctes @returns {Promise<void>} */
  async _with(withClause, outer, ctes) {
    const declared = new Set();
    for (const cte of withClause.ctes) {
      const key = nameKey(cte.name.name);
      if (declared.has(key)) throw new QueryExecutionError(`Duplicate CTE name: ${cte.name.name}`);
      declared.add(key);
      const columns = new Set();
      for (const column of cte.columns) {
        const columnKey = nameKey(column.name);
        if (columns.has(columnKey)) throw new QueryExecutionError(`CTE ${cte.name.name} contains duplicate column ${column.name}`);
        columns.add(columnKey);
      }
      let relation;
      if (withClause.recursive && cte.query.setOperations.length > 0) {
        const anchor = { ...cte.query, setOperations: [] };
        relation = await this._executeSelect(anchor, outer, ctes);
        let anchorPosition = 0;
        relation.columns = relation.columns.map((column) => {
          if (column.hidden) return column;
          const renamed = { ...column, name: cte.columns[anchorPosition]?.name ?? column.name, qualifier: cte.name.name };
          anchorPosition += 1;
          return renamed;
        });
        let delta = relation;
        const allRows = [...relation.rows];
        const seen = new Set(allRows.map((row) => stableKey(relation.columns.filter((column) => !column.hidden).map((column) => row[column.key]))));
        for (let iteration = 0; delta.rows.length > 0 && iteration < 10_000; iteration += 1) {
          ctes.set(key, delta);
          const operation = cte.query.setOperations[0];
          const next = await this._executeSelect(operation.query, outer, ctes);
          let nextPosition = 0;
          next.columns = next.columns.map((column) => {
            if (column.hidden) return column;
            const renamed = { ...column, name: cte.columns[nextPosition]?.name ?? column.name, qualifier: cte.name.name };
            nextPosition += 1;
            return renamed;
          });
          const publicColumns = next.columns.filter((column) => !column.hidden);
          const rows = operation.all
            ? next.rows
            : next.rows.filter((row) => !seen.has(stableKey(publicColumns.map((column) => row[column.key]))));
          for (const row of rows) {
            const rowKey = stableKey(publicColumns.map((column) => row[column.key]));
            seen.add(rowKey);
            allRows.push(row);
          }
          delta = { columns: next.columns, rows };
        }
        if (delta.rows.length > 0) throw new QueryExecutionError(`Recursive CTE ${cte.name.name} exceeded 10000 iterations`);
        relation = { columns: relation.columns, rows: allRows };
      } else relation = await this._executeSelect(cte.query, outer, ctes);
      if (cte.columns.length > 0 && cte.columns.length !== relation.columns.filter((column) => !column.hidden).length) {
        throw new QueryExecutionError(`CTE ${cte.name.name} declares the wrong number of columns`);
      }
      let position = 0;
      relation.columns = relation.columns.map((column) => {
        if (column.hidden) return column;
        const renamed = { ...column, name: cte.columns[position]?.name ?? column.name, qualifier: cte.name.name };
        position += 1;
        return renamed;
      });
      ctes.set(key, relation);
    }
  }

  /** @param {object} condition @param {import('./shared.mjs').ColumnDescriptor[]} left @param {import('./shared.mjs').ColumnDescriptor[]} right @returns {object[]} */
  _joinPairs(condition, left, right) {
    const pairs = [];
    for (const expression of this._conjuncts(condition)) {
      if (expression.type !== 'BinaryExpression' || expression.operator !== '=' || expression.left.type !== 'ColumnRef' || expression.right.type !== 'ColumnRef') continue;
      for (const [a, b] of [[expression.left, expression.right], [expression.right, expression.left]]) {
        const leftIndex = this._findColumn(a, left, false);
        const rightIndex = this._findColumn(b, right, false);
        if (leftIndex >= 0 && rightIndex >= 0) pairs.push({ left: left[leftIndex], right: right[rightIndex] });
      }
    }
    return pairs;
  }

  /** @param {object} ast @param {object[]} [outer=[]] @param {Map<string, import('./shared.mjs').Relation>} [ctes=new Map()] @returns {Promise<import('./shared.mjs').Relation>} */
  async _executeSelect(ast, outer = [], ctes = new Map()) {
    ctes = new Map(ctes);
    const context = { outer, ctes };
    if (ast.with !== null) await this._with(ast.with, outer, ctes);
    let relation = ast.from === null
      ? { columns: [], rows: [{}] }
      : await this._source(ast.from, context, ctes, ast.where);
    for (const join of ast.joins) {
      const right = await this._source(join.table, context, ctes);
      let condition = join.condition;
      if (join.using.length > 0) {
        for (const column of join.using) {
          const leftColumn = relation.columns.find((candidate) => nameKey(candidate.name) === nameKey(column.name));
          const rightColumn = right.columns.find((candidate) => nameKey(candidate.name) === nameKey(column.name));
          if (!leftColumn || !rightColumn) throw new QueryExecutionError(`Unknown USING column: ${column.name}`);
          leftColumn.using = true;
          rightColumn.using = true;
        }
      }
      const pairs = this._joinPairs(condition, relation.columns, right.columns);
      if (join.using.length > 0) {
        for (const column of join.using) {
          const leftColumn = relation.columns.find((candidate) => nameKey(candidate.name) === nameKey(column.name));
          const rightColumn = right.columns.find((candidate) => nameKey(candidate.name) === nameKey(column.name));
          pairs.push({ left: leftColumn, right: rightColumn });
        }
      }
      const left = relation;
      const joined = await new HashJoinOperator(left, right, {
        joinType: join.joinType,
        leftKey: (row) => pairs.map((pair) => row[pair.left.key]),
        rightKey: (row) => pairs.map((pair) => row[pair.right.key]),
        condition: async (row, columns) => {
          if (condition !== null && await this._evaluate(condition, row, columns, context) !== true) return false;
          return join.using.every((column) => {
            const leftColumn = left.columns.find((candidate) => nameKey(candidate.name) === nameKey(column.name));
            const rightColumn = right.columns.find((candidate) => nameKey(candidate.name) === nameKey(column.name));
            return !isNull(row[left.columns.indexOf(leftColumn) < 0 ? '' : `c${left.columns.indexOf(leftColumn)}`])
              && compareValues(row[`c${left.columns.indexOf(leftColumn)}`], row[`c${left.columns.length + right.columns.indexOf(rightColumn)}`]) === 0;
          });
        },
      }).collect();
      if (join.using.length > 0) {
        const usingNames = new Set(join.using.map((column) => nameKey(column.name)));
        joined.columns = joined.columns.filter((column, index) => index < left.columns.length || !usingNames.has(nameKey(column.name)));
        joined.rows = joined.rows.map((row) => Object.fromEntries(joined.columns.map((column, index) => [`c${index}`, row[column.key]])));
        joined.columns = joined.columns.map((column, index) => ({ ...column, key: `c${index}` }));
      }
      relation = joined;
    }
    if (ast.where !== null) {
      relation = await new FilterOperator(relation, (row, columns) => this._evaluate(ast.where, row, columns, context)).collect();
    }
    const selectExpressions = ast.columns.map((item) => item.expression);
    const aggregates = specialFunctions([...selectExpressions, ast.having, ...ast.orderBy.map((term) => term.expression)], false);
    if (ast.groupBy.length > 0 || aggregates.length > 0) relation = await this._aggregate(relation, ast.groupBy, aggregates, context);
    if (ast.having !== null) relation = await new FilterOperator(relation, (row, columns) => this._evaluate(ast.having, row, columns, context)).collect();
    const windows = specialFunctions([...selectExpressions, ...ast.orderBy.map((term) => term.expression)], true);
    if (windows.length > 0) relation = await new WindowOperator(relation, windows, (expression, row, columns) => this._evaluate(expression, row, columns, context)).collect();
    relation = await this._project(relation, ast.columns, ast.distinct, context);
    for (const operation of ast.setOperations) {
      const right = await this._executeSelect(operation.query, outer, ctes);
      relation = await new SetOpOperator(this._publicRelation(relation), this._publicRelation(right), operation).collect();
    }
    let limit = null;
    let offset = 0;
    if (ast.limit !== null) {
      limit = Number(await this._evaluate(ast.limit, {}, [], context));
      offset = ast.offset === null ? 0 : Number(await this._evaluate(ast.offset, {}, [], context));
      if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(offset) || offset < 0) throw new QueryExecutionError('LIMIT and OFFSET must be non-negative integers');
    }
    if (ast.orderBy.length > 0) {
      const orderBy = ast.orderBy.map((term) => ({
        ...term,
        expression: (row, columns) => this._evaluate(term.expression, row, columns, context),
      }));
      relation = limit !== null
        ? await new TopNOperator(relation, orderBy, limit, offset).collect()
        : await new SortOperator(relation, orderBy).collect();
    } else if (limit !== null) relation = { columns: relation.columns, rows: relation.rows.slice(offset, offset + limit) };
    return relation;
  }

  /** @param {import('./shared.mjs').Relation} relation @returns {import('./shared.mjs').Relation} */
  _publicRelation(relation) {
    const columns = relation.columns.filter((column) => !column.hidden);
    return { columns, rows: relation.rows };
  }

  /** @param {import('./shared.mjs').Relation} input @param {object[]} groupBy @param {object[]} aggregates @param {object} context @returns {Promise<import('./shared.mjs').Relation>} */
  async _aggregate(input, groupBy, aggregates, context) {
    const groups = new Map();
    const evaluate = (expression, row, columns) => this._evaluate(expression, row, columns, context);
    const makeAccumulators = () => aggregates.map((expression) => (
      new AggregateAccumulator(functionName(expression.name), Boolean(expression.distinct))
    ));
    for (const row of input.rows) {
      let key;
      if (groupBy.length === 0) {
        key = EMPTY_GROUP;
      } else if (groupBy.length === 1) {
        key = singleValueKey(await this._evaluate(groupBy[0], row, input.columns, context));
      } else {
        const values = [];
        for (const expression of groupBy) values.push(await this._evaluate(expression, row, input.columns, context));
        key = aggregateMapKey(values);
      }
      let group = groups.get(key);
      if (group === undefined) {
        group = { firstRow: row, accumulators: makeAccumulators() };
        groups.set(key, group);
      }
      for (let index = 0; index < aggregates.length; index += 1) {
        await foldAggregate(group.accumulators[index], aggregates[index], true, row, input.columns, evaluate);
      }
    }
    if (groups.size === 0 && groupBy.length === 0) {
      const nullRow = Object.fromEntries(input.columns.map((column) => [column.key, null]));
      groups.set(EMPTY_GROUP, { firstRow: nullRow, accumulators: makeAccumulators() });
    }
    const aggregateColumns = aggregates.map((expression, index) => ({
      name: functionName(expression.name), key: `a${index}`, hidden: true, expression,
    }));
    const columns = [...input.columns, ...aggregateColumns];
    const output = [];
    for (const group of groups.values()) {
      const row = { ...group.firstRow };
      for (let index = 0; index < aggregates.length; index += 1) {
        row[aggregateColumns[index].key] = group.accumulators[index].result();
      }
      output.push(row);
    }
    return { columns, rows: output };
  }

  /** @param {import('./shared.mjs').Relation} input @param {object[]} items @param {boolean} distinct @param {object} context @returns {Promise<import('./shared.mjs').Relation>} */
  async _project(input, items, distinct, context) {
    const expanded = [];
    for (const item of items) {
      if (item.expression.type !== 'Star') {
        expanded.push(item);
        continue;
      }
      const qualifier = item.expression.qualifier?.at(-1)?.name;
      const matches = input.columns.filter((column) => !column.hidden && (qualifier === undefined || nameKey(column.qualifier) === nameKey(qualifier)));
      if (matches.length === 0) throw new QueryExecutionError(`Cannot expand ${qualifier ? `${qualifier}.` : ''}*`);
      for (const column of matches) {
        expanded.push({
          type: 'SelectItem',
          expression: { type: 'ColumnRef', name: { type: 'QualifiedName', parts: [
            ...(column.qualifier ? [{ type: 'Identifier', name: column.qualifier }] : []),
            { type: 'Identifier', name: column.name },
          ] } },
          alias: { type: 'Identifier', name: column.name },
        });
      }
    }
    const publicColumns = expanded.map((item, index) => ({
      name: item.alias?.name ?? expressionName(item.expression),
      qualifier: null,
      key: `p${index}`,
      expression: item.expression,
      hidden: false,
    }));
    const sourceColumns = input.columns.map((column) => ({ ...column, hidden: true }));
    const columns = [...publicColumns, ...sourceColumns];
    const rows = [];
    for (const source of input.rows) {
      const row = { ...source };
      for (let index = 0; index < expanded.length; index += 1) row[`p${index}`] = await this._evaluate(expanded[index].expression, source, input.columns, context);
      rows.push(row);
    }
    const output = { columns, rows };
    if (distinct) output.rows = distinctRows(rows, publicColumns);
    return output;
  }
}
