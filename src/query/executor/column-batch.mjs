// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { isNull, QueryExecutionError } from './shared.mjs';

const MIN_BIGINT64 = -(1n << 63n);
const MAX_BIGINT64 = (1n << 63n) - 1n;

/**
 * @param {Record<string, any>} row
 * @param {string} name
 * @param {any} value
 * @param {boolean} hasProtoColumn
 */
function setRowColumn(row, name, value, hasProtoColumn) {
  if (hasProtoColumn && name === '__proto__') {
    Object.defineProperty(row, name, { value, enumerable: true, configurable: true, writable: true });
  } else {
    row[name] = value;
  }
}

/**
 * Materializes one row without intermediate entry arrays.
 *
 * @param {ColumnBatch} batch
 * @param {number} row
 * @param {boolean} [hasProtoColumn]
 * @returns {Record<string, any>}
 */
export function materializeRow(batch, row, hasProtoColumn = batch.columnNames.includes('__proto__')) {
  const source = batch.selection === null ? row : batch.selection[row];
  const record = {};
  const names = batch.columnNames;
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    const value = batch.nullMasks[name][source] ? null : batch.columns[name][source];
    setRowColumn(record, name, value, hasProtoColumn);
  }
  return record;
}

/**
 * A columnar batch. Null bits use one for NULL and zero for a present value.
 * Selection vectors contain source row indexes and never copy column storage.
 */
