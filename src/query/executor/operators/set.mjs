// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { distinctRows } from '../relations.mjs';
import { QueryExecutionError } from '../shared.mjs';
import { singleValueKey, stableRowKey } from '../values.mjs';
import { asOperator, VectorOperator } from './base.mjs';

export class SetOpOperator extends VectorOperator {
  /** @param {any} left @param {any} right @param {{ operator?: string, all?: boolean }} [options={}] */
  constructor(left, right, options = {}) {
    super();
    this.left = asOperator(left);
    this.right = asOperator(right);
    this.operator = String(options.operator ?? 'UNION').toUpperCase();
    this.all = Boolean(options.all);
    this.schema = this.left.schema;
  }

  async collect() {
    const left = await this.left.collect();
    const right = await this.right.collect();
    if (left.columns.length !== right.columns.length) throw new QueryExecutionError(`${this.operator} inputs must have the same number of columns`);
    const columns = left.columns.map((column, index) => ({ ...column, key: `c${index}` }));
    const convert = (relation) => relation.rows.map((source) => Object.fromEntries(columns.map((column, index) => [column.key, source[relation.columns[index].key]])));
    const leftRows = convert(left);
    const rightRows = convert(right);
    let rows;
    if (this.operator === 'UNION') rows = this.all ? [...leftRows, ...rightRows] : distinctRows([...leftRows, ...rightRows], columns);
    else {
      const rightKeys = new Set();
      for (const row of rightRows) rightKeys.add(stableRowKey(row, columns));
      if (this.operator !== 'INTERSECT' && this.operator !== 'EXCEPT') {
        throw new QueryExecutionError(`Unsupported set operator: ${this.operator}`);
      }
      const intersect = this.operator === 'INTERSECT';
      const singleKey = columns.length === 1 ? columns[0].key : null;
      const seen = new Set();
      rows = [];
      for (const row of leftRows) {
        const rowKey = stableRowKey(row, columns);
        if (rightKeys.has(rowKey) !== intersect) continue;
        const distinctKey = singleKey === null ? rowKey : singleValueKey(row[singleKey]);
        if (seen.has(distinctKey)) continue;
        seen.add(distinctKey);
        rows.push(row);
      }
    }
    return { columns, rows };
  }
}
