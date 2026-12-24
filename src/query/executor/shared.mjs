// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
export const BATCH_SIZE = 1024;
export const SQL_PREFIX = '\u0000aegis:sql:v1:';
export const AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max']);
export const WINDOW_FUNCTIONS = new Set(['row_number', 'rank', 'dense_rank', 'sum', 'avg', 'count', 'min', 'max', 'lag', 'lead']);
export const COMPARISONS = new Set(['=', '!=', '<>', '<', '<=', '>', '>=']);

export class QueryExecutionError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options={}] */
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'QueryExecutionError';
  }
}

/** @param {unknown} value @returns {number} */
export function batchSizeOption(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('batchSize must be a positive safe integer');
  return value;
}

/** @param {unknown} value @returns {string} */
export function nameKey(value) {
  return String(value).toLocaleLowerCase('en-US');
}

/** @param {unknown} value @returns {string} */
export function tableName(value) {
  if (typeof value === 'string') return value;
  return value.parts.map((part) => part.name).join('.');
}

/** @param {unknown} value @returns {string} */
export function functionName(value) {
  return nameKey(value.parts.at(-1).name);
}

/** @param {unknown} value @returns {boolean} */
export function isNull(value) {
  return value === null || value === undefined;
}

/** @typedef {{ name: string, qualifier?: string|null, source?: string|null, key?: string, hidden?: boolean }} ColumnDescriptor */
/** @typedef {{ columns: ColumnDescriptor[], rows: Array<Record<string, any>> }} Relation */
