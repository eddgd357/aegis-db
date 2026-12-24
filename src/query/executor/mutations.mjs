// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { SelectExecutor } from './select.mjs';
import { isNull, nameKey, QueryExecutionError, SQL_PREFIX, tableName } from './shared.mjs';
import { encodeKey, indexPrefix, parseSchema, prefixEnd, rowPrefix, schemaKey, serializeSchema } from './storage.mjs';
import { coerceType, stableKey } from './values.mjs';

export class MutationExecutor extends SelectExecutor {
  /** @param {string} name @returns {Promise<object|null>} */
  async _schema(name) {
    const bytes = await this.store.get(schemaKey(nameKey(name)));
    return bytes === null ? null : parseSchema(bytes);
  }

  /** @param {string} name @returns {Promise<object>} */
  async _requireSchema(name) {
    const schema = await this._schema(name);
    if (schema === null) throw new QueryExecutionError(`Unknown table: ${name}`);
    return schema;
  }

  /** @param {object} statement @returns {Promise<object>} */
  async _createTable(statement) {
    const name = tableName(statement.table);
    const key = nameKey(name);
    if (await this._schema(name) !== null) {
      if (statement.ifNotExists) return this._result({ columns: [], rows: [] }, 'CREATE TABLE', 0);
      throw new QueryExecutionError(`Table already exists: ${name}`);
    }
    if (statement.columns.length === 0) throw new QueryExecutionError('A table must contain at least one column');
    const names = new Set();
    const primaryKey = [];
    for (const column of statement.columns) {
      const columnKey = nameKey(column.name.name);
      if (names.has(columnKey)) throw new QueryExecutionError(`Duplicate column: ${column.name.name}`);
      names.add(columnKey);
      if (column.primaryKey) primaryKey.push(column.name.name);
    }
    if (primaryKey.length > 1) throw new QueryExecutionError('Composite primary keys are not supported by column constraints');
    const schema = {
      version: 1,
      name,
      key,
      columns: statement.columns.map((column) => ({
        name: column.name.name,
        dataType: column.dataType,
        notNull: column.notNull || column.primaryKey,
        primaryKey: column.primaryKey,
        default: column.default,
      })),
      primaryKey,
      indexes: [],
      createdAt: new Date().toISOString(),
    };
    await this.store.put(schemaKey(key), serializeSchema(schema));
    return this._result({ columns: [], rows: [] }, 'CREATE TABLE', 0);
  }

  /** @param {object} statement @returns {Promise<object>} */
  async _dropTable(statement) {
    const name = tableName(statement.table);
    const schema = await this._schema(name);
    if (schema === null) {
      if (statement.ifExists) return this._result({ columns: [], rows: [] }, 'DROP TABLE', 0);
      throw new QueryExecutionError(`Unknown table: ${name}`);
    }
    const prefix = `${SQL_PREFIX}table:${encodeURIComponent(schema.key)}:`;
    const operations = [{ type: 'delete', key: schemaKey(schema.key) }];
    for await (const [key] of this.store.scan(prefix, prefixEnd(new TextEncoder().encode(prefix)))) {
      operations.push({ type: 'delete', key });
    }
    await this.store.writeBatch(operations);
    return this._result({ columns: [], rows: [] }, 'DROP TABLE', 0);
  }

  /** @param {object} schema @param {any[]} values @returns {string} */
  _rowKey(schema, values) {
    if (schema.primaryKey.length === 0) throw new QueryExecutionError(`Table ${schema.name} requires a primary key for row storage`);
    const suffix = encodeKey(schema.primaryKey.map((column) => values[schema.columns.findIndex((candidate) => nameKey(candidate.name) === nameKey(column))]));
    return Buffer.concat([Buffer.from(rowPrefix(schema.key)), suffix]);
  }

  /** @param {object} schema @param {any[]} values @param {any[]|null} [oldValues=null] @returns {object[]} */
  _rowOperations(schema, values, oldValues = null) {
    const operations = [];
    if (oldValues !== null) {
      const oldKey = this._rowKey(schema, oldValues);
      if (!oldKey.equals(this._rowKey(schema, values))) operations.push({ type: 'delete', key: oldKey });
      for (const index of schema.indexes) {
        const oldSuffix = this._indexSuffix(schema, index, oldValues);
        operations.push({ type: 'delete', key: Buffer.concat([Buffer.from(indexPrefix(schema.key, index.name)), oldSuffix]) });
      }
    }
    operations.push({ type: 'put', key: this._rowKey(schema, values), value: JSON.stringify({ values }) });
    for (const index of schema.indexes) {
      const suffix = this._indexSuffix(schema, index, values);
      const key = Buffer.concat([Buffer.from(indexPrefix(schema.key, index.name)), suffix]);
      operations.push({ type: 'put', key, value: this._rowKey(schema, values).subarray(Buffer.byteLength(rowPrefix(schema.key))) });
    }
    return operations;
  }

