// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

import { Catalog, explainPlan, QueryOptimizer } from '../optimizer.mjs';
import { astToSql, parse } from '../sql-parser.mjs';
import { MutationExecutor } from './mutations.mjs';
import { BATCH_SIZE, batchSizeOption, nameKey, QueryExecutionError, SQL_PREFIX } from './shared.mjs';
import { prefixEnd, serializeStoreMutation } from './storage.mjs';

export class QueryExecutor extends MutationExecutor {
  /** @param {any} store @param {{ batchSize?: number, parameters?: any[] }} [options={}] */
  constructor(store, options = {}) {
    super();
    if (store === null || typeof store !== 'object') throw new TypeError('QueryExecutor requires an LSMStore');
    this.store = store;
    this.batchSize = batchSizeOption(options.batchSize ?? BATCH_SIZE);
    this.parameters = options.parameters ?? [];
    this._parameters = this.parameters;
    this._parameterCursor = 0;
    this._execution = new AsyncLocalStorage();
  }

  /** @param {string} sql @param {any[]|object} [parameters=[]] @returns {Promise<object>} */
  async execute(sql, parameters = this.parameters) {
    const statement = typeof sql === 'string' ? parse(sql) : sql;
    if (typeof sql !== 'string') astToSql(statement);
    const executeStatement = () => this._execution.run({ parameters, cursor: 0 }, async () => {
      switch (statement.type) {
        case 'CreateTable': return this._createTable(statement);
        case 'DropTable': return this._dropTable(statement);
        case 'Insert': return this._insert(statement);
        case 'Update': return this._update(statement);
        case 'Delete': return this._delete(statement);
        case 'Explain': return this._explain(statement);
        case 'Select': {
          const relation = await this._executeSelect(statement);
          return this._result(relation, 'SELECT');
        }
        default: throw new QueryExecutionError(`Unsupported SQL statement: ${statement?.type}`);
      }
    });
    return ['CreateTable', 'DropTable', 'Insert', 'Update', 'Delete'].includes(statement.type)
      ? serializeStoreMutation(this.store, executeStatement)
      : executeStatement();
  }

  query(sql, parameters = this.parameters) { return this.execute(sql, parameters); }
  executeSql(sql, parameters = this.parameters) { return this.execute(sql, parameters); }

  /** @param {import('./shared.mjs').Relation} relation @param {string} type @param {number} [affectedRows] @returns {object} */
  _result(relation, type, affectedRows = undefined) {
    const publicColumns = relation.columns.filter((column) => !column.hidden);
    const rows = relation.rows.map((row) => Object.fromEntries(publicColumns.map((column) => [column.name, row[column.key] ?? null])));
    return {
      type,
      command: type,
      columns: publicColumns.map((column) => column.name),
      rows,
      values: relation.rows.map((row) => publicColumns.map((column) => row[column.key] ?? null)),
      rowCount: rows.length,
      affectedRows: affectedRows ?? rows.length,
    };
  }

  /** @returns {Promise<object[]>} */
  async listTables() {
    const prefix = `${SQL_PREFIX}schema:`;
    const tables = [];
    for await (const [, value] of this.store.scan(prefix, prefixEnd(new TextEncoder().encode(prefix)))) {
      tables.push(JSON.parse(value.toString('utf8')));
    }
    return tables.sort((left, right) => left.name.localeCompare(right.name));
  }

  /** @param {string} table @param {string|string[]} columns @param {{ name?: string, unique?: boolean }} [options={}] @returns {Promise<object>} */
  createIndex(table, columns, options = {}) {
    return serializeStoreMutation(this.store, () => this._createIndex(table, columns, options));
  }

  /** @param {string} table @param {string} index @returns {Promise<boolean>} */
  dropIndex(table, index) {
    return serializeStoreMutation(this.store, () => this._dropIndex(table, index));
  }

  /** @param {object} statement @returns {Promise<object>} */
  async _explain(statement) {
    const started = performance.now();
    let analyzed = null;
    if (statement.analyze) {
      const parameters = this._execution.getStore()?.parameters ?? this._parameters;
      analyzed = await this.execute(statement.statement, parameters);
    }
    let plan;
    if (statement.statement.type === 'Select') {
      const catalog = new Catalog();
      for (const schema of await this.listTables()) {
        const relation = await this._scanTable(schema, schema.name);
        catalog.addTable({
          name: schema.name,
          rowCount: relation.rows.length,
          primaryKey: schema.primaryKey,
          indexes: schema.indexes,
          columns: schema.columns.map((column) => ({
            name: column.name,
            type: column.dataType.name,
            nullable: !column.notNull,
            values: relation.rows.map((row) => row[relation.columns.find((candidate) => nameKey(candidate.name) === nameKey(column.name)).key]),
          })),
        });
      }
      plan = explainPlan(new QueryOptimizer(catalog).optimize(statement.statement));
    } else plan = `${statement.statement.type} [physical=storage]`;
    if (statement.analyze) plan += `\nActual rows: ${analyzed.rowCount}; execution time: ${(performance.now() - started).toFixed(3)} ms`;
    return {
      type: 'EXPLAIN',
      command: 'EXPLAIN',
      columns: ['plan'],
      rows: plan.split('\n').map((line) => ({ plan: line })),
      values: plan.split('\n').map((line) => [line]),
      rowCount: plan.split('\n').length,
      affectedRows: 0,
      plan,
      analyzed,
    };
  }
}

/** @param {any} expression @param {any} row @param {import('./shared.mjs').ColumnDescriptor[]} columns @returns {any} */
export function evaluateExpression(expression, row = {}, columns = [], parameters = []) {
  astToSql(expression);
  const context = { outer: [], ctes: new Map(), parameters };
  const evaluator = Object.create(QueryExecutor.prototype);
  evaluator._parameters = parameters;
  evaluator._parameterCursor = 0;
  return evaluator._evaluate(expression, row, columns, context);
}
