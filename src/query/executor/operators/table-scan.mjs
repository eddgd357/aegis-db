// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { ColumnBatch } from '../column-batch.mjs';
import { BATCH_SIZE, batchSizeOption, nameKey, QueryExecutionError } from '../shared.mjs';
import { encodeKey, parseSchema, prefixEnd, rowPrefix, schemaKey } from '../storage.mjs';
import { VectorOperator } from './base.mjs';

export class TableScanOperator extends VectorOperator {
  /**
   * @param {any} store
   * @param {object|string} table
   * @param {{ alias?: string, predicate?: Function|null, startKey?: any, endKey?: any, lowerBound?: any[], upperBound?: any[], batchSize?: number }} [options={}]
   */
  constructor(store, table, options = {}) {
    super();
    this.store = store;
    this.table = typeof table === 'string' ? null : table;
    this.tableName = typeof table === 'string' ? table : table.name;
    this.key = nameKey(this.tableName);
    this.alias = options.alias ?? this.tableName.split('.').at(-1);
    this.predicate = options.predicate ?? null;
    this.options = options;
    this.batchSize = batchSizeOption(options.batchSize ?? BATCH_SIZE);
    if (this.table !== null) this._setSchema(this.table);
  }

  _setSchema(table) {
    this.schema = table.columns.map((column, index) => ({
      name: column.name,
      qualifier: this.alias,
      source: table.name,
      type: column.dataType?.name ?? column.type ?? 'UNKNOWN',
      key: `c${index}`,
    }));
  }

  async _metadata() {
    if (this.table !== null) return this.table;
    const value = await this.store.get(schemaKey(this.key));
    if (value === null) throw new QueryExecutionError(`Unknown table: ${this.tableName}`);
    this.table = parseSchema(value);
    this._setSchema(this.table);
    return this.table;
  }

  async open() {
    this.relation = await this.collect();
    this.offset = 0;
    this.opened = true;
  }

  async next() {
    if (this.offset >= this.relation.rows.length) return null;
    const rows = this.relation.rows.slice(this.offset, this.offset + this.batchSize);
    this.offset += rows.length;
    return ColumnBatch.fromRows(rows, this.schema.map((column) => column.key));
  }

  async collect() {
    const table = await this._metadata();
    const prefix = rowPrefix(this.key);
    let start = this.options.startKey ?? prefix;
    let end = this.options.endKey ?? prefixEnd(new TextEncoder().encode(prefix));
    if (this.options.lowerBound) start = Buffer.concat([Buffer.from(prefix), encodeKey(this.options.lowerBound)]);
    if (this.options.upperBound) end = Buffer.concat([Buffer.from(prefix), encodeKey(this.options.upperBound)]);
    const rows = [];
    const columnKeys = table.columns.map((_, index) => `c${index}`);
    for await (const [, value] of this.store.scan(start, end, {
      inclusiveStart: true,
      inclusiveEnd: Boolean(this.options.upperBound),
    })) {
      const stored = JSON.parse(value.toString('utf8'));
      const row = {};
      for (let index = 0; index < columnKeys.length; index += 1) {
        row[columnKeys[index]] = stored.values[index];
      }
      if (this.predicate === null || await this.predicate(row, this.schema)) rows.push(row);
    }
    return { columns: this.schema, rows };
  }
}