  /** @param {object} schema @param {object} index @param {any[]} values @returns {string} */
  _indexSuffix(schema, index, values) {
    const columns = index.columns.map((name) => values[schema.columns.findIndex((column) => nameKey(column.name) === nameKey(name))]);
    const primary = schema.primaryKey.map((name) => values[schema.columns.findIndex((column) => nameKey(column.name) === nameKey(name))]);
    return Buffer.concat([encodeKey(columns), encodeKey(primary)]);
  }

  /** @param {object} schema @param {any[]} values @param {string|null} [ignoreRowKey=null] */
  async _validateRow(schema, values, ignoreRowKey = null) {
    for (let index = 0; index < schema.columns.length; index += 1) {
      const column = schema.columns[index];
      if (column.notNull && isNull(values[index])) throw new QueryExecutionError(`NOT NULL constraint failed: ${schema.name}.${column.name}`);
    }
    const key = this._rowKey(schema, values);
    if ((ignoreRowKey === null || !key.equals(ignoreRowKey)) && await this.store.get(key) !== null) throw new QueryExecutionError(`Duplicate primary key in ${schema.name}`);
    for (const index of schema.indexes.filter((candidate) => candidate.unique)) {
      const prefix = Buffer.concat([Buffer.from(indexPrefix(schema.key, index.name)), encodeKey(index.columns.map((name) => values[schema.columns.findIndex((column) => nameKey(column.name) === nameKey(name))]))]);
      for await (const [existingKey] of this.store.scan(prefix, prefixEnd(prefix), { limit: 1 })) {
        const suffix = await this.store.get(existingKey);
        const existingRowKey = suffix === null ? null : Buffer.concat([Buffer.from(rowPrefix(schema.key)), suffix]);
        if (ignoreRowKey === null || existingRowKey === null || !existingRowKey.equals(ignoreRowKey)) throw new QueryExecutionError(`Unique index constraint failed: ${index.name}`);
      }
    }
  }

  /** @param {object} statement @returns {Promise<object>} */
  async _insert(statement) {
    const name = tableName(statement.table);
    const schema = await this._requireSchema(name);
    if (schema.primaryKey.length === 0) throw new QueryExecutionError(`INSERT requires a primary key on ${name}`);
    const selected = statement.columns.length === 0
      ? schema.columns.map((column) => column.name)
      : statement.columns.map((column) => column.name);
    if (new Set(selected.map(nameKey)).size !== selected.length) throw new QueryExecutionError('INSERT column list contains duplicates');
    for (const column of selected) {
      if (!schema.columns.some((candidate) => nameKey(candidate.name) === nameKey(column))) throw new QueryExecutionError(`Unknown column: ${column}`);
    }
    const operations = [];
    const pendingKeys = new Set();
    const pendingUniqueKeys = new Set();
    const context = { outer: [], ctes: new Map() };
    for (const input of statement.values) {
      if (input.length !== selected.length) throw new QueryExecutionError('INSERT has a different number of columns and values');
      const values = [];
      for (const column of schema.columns) {
        const position = selected.findIndex((candidate) => nameKey(candidate) === nameKey(column.name));
        const expression = position < 0 ? column.default : input[position];
        const value = expression === null || expression === undefined ? null : await this._evaluate(expression, {}, [], context);
        values.push(coerceType(value, column.dataType));
      }
      await this._validateRow(schema, values);
      const key = this._rowKey(schema, values);
      if (pendingKeys.has(key.toString('hex'))) throw new QueryExecutionError(`Duplicate primary key in multi-row INSERT: ${name}`);
      pendingKeys.add(key.toString('hex'));
      for (const index of schema.indexes.filter((candidate) => candidate.unique)) {
        const indexedValues = index.columns.map((column) => values[schema.columns.findIndex((candidate) => nameKey(candidate.name) === nameKey(column))]);
        const uniqueKey = `${nameKey(index.name)}:${stableKey(indexedValues)}`;
        if (pendingUniqueKeys.has(uniqueKey)) throw new QueryExecutionError(`Unique index constraint failed: ${index.name}`);
        pendingUniqueKeys.add(uniqueKey);
      }
      operations.push(...this._rowOperations(schema, values));
    }
    await this.store.writeBatch(operations);
    return this._result({ columns: [], rows: [] }, 'INSERT', statement.values.length);
  }

