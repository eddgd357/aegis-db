// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { singleValueKey, stableRowKey } from './values.mjs';

/** @param {import('./shared.mjs').Relation} left @param {import('./shared.mjs').Relation} right @returns {import('./shared.mjs').Relation} */
export function concatenateSchemas(left, right) {
  const descriptors = [...left.columns, ...right.columns].map((column, index) => ({ ...column, key: `c${index}` }));
  return { columns: descriptors, rows: [] };
}

/** @param {import('./shared.mjs').Relation} left @param {import('./shared.mjs').Relation} right @returns {{ columns: import('./shared.mjs').ColumnDescriptor[], combine: (leftRow: object|null, rightRow: object|null) => object }} */
export function joinLayout(left, right) {
  const output = concatenateSchemas(left, right);
  const combine = (leftRow, rightRow) => {
    const row = {};
    let index = 0;
    for (const column of left.columns) row[`c${index++}`] = leftRow?.[column.key] ?? null;
    for (const column of right.columns) row[`c${index++}`] = rightRow?.[column.key] ?? null;
    return row;
  };
  return { columns: output.columns, combine };
}

/** @param {object[]} rows @param {import('./shared.mjs').ColumnDescriptor[]} columns @returns {object[]} */
export function distinctRows(rows, columns) {
  const seen = new Set();
  const output = [];
  const singleKey = columns.length === 1 ? columns[0].key : null;
  for (const row of rows) {
    const key = singleKey !== null
      ? singleValueKey(row[singleKey])
      : stableRowKey(row, columns);
    if (!seen.has(key)) {
      seen.add(key);
      output.push(row);
    }
  }
  return output;
}
