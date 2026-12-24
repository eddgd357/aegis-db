// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { materializeRow } from '../column-batch.mjs';
import { distinctRows } from '../relations.mjs';
import { asOperator, VectorOperator } from './base.mjs';

export class FilterOperator extends VectorOperator {
  /** @param {any} input @param {(row: object, columns: import('../shared.mjs').ColumnDescriptor[]) => any} predicate */
  constructor(input, predicate) {
    super();
    this.input = asOperator(input);
    this.predicate = predicate;
    this.schema = this.input.schema;
    this._selection = null;
  }

  async next() {
    while (true) {
      const batch = await this.input.next();
      if (batch === null) return null;
      if (this._selection === null || this._selection.length < batch.size) {
        this._selection = new Uint32Array(batch.size);
      }
      let selectedCount = 0;
      const size = batch.size;
      const hasProtoColumn = batch.columnNames.includes('__proto__');
      for (let index = 0; index < size; index += 1) {
        if (await this.predicate(materializeRow(batch, index, hasProtoColumn), this.schema) === true) {
          this._selection[selectedCount] = index;
          selectedCount += 1;
        }
      }
      if (selectedCount === batch.size) return batch;
      if (selectedCount > 0) return batch.select(this._selection, selectedCount);
    }
  }

  async open() { await this.input.open(); this.opened = true; }
  async close() { await this.input.close(); this.opened = false; }
}

export class ProjectOperator extends VectorOperator {
  /** @param {any} input @param {Array<{ expression: Function, alias?: string, name?: string }>|Function} expressions @param {{ distinct?: boolean }} [options={}] */
  constructor(input, expressions, options = {}) {
    super();
    this.input = asOperator(input);
    this.items = typeof expressions === 'function'
      ? null
      : expressions.map((item, index) => ({ ...item, name: item.alias ?? item.name ?? `column${index + 1}` }));
    this.project = typeof expressions === 'function' ? expressions : null;
    this.distinct = Boolean(options.distinct);
    this.schema = this.items?.map((item, index) => ({ name: item.name, qualifier: null, key: `c${index}` })) ?? [];
  }

  async collect() {
    const input = await this.input.collect();
    const output = { columns: this.schema, rows: [] };
    for (const source of input.rows) {
      if (this.project !== null) {
        const projected = await this.project(source, input.columns);
        for (const row of projected.rows) output.rows.push(row);
        if (output.columns.length === 0) output.columns = projected.columns;
      } else {
        const row = {};
        for (let index = 0; index < this.items.length; index += 1) {
          row[`c${index}`] = await this.items[index].expression(source, input.columns);
        }
        output.rows.push(row);
      }
    }
    if (this.distinct) output.rows = distinctRows(output.rows, output.columns);
    return output;
  }
}

export class LimitOperator extends VectorOperator {
  /** @param {any} input @param {number} limit @param {number} [offset=0] */
  constructor(input, limit, offset = 0) {
    super();
    this.input = asOperator(input);
    this.limit = limit;
    this.offset = offset;
    this.schema = this.input.schema;
  }

  async collect() {
    const input = await this.input.collect();
    return { columns: input.columns, rows: input.rows.slice(this.offset, this.offset + this.limit) };
  }
}