  /** @param {object} statement @returns {Promise<object>} */
  async _update(statement) {
    const name = tableName(statement.table);
    const schema = await this._requireSchema(name);
    const relation = await this._scanTable(schema, schema.name.split('.').at(-1));
    const operations = [];
    const pendingKeys = new Set();
    const pendingUniqueKeys = new Set();
    const context = { outer: [], ctes: new Map() };
    let affected = 0;
    for (const row of relation.rows) {
      if (statement.where !== null && await this._evaluate(statement.where, row, relation.columns, context) !== true) continue;
      const values = schema.columns.map((_, index) => row[`c${index}`]);
      for (const assignment of statement.assignments) {
        const columnName = assignment.column.parts.at(-1).name;
        const index = schema.columns.findIndex((column) => nameKey(column.name) === nameKey(columnName));
        if (index < 0) throw new QueryExecutionError(`Unknown column: ${columnName}`);
        values[index] = coerceType(await this._evaluate(assignment.value, row, relation.columns, context), schema.columns[index].dataType);
      }
      const oldKey = this._rowKey(schema, schema.columns.map((_, index) => row[`c${index}`]));
      await this._validateRow(schema, values, oldKey);
      const newKey = this._rowKey(schema, values).toString('hex');
      if (pendingKeys.has(newKey)) throw new QueryExecutionError(`Duplicate primary key in multi-row UPDATE: ${name}`);
      pendingKeys.add(newKey);
      for (const index of schema.indexes.filter((candidate) => candidate.unique)) {
        const indexedValues = index.columns.map((column) => values[schema.columns.findIndex((candidate) => nameKey(candidate.name) === nameKey(column))]);
        const uniqueKey = `${nameKey(index.name)}:${stableKey(indexedValues)}`;
        if (pendingUniqueKeys.has(uniqueKey)) throw new QueryExecutionError(`Unique index constraint failed: ${index.name}`);
        pendingUniqueKeys.add(uniqueKey);
      }
      operations.push(...this._rowOperations(schema, values, schema.columns.map((_, index) => row[`c${index}`])));
      affected += 1;
    }
    await this.store.writeBatch(operations);
    return this._result({ columns: [], rows: [] }, 'UPDATE', affected);
  }

  /** @param {object} statement @returns {Promise<object>} */
  async _delete(statement) {
    const name = tableName(statement.table);
    const schema = await this._requireSchema(name);
    const relation = await this._scanTable(schema, schema.name.split('.').at(-1));
    const operations = [];
    const context = { outer: [], ctes: new Map() };
    let affected = 0;
    for (const row of relation.rows) {
      if (statement.where !== null && await this._evaluate(statement.where, row, relation.columns, context) !== true) continue;
      const values = schema.columns.map((_, index) => row[`c${index}`]);
      operations.push({ type: 'delete', key: this._rowKey(schema, values) });
      for (const index of schema.indexes) operations.push({ type: 'delete', key: Buffer.concat([Buffer.from(indexPrefix(schema.key, index.name)), this._indexSuffix(schema, index, values)]) });
      affected += 1;
    }
    await this.store.writeBatch(operations);
    return this._result({ columns: [], rows: [] }, 'DELETE', affected);
  }

  /** @param {string} table @param {string|string[]} columns @param {{ name?: string, unique?: boolean }} [options={}] @returns {Promise<object>} */
  async _createIndex(table, columns, options = {}) {
    const schema = await this._requireSchema(table);
    const names = Array.isArray(columns) ? columns : [columns];
    if (names.length === 0) throw new QueryExecutionError('An index requires at least one column');
    for (const name of names) {
      if (!schema.columns.some((column) => nameKey(column.name) === nameKey(name))) throw new QueryExecutionError(`Unknown indexed column: ${name}`);
    }
    const index = {
      name: options.name ?? `${schema.key}_${names.map(nameKey).join('_')}_idx`,
      columns: schema.columns.filter((column) => names.some((name) => nameKey(name) === nameKey(column.name))).map((column) => column.name),
      unique: Boolean(options.unique),
    };
    if (schema.indexes.some((candidate) => nameKey(candidate.name) === nameKey(index.name))) throw new QueryExecutionError(`Index already exists: ${index.name}`);
    const next = { ...schema, indexes: [...schema.indexes, index] };
    const operations = [{ type: 'put', key: schemaKey(schema.key), value: serializeSchema(next) }];
    const relation = await this._scanTable(schema, schema.name);
    for (const row of relation.rows) {
      const values = schema.columns.map((_, position) => row[`c${position}`]);
      operations.push({ type: 'put', key: Buffer.concat([Buffer.from(indexPrefix(schema.key, index.name)), this._indexSuffix(schema, index, values)]), value: this._rowKey(schema, values).subarray(Buffer.byteLength(rowPrefix(schema.key))) });
    }
    if (index.unique) {
      const seen = new Set();
      for (const row of relation.rows) {
        const values = schema.columns.map((_, position) => row[`c${position}`]);
        const key = stableKey(index.columns.map((name) => values[schema.columns.findIndex((column) => nameKey(column.name) === nameKey(name))]));
        if (seen.has(key)) throw new QueryExecutionError(`Cannot create unique index ${index.name}: duplicate values exist`);
        seen.add(key);
      }
    }
    await this.store.writeBatch(operations);
    return index;
  }

  /** @param {string} table @param {string} index @returns {Promise<boolean>} */
  async _dropIndex(table, index) {
    const schema = await this._requireSchema(table);
    if (!schema.indexes.some((candidate) => nameKey(candidate.name) === nameKey(index))) return false;
    const next = { ...schema, indexes: schema.indexes.filter((candidate) => nameKey(candidate.name) !== nameKey(index)) };
    const prefix = indexPrefix(schema.key, index);
    const operations = [{ type: 'put', key: schemaKey(schema.key), value: serializeSchema(next) }];
    for await (const [key] of this.store.scan(prefix, prefixEnd(new TextEncoder().encode(prefix)))) operations.push({ type: 'delete', key });
    await this.store.writeBatch(operations);
    return true;
  }
}