export class ColumnBatch {
  /**
   * @param {Record<string, ArrayLike<any>>|Array<Record<string, any>>} [columns={}]
   * @param {{ length?: number, selection?: ArrayLike<number>|null, nullMasks?: Record<string, ArrayLike<number>> }} [options={}]
   */
  constructor(columns = {}, options = {}) {
    if (Array.isArray(columns)) {
      const rows = columns;
      const names = [...new Set(rows.flatMap((row) => Object.keys(row)))];
      const built = Object.create(null);
      for (const name of names) built[name] = new Array(rows.length);
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        for (const name of names) built[name][index] = row[name] ?? null;
      }
      columns = built;
      if (options.length === undefined) options = { ...options, length: rows.length };
    }
    if (columns === null || typeof columns !== 'object') throw new TypeError('ColumnBatch columns must be an object or row array');
    this.columns = Object.create(null);
    this.nullMasks = Object.create(null);
    this.columnNames = Object.keys(columns);
    let inferredLength = options.length ?? null;
    for (const name of this.columnNames) {
      const input = columns[name];
      if (input === null || input === undefined || typeof input.length !== 'number') throw new TypeError(`Column ${name} must be array-like`);
      const length = input.length;
      inferredLength ??= length;
      if (length !== inferredLength) throw new RangeError('Every column must have the batch length');
      const suppliedMask = options.nullMasks?.[name];
      if (ArrayBuffer.isView(input) && !(input instanceof DataView)) {
        this.columns[name] = input;
        this.nullMasks[name] = suppliedMask === undefined
          ? new Uint8Array(length)
          : suppliedMask instanceof Uint8Array ? suppliedMask : Uint8Array.from(suppliedMask);
      } else {
        let allNumbers = true;
        let allBigInts = true;
        let bigIntsFit64 = true;
        for (let index = 0; index < length; index += 1) {
          const value = input[index];
          if (isNull(value)) continue;
          if (typeof value === 'number') allBigInts = false;
          else if (typeof value === 'bigint') {
            allNumbers = false;
            if (value < MIN_BIGINT64 || value > MAX_BIGINT64) bigIntsFit64 = false;
          } else {
            allNumbers = false;
            allBigInts = false;
            break;
          }
        }
        const typedBigInts = allBigInts && bigIntsFit64;
        const column = allNumbers ? new Float64Array(length)
          : typedBigInts ? new BigInt64Array(length)
            : new Array(length);
        const mask = suppliedMask === undefined ? new Uint8Array(length) : null;
        for (let index = 0; index < length; index += 1) {
          const value = input[index];
          const nullValue = isNull(value);
          if (mask !== null) mask[index] = nullValue ? 1 : 0;
          column[index] = nullValue ? (allNumbers ? 0 : typedBigInts ? 0n : value) : value;
        }
        this.columns[name] = column;
        this.nullMasks[name] = mask ?? (suppliedMask instanceof Uint8Array ? suppliedMask : Uint8Array.from(suppliedMask));
      }
      if (this.nullMasks[name].length !== inferredLength) throw new RangeError(`Null mask for ${name} has the wrong length`);
    }
    this.length = inferredLength ?? 0;
    if (!Number.isSafeInteger(this.length) || this.length < 0 || this.length > 0xffff_ffff) {
      throw new RangeError('Batch length must be a non-negative uint32-sized integer');
    }
    this.selection = null;
    if (options.selection !== null && options.selection !== undefined) {
      const input = options.selection;
      if (input === null || typeof input.length !== 'number' || !Number.isSafeInteger(input.length) || input.length < 0) {
        throw new TypeError('Selection vector must be array-like');
      }
      this.selection = new Uint32Array(input.length);
      for (let row = 0; row < input.length; row += 1) {
        const index = input[row];
        if (!Number.isSafeInteger(index) || index < 0 || index >= this.length) {
          throw new RangeError('Selection vector index is outside the batch');
        }
        this.selection[row] = index;
      }
    }
  }

  /** @returns {number} */
  get size() { return this.selection?.length ?? this.length; }
  /** @returns {number} */
  get rowCount() { return this.size; }

  /** @param {string} name @returns {ArrayLike<any>} */
  getColumn(name) {
    if (!Object.hasOwn(this.columns, name)) throw new QueryExecutionError(`Unknown batch column: ${name}`);
    return this.columns[name];
  }

  /** @param {number} row @returns {number} */
  sourceIndex(row) {
    if (!Number.isInteger(row) || row < 0 || row >= this.size) throw new RangeError('Batch row index is outside the selection');
    return this.selection?.[row] ?? row;
  }

  /** @param {number} row @param {string} name @returns {any} */
  getValue(row, name) {
    const index = this.sourceIndex(row);
    return this.nullMasks[name][index] ? null : this.columns[name][index];
  }

  /** @param {number} row @param {string} name @returns {boolean} */
  isNull(row, name) {
    return Boolean(this.nullMasks[name][this.sourceIndex(row)]);
  }

  /** @param {ArrayLike<number>} indexes @param {number} [count=indexes.length] @returns {ColumnBatch} */
  select(indexes, count = indexes.length) {
    if (!Number.isSafeInteger(count) || count < 0 || count > indexes.length) {
      throw new RangeError('Selection count must fit within the supplied indexes');
    }
    const selection = new Uint32Array(count);
    for (let row = 0; row < count; row += 1) selection[row] = this.sourceIndex(indexes[row]);
    const selected = Object.create(ColumnBatch.prototype);
    selected.columns = this.columns;
    selected.nullMasks = this.nullMasks;
    selected.columnNames = this.columnNames;
    selected.length = this.length;
    selected.selection = selection;
    return selected;
  }

  /** @returns {Array<Record<string, any>>} */
  toRows() {
    const count = this.size;
    const rows = new Array(count);
    const hasProtoColumn = this.columnNames.includes('__proto__');
    for (let row = 0; row < count; row += 1) {
      rows[row] = materializeRow(this, row, hasProtoColumn);
    }
    return rows;
  }

  /** @param {Array<Record<string, any>>} rows @param {string[]} [columns=[]] @param {object} [options={}] @returns {ColumnBatch} */
  static fromRows(rows, columns = undefined, options = {}) {
    if (columns === undefined) return new ColumnBatch(rows, options);
    const built = Object.create(null);
    for (const name of columns) built[name] = new Array(rows.length);
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      for (const name of columns) built[name][index] = row[name] ?? null;
    }
    return new ColumnBatch(built, { length: rows.length, ...options });
  }
}
