import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

import {
  Catalog,
  QueryOptimizer,
  explainPlan,
} from './optimizer.mjs';
import { astToSql, parse } from './sql-parser.mjs';

export const BATCH_SIZE = 1024;
const SQL_PREFIX = '\u0000aegis:sql:v1:';
const AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max']);
const WINDOW_FUNCTIONS = new Set(['row_number', 'rank', 'dense_rank', 'sum', 'avg', 'count', 'lag', 'lead']);
const COMPARISONS = new Set(['=', '!=', '<>', '<', '<=', '>', '>=']);
const STORE_MUTATIONS = new WeakMap();

/** @param {object} store @param {() => Promise<any>} operation @returns {Promise<any>} */
function serializeStoreMutation(store, operation) {
  const previous = STORE_MUTATIONS.get(store) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(operation);
  const tail = result.catch(() => undefined);
  STORE_MUTATIONS.set(store, tail);
  void tail.then(() => {
    if (STORE_MUTATIONS.get(store) === tail) STORE_MUTATIONS.delete(store);
  });
  return result;
}

/** @typedef {{ name: string, qualifier?: string|null, source?: string|null, key?: string, hidden?: boolean }} ColumnDescriptor */
/** @typedef {{ columns: ColumnDescriptor[], rows: Array<Record<string, any>> }} Relation */

export class QueryExecutionError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options={}] */
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'QueryExecutionError';
  }
}

/** @param {unknown} value @returns {number} */
function batchSizeOption(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('batchSize must be a positive safe integer');
  return value;
}

/** @param {unknown} value @returns {string} */
function nameKey(value) {
  return String(value).toLocaleLowerCase('en-US');
}

/** @param {unknown} value @returns {string} */
function tableName(value) {
  if (typeof value === 'string') return value;
  return value.parts.map((part) => part.name).join('.');
}

/** Maximum nesting depth for values materialized into result keys or stored rows. */
const MAX_VALUE_NESTING = 200;

/**
 * Renders a value for an error message without tripping over types that
 * JSON.stringify cannot encode (bigint, undefined, symbol).
 * @param {unknown} value @returns {string}
 */
function describeValue(value) {
  if (typeof value === 'bigint') return `${value}n`;
  try {
    return JSON.stringify(value, (_key, nested) => typeof nested === 'bigint' ? `${nested}n` : nested) ?? String(value);
  } catch {
    return '[unserializable value]';
  }
}

/**
 * Applies a SQL arithmetic operator. When either operand is a bigint the other
 * operand must be integral and the operation uses exact BigInt arithmetic;
 * bigint division and modulo truncate toward zero, matching integer semantics.
 * @param {string} operator
 * @param {any} left
 * @param {any} right
 * @returns {any}
 */
function arithmetic(operator, left, right) {
  if (typeof left !== 'bigint' && typeof right !== 'bigint') {
    switch (operator) {
      case '+': return left + right;
      case '-': return left - right;
      case '*': return left * right;
      case '/': return right === 0 ? null : left / right;
      case '%': return right === 0 ? null : left % right;
      default: throw new QueryExecutionError(`Unsupported binary operator: ${operator}`);
    }
  }
  const toBigInt = (value) => {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
    throw new QueryExecutionError(`Cannot apply ${operator} to a bigint and a non-integer value`);
  };
  const a = toBigInt(left);
  const b = toBigInt(right);
  switch (operator) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': return b === 0n ? null : a / b;
    case '%': return b === 0n ? null : a % b;
    default: throw new QueryExecutionError(`Unsupported binary operator: ${operator}`);
  }
}

/**
 * Validates that a value can round-trip through row JSON serialization.
 * Rejects cycles, excessive nesting, non-finite numbers, bigint, invalid dates,
 * sparse arrays, functions, and non-plain containers with a QueryExecutionError
 * instead of a raw JSON.stringify failure.
 * @param {any} value @param {string} [path] @param {Set<object>} [seen] @param {number} [depth]
 * @returns {any} the validated value
 */
function assertStorableJson(value, path = 'value', seen = new Set(), depth = 0) {
  if (depth > MAX_VALUE_NESTING) {
    throw new QueryExecutionError(`${path} exceeds maximum nesting depth of ${MAX_VALUE_NESTING}`);
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new QueryExecutionError(`${path} must contain only finite numbers`);
    return value;
  }
  if (typeof value === 'bigint') {
    throw new QueryExecutionError(`${path} must be JSON-serializable; cast the bigint to store it`);
  }
  if (typeof value !== 'object') throw new QueryExecutionError(`${path} must be JSON-serializable`);
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new QueryExecutionError(`${path} must contain only valid dates`);
    return value;
  }
  if (seen.has(value)) throw new QueryExecutionError(`${path} must not contain cycles`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) throw new QueryExecutionError(`${path} must not contain sparse arrays`);
      assertStorableJson(value[index], `${path}[${index}]`, seen, depth + 1);
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new QueryExecutionError(`${path} must contain only plain objects and arrays`);
    }
    for (const [key, child] of Object.entries(value)) {
      assertStorableJson(child, `${path}.${key}`, seen, depth + 1);
    }
  }
  seen.delete(value);
  return value;
}

/** @param {unknown} value @returns {string} */
function functionName(value) {
  return nameKey(value.parts.at(-1).name);
}

/** @param {unknown} value @returns {boolean} */
function isNull(value) {
  return value === null || value === undefined;
}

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
function materializeRow(batch, row, hasProtoColumn = batch.columnNames.includes('__proto__')) {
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
        for (let index = 0; index < length; index += 1) {
          const value = input[index];
          if (isNull(value)) continue;
          if (typeof value === 'number') allBigInts = false;
          else if (typeof value === 'bigint') allNumbers = false;
          else {
            allNumbers = false;
            allBigInts = false;
            break;
          }
        }
        const column = allNumbers ? new Float64Array(length)
          : allBigInts ? new BigInt64Array(length)
            : new Array(length);
        const mask = suppliedMask === undefined ? new Uint8Array(length) : null;
        for (let index = 0; index < length; index += 1) {
          const value = input[index];
          const nullValue = isNull(value);
          if (mask !== null) mask[index] = nullValue ? 1 : 0;
          column[index] = nullValue ? (allNumbers ? 0 : allBigInts ? 0n : value) : value;
        }
        this.columns[name] = column;
        this.nullMasks[name] = mask ?? (suppliedMask instanceof Uint8Array ? suppliedMask : Uint8Array.from(suppliedMask));
      }
      if (this.nullMasks[name].length !== inferredLength) throw new RangeError(`Null mask for ${name} has the wrong length`);
    }
    this.length = inferredLength ?? 0;
    this.selection = options.selection === null || options.selection === undefined
      ? null
      : Uint32Array.from(options.selection);
    if (this.selection !== null) {
      for (const index of this.selection) {
        if (index >= this.length) throw new RangeError('Selection vector index is outside the batch');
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

/** @param {Relation} relation @param {number} [batchSize=BATCH_SIZE] @returns {ColumnBatch[]} */
function relationBatches(relation, batchSize = BATCH_SIZE) {
  const batches = [];
  const names = relation.columns.map((column) => column.key);
  for (let offset = 0; offset < relation.rows.length; offset += batchSize) {
    batches.push(ColumnBatch.fromRows(relation.rows.slice(offset, offset + batchSize), names));
  }
  return batches;
}

/** @param {Relation} relation @returns {Relation} */
function emptyRelation(relation) {
  return { columns: relation.columns, rows: [] };
}

/** @param {Relation} left @param {Relation} right @returns {Relation} */
function concatenateSchemas(left, right) {
  const descriptors = [...left.columns, ...right.columns].map((column, index) => ({ ...column, key: `c${index}` }));
  return { columns: descriptors, rows: [] };
}

/** @param {Relation} relation @param {ColumnDescriptor[]} columns @returns {Relation} */
function projectStorage(relation, columns) {
  const rows = relation.rows.map((row) => Object.fromEntries(columns.map((column, index) => [`c${index}`, row[column.key]])));
  return { columns: columns.map((column, index) => ({ ...column, key: `c${index}` })), rows };
}

/** @param {Relation} left @param {Relation} right @returns {{ columns: ColumnDescriptor[], combine: (leftRow: object|null, rightRow: object|null) => object }} */
function joinLayout(left, right) {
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

export class VectorOperator {
  constructor() {
    this.schema = [];
    this.opened = false;
  }

  async open() { this.opened = true; }
  async next() { return null; }
  async close() { this.opened = false; }

  /** @returns {Promise<Relation>} */
  async collect() {
    await this.open();
    const rows = [];
    try {
      while (true) {
        const batch = await this.next();
        if (batch === null) break;
        for (const row of batch.toRows()) rows.push(row);
      }
    } finally {
      await this.close();
    }
    return { columns: this.schema, rows };
  }
}

export class RelationOperator extends VectorOperator {
  /** @param {Relation} relation @param {{ batchSize?: number }} [options={}] */
  constructor(relation, options = {}) {
    super();
    this.relation = relation;
    this.schema = relation.columns;
    this.batchSize = batchSizeOption(options.batchSize ?? BATCH_SIZE);
    this.offset = 0;
  }

  async open() {
    this.offset = 0;
    this.opened = true;
  }

  async next() {
    if (this.offset >= this.relation.rows.length) return null;
    const rows = this.relation.rows.slice(this.offset, this.offset + this.batchSize);
    this.offset += rows.length;
    return ColumnBatch.fromRows(rows, this.schema.map((column) => column.key));
  }
}

/** @param {any} input @returns {VectorOperator} */
function asOperator(input) {
  return input instanceof VectorOperator ? input : new RelationOperator(input);
}

/** @param {Uint8Array} prefix @returns {Uint8Array|undefined} */
function prefixEnd(prefix) {
  const result = Uint8Array.from(prefix);
  for (let index = result.length - 1; index >= 0; index -= 1) {
    if (result[index] !== 0xff) {
      result[index] += 1;
      return result.slice(0, index + 1);
    }
  }
  return undefined;
}

/** @param {any} value @returns {Uint8Array} */
function encodeKeyPart(value) {
  if (isNull(value)) return Uint8Array.of(0);
  if (typeof value === 'boolean') return Uint8Array.of(1, value ? 1 : 0);
  if (typeof value === 'number' || typeof value === 'bigint') {
    if (typeof value === 'bigint' && !Number.isSafeInteger(Number(value))) {
      throw new QueryExecutionError('Bigint primary and index keys must fit the safe-integer range');
    }
    const number = Number(value);
    if (!Number.isFinite(number)) throw new QueryExecutionError('Primary and index keys must be finite numbers');
    const bytes = new Uint8Array(9);
    bytes[0] = 2;
    const view = new DataView(bytes.buffer);
    view.setFloat64(1, number, false);
    if (number < 0 || Object.is(number, -0)) {
      for (let index = 1; index < 9; index += 1) bytes[index] = ~bytes[index];
    } else bytes[1] ^= 0x80;
    return bytes;
  }
  const text = String(value);
  const encoded = new TextEncoder().encode(text);
  const bytes = [3];
  for (const byte of encoded) {
    if (byte === 0) bytes.push(0, 255);
    else bytes.push(byte);
  }
  bytes.push(0);
  return Uint8Array.from(bytes);
}

/** @param {any[]} values @returns {Buffer} */
function encodeKey(values) {
  return Buffer.concat(values.map((value) => Buffer.from(encodeKeyPart(value))));
}

/** @param {object} schema @returns {string} */
function serializeSchema(schema) {
  return JSON.stringify(schema, (_key, value) => typeof value === 'bigint'
    ? { type: 'BigInt', value: String(value) }
    : value);
}

/** @param {Uint8Array} bytes @returns {any} */
function parseSchema(bytes) {
  return JSON.parse(bytes.toString('utf8'), (_key, value) => (
    value?.type === 'BigInt' && typeof value.value === 'string' && Object.keys(value).length === 2
      ? BigInt(value.value)
      : value
  ));
}

/** @param {string} key @returns {string} */
function schemaKey(key) { return `${SQL_PREFIX}schema:${key}`; }
/** @param {string} key @returns {string} */
function rowPrefix(key) { return `${SQL_PREFIX}table:${encodeURIComponent(key)}:row:`; }
/** @param {string} key @param {string} index @returns {string} */
function indexPrefix(key, index) { return `${SQL_PREFIX}table:${encodeURIComponent(key)}:index:${encodeURIComponent(index)}:`; }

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

export class FilterOperator extends VectorOperator {
  /** @param {any} input @param {(row: object, columns: ColumnDescriptor[]) => any} predicate */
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

/** @param {object[]} rows @param {ColumnDescriptor[]} columns @returns {object[]} */
function distinctRows(rows, columns) {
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

/**
 * @param {any} value @param {Set<object>} [seen] @param {number} [depth]
 * @returns {any}
 */
function canonicalValue(value, seen = new Set(), depth = 0) {
  if (depth > MAX_VALUE_NESTING) {
    throw new QueryExecutionError(`Value exceeds maximum nesting depth of ${MAX_VALUE_NESTING}`);
  }
  if (isNull(value)) return ['null'];
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return ['number', 'NaN'];
    if (Object.is(value, -0)) return ['number', 0];
  }
  if (value instanceof Date) return ['date', value.getTime()];
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new QueryExecutionError('Cannot key a cyclic value');
    seen.add(value);
    const result = ['array', value.map((item) => canonicalValue(item, seen, depth + 1))];
    seen.delete(value);
    return result;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) throw new QueryExecutionError('Cannot key a cyclic value');
    seen.add(value);
    const result = ['object', Object.fromEntries(Object.keys(value).sort()
      .map((key) => [key, canonicalValue(value[key], seen, depth + 1)]))];
    seen.delete(value);
    return result;
  }
  return [typeof value, String(value)];
}

/** @param {any} value @returns {string} */
function stableKey(value) { return JSON.stringify(canonicalValue(value)); }

/** @param {object} row @param {ColumnDescriptor[]} columns @returns {string} */
function stableRowKey(row, columns) {
  return stableKey(columns.map((column) => row[column.key]));
}

const EMPTY_GROUP = Symbol('empty group');
const NULL_GROUP = Symbol('null group');

/** @param {any} value @returns {any} */
function singleValueKey(value) {
  if (isNull(value)) return NULL_GROUP;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'bigint' || type === 'boolean') return value;
  return stableKey(value);
}

/** @param {any[]} values @returns {any} */
function aggregateMapKey(values) {
  if (values.length === 0) return EMPTY_GROUP;
  if (values.length === 1) return singleValueKey(values[0]);
  return stableKey(values);
}

/** @param {any} left @param {any} right @returns {number} */
function compareValues(left, right) {
  if (left instanceof Date) left = left.getTime();
  if (right instanceof Date) right = right.getTime();
  if (left === right) return 0;
  if (typeof left === 'number' && typeof right === 'number' && Number.isNaN(left) && Number.isNaN(right)) return 0;
  if (typeof left === 'number' && Number.isNaN(left)) return 1;
  if (typeof right === 'number' && Number.isNaN(right)) return -1;
  if ((typeof left === 'number' || typeof left === 'bigint') && (typeof right === 'number' || typeof right === 'bigint')) {
    if ((typeof left === 'bigint' || Number.isInteger(left))
      && (typeof right === 'bigint' || Number.isInteger(right))) {
      const a = BigInt(left);
      const b = BigInt(right);
      return a === b ? 0 : a < b ? -1 : 1;
    }
    const a = Number(left);
    const b = Number(right);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  return left < right ? -1 : 1;
}

export class HashJoinOperator extends VectorOperator {
  /** @param {any} left @param {any} right @param {{ joinType?: string, condition?: Function|null, leftKey?: Function, rightKey?: Function }} [options={}] */
  constructor(left, right, options = {}) {
    super();
    this.left = asOperator(left);
    this.right = asOperator(right);
    this.joinType = nameKey(options.joinType ?? 'inner');
    if (!['inner', 'left', 'right', 'full', 'cross'].includes(this.joinType)) throw new RangeError(`Unsupported join type: ${this.joinType}`);
    this.condition = options.condition ?? (() => true);
    this.leftKey = options.leftKey ?? (() => '');
    this.rightKey = options.rightKey ?? (() => '');
    this.output = null;
  }

  async collect() {
    const left = await this.left.collect();
    const right = await this.right.collect();
    const { columns, combine } = joinLayout(left, right);
    this.schema = columns;
    const hash = new Map();
    for (let index = 0; index < right.rows.length; index += 1) {
      const key = singleValueKey(this.rightKey(right.rows[index], right.columns));
      let bucket = hash.get(key);
      if (bucket === undefined) {
        bucket = [];
        hash.set(key, bucket);
      }
      bucket.push(index);
    }
    const emitUnmatchedLeft = this.joinType === 'left' || this.joinType === 'full';
    const emitUnmatchedRight = this.joinType === 'right' || this.joinType === 'full';
    const matchedRight = emitUnmatchedRight ? new Set() : null;
    const rows = [];
    for (const leftRow of left.rows) {
      let matched = false;
      const candidates = hash.get(singleValueKey(this.leftKey(leftRow, left.columns)));
      if (candidates !== undefined) {
        for (const rightIndex of candidates) {
          const rightRow = right.rows[rightIndex];
          const row = combine(leftRow, rightRow);
          if (this.joinType === 'cross' || await this.condition(row, columns, leftRow, rightRow) === true) {
            matched = true;
            if (matchedRight !== null) matchedRight.add(rightIndex);
            rows.push(row);
          }
        }
      }
      if (!matched && emitUnmatchedLeft) rows.push(combine(leftRow, null));
    }
    if (emitUnmatchedRight) {
      for (let index = 0; index < right.rows.length; index += 1) {
        if (!matchedRight.has(index)) rows.push(combine(null, right.rows[index]));
      }
    }
    return { columns, rows };
  }
}

/** @typedef {{ row: Record<string, any>, keys: any[], index: number }} OrderedRow */

/** @param {Array<{ direction?: string|null, nulls?: string|null }>} orderBy */
function orderingTerms(orderBy) {
  return orderBy.map((term) => {
    const descending = nameKey(term.direction) === 'desc';
    return {
      nullsFirst: (term.nulls ?? (descending ? 'FIRST' : 'LAST')) === 'FIRST',
      direction: descending ? -1 : 1,
    };
  });
}

/** @param {OrderedRow} left @param {OrderedRow} right @param {ReturnType<typeof orderingTerms>} terms */
function compareOrderedRows(left, right, terms) {
  for (let index = 0; index < terms.length; index += 1) {
    const a = left.keys[index];
    const b = right.keys[index];
    const aNull = isNull(a);
    const bNull = isNull(b);
    if (aNull || bNull) {
      if (aNull && bNull) continue;
      const result = aNull ? -1 : 1;
      return terms[index].nullsFirst ? result : -result;
    }
    const result = compareValues(a, b);
    if (result !== 0) return result * terms[index].direction;
  }
  return left.index - right.index;
}

/** @param {Relation} input @param {Array<{ expression: Function }>} orderBy @returns {Promise<Relation>} */
async function sortRelation(input, orderBy) {
  const terms = orderingTerms(orderBy);
  const evaluated = new Array(input.rows.length);
  for (let index = 0; index < input.rows.length; index += 1) {
    const keys = [];
    for (const term of orderBy) keys.push(await term.expression(input.rows[index], input.columns));
    evaluated[index] = { row: input.rows[index], keys, index };
  }
  evaluated.sort((left, right) => compareOrderedRows(left, right, terms));
  return { columns: input.columns, rows: evaluated.map((entry) => entry.row) };
}

/** @param {OrderedRow[]} heap @param {OrderedRow} value @param {(left: OrderedRow, right: OrderedRow) => number} compare */
function pushWorstFirst(heap, value, compare) {
  let index = heap.length;
  heap.push(value);
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (compare(heap[parent], value) >= 0) break;
    heap[index] = heap[parent];
    index = parent;
  }
  heap[index] = value;
}

/** @param {OrderedRow[]} heap @param {OrderedRow} value @param {(left: OrderedRow, right: OrderedRow) => number} compare */
function replaceWorst(heap, value, compare) {
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    const child = right < heap.length && compare(heap[right], heap[left]) > 0 ? right : left;
    if (compare(heap[child], value) <= 0) break;
    heap[index] = heap[child];
    index = child;
  }
  heap[index] = value;
}

export class SortOperator extends VectorOperator {
  /** @param {any} input @param {Array<{ compare?: Function, direction?: string|null, nulls?: string|null, expression?: Function }>} orderBy */
  constructor(input, orderBy) {
    super();
    this.input = asOperator(input);
    this.orderBy = orderBy;
    this.schema = this.input.schema;
  }

  async collect() {
    return sortRelation(await this.input.collect(), this.orderBy);
  }
}

export class TopNOperator extends SortOperator {
  /** @param {any} input @param {any[]} orderBy @param {number} limit @param {number} [offset=0] */
  constructor(input, orderBy, limit, offset = 0) {
    super(input, orderBy);
    this.limit = limit;
    this.offset = offset;
  }

  async collect() {
    const bounded = Number.isSafeInteger(this.limit) && this.limit > 0
      && Number.isSafeInteger(this.offset) && this.offset >= 0
      && Number.isSafeInteger(this.offset + this.limit);
    if (!bounded) {
      const sorted = await super.collect();
      return { columns: sorted.columns, rows: sorted.rows.slice(this.offset, this.offset + this.limit) };
    }

    const input = await this.input.collect();
    const retained = this.offset + this.limit;
    if (retained >= input.rows.length) {
      const sorted = await sortRelation(input, this.orderBy);
      return { columns: sorted.columns, rows: sorted.rows.slice(this.offset, retained) };
    }

    const terms = orderingTerms(this.orderBy);
    const compare = (left, right) => compareOrderedRows(left, right, terms);
    /** @type {OrderedRow[]} */
    const heap = [];
    for (let index = 0; index < input.rows.length; index += 1) {
      const keys = [];
      for (const term of this.orderBy) keys.push(await term.expression(input.rows[index], input.columns));
      const entry = { row: input.rows[index], keys, index };
      if (heap.length < retained) pushWorstFirst(heap, entry, compare);
      else if (compare(entry, heap[0]) < 0) replaceWorst(heap, entry, compare);
    }
    heap.sort(compare);
    return {
      columns: input.columns,
      rows: heap.slice(this.offset, retained).map((entry) => entry.row),
    };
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

/**
 * Adds an aggregate input to a running sum, promoting number sums to bigint
 * when an exact bigint value arrives. Mixing bigint with non-integral values
 * is a query error rather than a raw TypeError.
 * @param {any} sum @param {any} value @returns {any}
 */
function addToSum(sum, value) {
  if (typeof value === 'bigint') {
    if (typeof sum === 'number' && !Number.isInteger(sum)) {
      throw new QueryExecutionError('Cannot sum BIGINT and non-integer values');
    }
    return (typeof sum === 'bigint' ? sum : BigInt(sum)) + value;
  }
  if (typeof sum === 'bigint') {
    if (typeof value === 'number' && Number.isInteger(value)) return sum + BigInt(value);
    throw new QueryExecutionError('Cannot sum BIGINT and non-integer values');
  }
  return sum + value;
}

/**
 * Incrementally folds aggregate inputs in row order without materializing
 * per-group row arrays or intermediate value lists.
 */
class AggregateAccumulator {
  /** @param {string} name @param {boolean} distinct */
  constructor(name, distinct) {
    if (!AGGREGATES.has(name)) throw new QueryExecutionError(`Unsupported aggregate function: ${name}`);
    this.name = name;
    this.distinct = distinct;
    /** @type {Set<any> | null} */
    this.seen = distinct ? new Set() : null;
    this.count = 0;
    this.sum = 0;
    this.best = undefined;
  }

  /** @param {any} value */
  push(value) {
    switch (this.name) {
      case 'count':
        this.count += 1;
        break;
      case 'sum':
      case 'avg':
        this.sum = addToSum(this.sum, value);
        this.count += 1;
        break;
      case 'min':
        if (this.count === 0 || compareValues(value, this.best) < 0) this.best = value;
        this.count += 1;
        break;
      case 'max':
        if (this.count === 0 || compareValues(value, this.best) > 0) this.best = value;
        this.count += 1;
        break;
    }
  }

  /** @returns {any} */
  result() {
    switch (this.name) {
      case 'count': return this.count;
      case 'sum': return this.count === 0 ? null : this.sum;
      case 'avg': return this.count === 0 ? null : (typeof this.sum === 'bigint' ? Number(this.sum) / this.count : this.sum / this.count);
      case 'min':
      case 'max': return this.count === 0 ? null : this.best;
      default: throw new QueryExecutionError(`Unsupported aggregate function: ${this.name}`);
    }
  }
}

/**
 * Evaluates one aggregate's arguments at most once per row and folds the
 * non-null (or distinct) value into its accumulator.
 *
 * @param {AggregateAccumulator} accumulator
 * @param {{ star?: boolean, args?: Function[] }} spec
 * @param {boolean} emptyArgsAreStar
 * @param {any} row
 * @param {ColumnDescriptor[]} columns
 * @param {(expression: any, row: any, columns: ColumnDescriptor[]) => Promise<any>} evaluate
 */
async function foldAggregate(accumulator, spec, emptyArgsAreStar, row, columns, evaluate) {
  const expressions = spec.args ?? [];
  const isStar = Boolean(spec.star) || (emptyArgsAreStar && expressions.length === 0);
  if (expressions.length === 0) {
    if (!isStar) return;
    if (accumulator.distinct) {
      if (accumulator.seen.has(EMPTY_GROUP)) return;
      accumulator.seen.add(EMPTY_GROUP);
    }
    accumulator.push(1);
    return;
  }
  if (expressions.length === 1) {
    const argument = await evaluate(expressions[0], row, columns);
    if (!spec.star && isNull(argument)) return;
    if (accumulator.distinct) {
      const distinctKey = singleValueKey(argument);
      if (accumulator.seen.has(distinctKey)) return;
      accumulator.seen.add(distinctKey);
    }
    accumulator.push(spec.star ? 1 : argument);
    return;
  }
  const args = [];
  for (const expression of expressions) args.push(await evaluate(expression, row, columns));
  const value = spec.star ? 1 : args[0];
  if (!spec.star && isNull(value)) return;
  if (accumulator.distinct) {
    const distinctKey = stableKey(args);
    if (accumulator.seen.has(distinctKey)) return;
    accumulator.seen.add(distinctKey);
  }
  accumulator.push(value);
}

export class HashAggregateOperator extends VectorOperator {
  /**
   * @param {any} input
   * @param {{ groupBy?: Function[], aggregates?: Array<{ name: string, args?: Function[], star?: boolean, distinct?: boolean, alias?: string }> }} [options={}]
   */
  constructor(input, options = {}) {
    super();
    this.input = asOperator(input);
    this.groupBy = options.groupBy ?? [];
    this.aggregates = options.aggregates ?? [];
    this.schema = [
      ...this.groupBy.map((_, index) => ({ name: `group${index + 1}`, key: `c${index}` })),
      ...this.aggregates.map((aggregate, index) => ({ name: aggregate.alias ?? aggregate.name, key: `c${this.groupBy.length + index}` })),
    ];
  }

  async collect() {
    const groups = new Map();
    const evaluate = (expression, row, columns) => expression(row, columns);
    const processRow = async (row, columns) => {
      let key;
      let keys = null;
      if (this.groupBy.length === 0) {
        key = EMPTY_GROUP;
      } else if (this.groupBy.length === 1) {
        const single = await this.groupBy[0](row, columns);
        key = singleValueKey(single);
        keys = [single];
      } else {
        keys = [];
        for (const expression of this.groupBy) keys.push(await expression(row, columns));
        key = aggregateMapKey(keys);
      }
      let group = groups.get(key);
      if (group === undefined) {
        group = {
          keys: keys ?? [],
          accumulators: this.aggregates.map((aggregate) => new AggregateAccumulator(nameKey(aggregate.name), Boolean(aggregate.distinct))),
        };
        groups.set(key, group);
      }
      for (let index = 0; index < this.aggregates.length; index += 1) {
        await foldAggregate(group.accumulators[index], this.aggregates[index], false, row, columns, evaluate);
      }
    };

    if (this.input.next === VectorOperator.prototype.next) {
      const input = await this.input.collect();
      for (const row of input.rows) await processRow(row, input.columns);
    } else {
      await this.input.open();
      try {
        while (true) {
          const batch = await this.input.next();
          if (batch === null) break;
          const rows = batch.toRows();
          for (const row of rows) await processRow(row, this.input.schema);
        }
      } finally {
        await this.input.close();
      }
    }

    if (groups.size === 0 && this.groupBy.length === 0) {
      groups.set(EMPTY_GROUP, {
        keys: [],
        accumulators: this.aggregates.map((aggregate) => new AggregateAccumulator(nameKey(aggregate.name), Boolean(aggregate.distinct))),
      });
    }
    const groupCount = this.groupBy.length;
    const output = [];
    for (const group of groups.values()) {
      const row = {};
      for (let index = 0; index < groupCount; index += 1) row[`c${index}`] = group.keys[index];
      for (let index = 0; index < this.aggregates.length; index += 1) {
        row[`c${groupCount + index}`] = group.accumulators[index].result();
      }
      output.push(row);
    }
    return { columns: this.schema, rows: output };
  }
}

/** @param {object} frame @param {number} position @param {number} partitionLength @param {number} peerGroup @param {number[]} groupStarts @param {number[]} groupEnds @returns {[number, number]} */
function rowsFrame(frame, position, partitionLength, peerGroup, groupStarts, groupEnds) {
  const start = frame?.start ?? { kind: 'UNBOUNDED PRECEDING', value: null };
  const end = frame?.end ?? { kind: 'CURRENT ROW', value: null };
  const groups = frame?.unit === 'GROUPS';
  const resolve = (bound, isStart) => {
    const offset = bound.value === null || bound.value === undefined ? 0 : Number(bound.value);
    const current = groups ? peerGroup : position;
    switch (bound.kind) {
      case 'UNBOUNDED PRECEDING': return 0;
      case 'UNBOUNDED FOLLOWING': return (groups ? groupStarts.length : partitionLength) - 1;
      case 'CURRENT ROW': return current;
      case 'PRECEDING': return current - offset;
      case 'FOLLOWING': return current + offset;
      default: return isStart ? 0 : current;
    }
  };
  let first = Math.max(0, Math.ceil(resolve(start, true)));
  let last = Math.min((groups ? groupStarts.length : partitionLength) - 1, Math.floor(resolve(end, false)));
  if (groups) {
    first = groupStarts[first] ?? partitionLength;
    last = groupEnds[last] ?? -1;
  }
  return [first, last];
}

/** @param {number[]} ordered @param {Map<number, any[]>} sortKeys @param {any} boundary @param {boolean} descending @returns {number} */
function rangeFrameFirst(ordered, sortKeys, boundary, descending) {
  if (descending) {
    return ordered.length > 0 && compareValues(sortKeys.get(ordered[0])[0], boundary) >= 0 ? 0 : ordered.length;
  }
  let low = 0;
  let high = ordered.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareValues(sortKeys.get(ordered[middle])[0], boundary) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** @param {number[]} ordered @param {Map<number, any[]>} sortKeys @param {any} boundary @param {boolean} descending @returns {number} */
function rangeFrameLast(ordered, sortKeys, boundary, descending) {
  if (descending) {
    return ordered.length > 0 && compareValues(sortKeys.get(ordered.at(-1))[0], boundary) <= 0 ? ordered.length - 1 : -1;
  }
  let low = 0;
  let high = ordered.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareValues(sortKeys.get(ordered[middle])[0], boundary) <= 0) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/**
 * Computes ranking, aggregate, and offset window functions while retaining the
 * input relation's original row order.
 */
export class WindowOperator extends VectorOperator {
  /** @param {any} input @param {Array<object>} functions @param {(expression: object, row: object, columns: ColumnDescriptor[]) => any} evaluate */
  constructor(input, functions, evaluate) {
    super();
    this.input = asOperator(input);
    this.functions = functions;
    this.evaluate = evaluate;
    const base = this.input.schema;
    this.schema = [
      ...base,
      ...functions.map((expression, index) => ({ name: functionName(expression.name), key: `w${index}`, hidden: true, expression })),
    ];
  }

  async collect() {
    const input = await this.input.collect();
    const output = input.rows.map((row) => ({ ...row }));
    for (let functionIndex = 0; functionIndex < this.functions.length; functionIndex += 1) {
      const expression = this.functions[functionIndex];
      const name = functionName(expression.name);
      if (!WINDOW_FUNCTIONS.has(name)) throw new QueryExecutionError(`Unsupported window function: ${name}`);
      const spec = expression.over;
      if (spec?.type !== 'WindowSpec') throw new QueryExecutionError('Named window references are not supported by the parser');
      const partitions = new Map();
      const partitionKeys = new Map();
      for (let index = 0; index < input.rows.length; index += 1) {
        const values = [];
        for (const partitionExpression of spec.partitionBy) values.push(await this.evaluate(partitionExpression, input.rows[index], input.columns));
        const key = aggregateMapKey(values);
        const partition = partitions.get(key) ?? [];
        partition.push(index);
        partitions.set(key, partition);
        partitionKeys.set(index, values);
      }
      const key = `w${functionIndex}`;
      for (const partition of partitions.values()) {
        const ordered = [...partition];
        const sortKeys = new Map();
        for (const index of ordered) {
          const keys = [];
          for (const term of spec.orderBy) keys.push(await this.evaluate(term.expression, input.rows[index], input.columns));
          sortKeys.set(index, keys);
        }
        ordered.sort((left, right) => {
          for (let termIndex = 0; termIndex < spec.orderBy.length; termIndex += 1) {
            const term = spec.orderBy[termIndex];
            const a = sortKeys.get(left)[termIndex];
            const b = sortKeys.get(right)[termIndex];
            if (isNull(a) || isNull(b)) {
              if (isNull(a) && isNull(b)) continue;
              const nulls = term.nulls ?? (term.direction === 'DESC' ? 'FIRST' : 'LAST');
              const result = isNull(a) ? -1 : 1;
              return nulls === 'FIRST' ? result : -result;
            }
            const result = compareValues(a, b) * (term.direction === 'DESC' ? -1 : 1);
            if (result !== 0) return result;
          }
          return left - right;
        });
        const positions = new Map();
        const peerStart = new Map();
        const ranks = new Map();
        const groupStarts = [];
        const groupEnds = [];
        let peerIndex = -1;
        let currentPeerStart = 0;
        let previous = null;
        for (let position = 0; position < ordered.length; position += 1) {
          const current = sortKeys.get(ordered[position]);
          const samePeer = spec.orderBy.length === 1
            ? singleValueKey(current[0]) === singleValueKey(previous?.[0])
            : stableKey(current) === stableKey(previous);
          if (position === 0 || !samePeer) {
            if (position > 0) groupEnds.push(position - 1);
            peerIndex += 1;
            currentPeerStart = position;
            groupStarts.push(position);
          }
          peerStart.set(ordered[position], currentPeerStart);
          positions.set(ordered[position], peerIndex);
          ranks.set(ordered[position], currentPeerStart + 1);
          previous = current;
        }
        if (ordered.length > 0) groupEnds.push(ordered.length - 1);
        const frame = spec.frame ?? (spec.orderBy.length > 0
          ? { unit: 'RANGE', start: { kind: 'UNBOUNDED PRECEDING' }, end: { kind: 'CURRENT ROW' } }
          : { unit: 'ROWS', start: { kind: 'UNBOUNDED PRECEDING' }, end: { kind: 'UNBOUNDED FOLLOWING' } });
        if (AGGREGATES.has(name)
          && frame.start.kind === 'UNBOUNDED PRECEDING'
          && frame.end.kind === 'UNBOUNDED FOLLOWING'
          && (frame.exclusion === null || frame.exclusion === undefined || frame.exclusion === 'NO OTHERS')) {
          const accumulator = new AggregateAccumulator(name, Boolean(expression.distinct));
          for (const rowIndex of ordered) {
            await foldAggregate(accumulator, expression, false, input.rows[rowIndex], input.columns, this.evaluate);
          }
          const value = accumulator.result();
          for (const rowIndex of ordered) output[rowIndex][key] = value;
          continue;
        }
        const cumulative = AGGREGATES.has(name)
          && frame.start.kind === 'UNBOUNDED PRECEDING'
          && frame.end.kind === 'CURRENT ROW'
          && (frame.exclusion === null || frame.exclusion === undefined || frame.exclusion === 'NO OTHERS')
          ? new AggregateAccumulator(name, Boolean(expression.distinct))
          : null;
        for (let position = 0; position < ordered.length; position += 1) {
          const rowIndex = ordered[position];
          if (name === 'row_number') output[rowIndex][key] = position + 1;
          else if (name === 'rank') output[rowIndex][key] = ranks.get(rowIndex);
          else if (name === 'dense_rank') output[rowIndex][key] = positions.get(rowIndex) + 1;
          else if (name === 'lag' || name === 'lead') {
            const args = [];
            for (const argument of expression.args) args.push(await this.evaluate(argument, input.rows[rowIndex], input.columns));
            const offset = args[1] === undefined ? 1 : Number(args[1]);
            if (!Number.isInteger(offset) || offset < 0) throw new QueryExecutionError(`${name.toUpperCase()} offset must be a non-negative integer`);
            const targetPosition = position + (name === 'lag' ? -offset : offset);
            if (targetPosition < 0 || targetPosition >= ordered.length) output[rowIndex][key] = args[2] ?? null;
            else output[rowIndex][key] = await this.evaluate(expression.args[0], input.rows[ordered[targetPosition]], input.columns);
          } else {
            if (cumulative !== null) {
              await foldAggregate(cumulative, expression, false, input.rows[rowIndex], input.columns, this.evaluate);
              if (frame.unit === 'ROWS') {
                output[rowIndex][key] = cumulative.result();
              } else if (position === ordered.length - 1
                || positions.get(ordered[position + 1]) !== positions.get(rowIndex)) {
                const value = cumulative.result();
                const firstPeer = groupStarts[positions.get(rowIndex)];
                for (let peerPosition = firstPeer; peerPosition <= position; peerPosition += 1) {
                  output[ordered[peerPosition]][key] = value;
                }
              }
              continue;
            }
            let first = 0;
            let last = ordered.length - 1;
            const resolvedFrame = {
              ...frame,
              start: { ...frame.start },
              end: frame.end === null || frame.end === undefined ? frame.end : { ...frame.end },
            };
            for (const bound of [resolvedFrame.start, resolvedFrame.end]) {
              if (bound?.value !== null && typeof bound?.value === 'object') bound.value = await this.evaluate(bound.value, input.rows[rowIndex], input.columns);
            }
            if (frame.unit === 'ROWS' || frame.unit === 'GROUPS') {
              [first, last] = rowsFrame(resolvedFrame, position, ordered.length, positions.get(rowIndex), groupStarts, groupEnds);
            }
            else {
              const current = sortKeys.get(rowIndex)?.at(-1);
              first = 0;
              last = ordered.length - 1;
              if (frame.start.kind === 'CURRENT ROW') first = peerStart.get(rowIndex);
              else if (frame.start.kind === 'UNBOUNDED FOLLOWING') first = ordered.length;
              else if (frame.start.kind !== 'UNBOUNDED PRECEDING' && spec.orderBy.length === 1) {
                const offset = Number(await this.evaluate(frame.start.value, input.rows[rowIndex], input.columns));
                const boundary = frame.start.kind === 'PRECEDING' ? current - offset : current + offset;
                first = rangeFrameFirst(ordered, sortKeys, boundary, spec.orderBy[0].direction === 'DESC');
              }
              if (frame.end.kind === 'CURRENT ROW') {
                last = groupEnds[positions.get(rowIndex)];
              } else if (frame.end.kind === 'UNBOUNDED PRECEDING') last = -1;
              else if (frame.end.kind !== 'UNBOUNDED FOLLOWING' && spec.orderBy.length === 1) {
                const offset = Number(await this.evaluate(frame.end.value, input.rows[rowIndex], input.columns));
                const boundary = frame.end.kind === 'PRECEDING' ? current - offset : current + offset;
                last = rangeFrameLast(ordered, sortKeys, boundary, spec.orderBy[0].direction === 'DESC');
              }
            }
            let indexes = ordered.slice(first, last + 1);
            if (frame.exclusion === 'CURRENT ROW') indexes = indexes.filter((index) => index !== rowIndex);
            else if (frame.exclusion === 'GROUP') indexes = indexes.filter((index) => positions.get(index) !== positions.get(rowIndex));
            else if (frame.exclusion === 'TIES') indexes = indexes.filter((index) => index === rowIndex || positions.get(index) !== positions.get(rowIndex));
            const accumulator = new AggregateAccumulator(name, Boolean(expression.distinct));
            for (const index of indexes) {
              await foldAggregate(accumulator, expression, false, input.rows[index], input.columns, this.evaluate);
            }
            output[rowIndex][key] = accumulator.result();
          }
        }
      }
    }
    this.schema = [
      ...input.columns,
      ...this.functions.map((expression, index) => ({ name: functionName(expression.name), key: `w${index}`, hidden: true, expression })),
    ];
    return { columns: this.schema, rows: output };
  }
}

/** @param {object|null} expression @param {(node: object) => void} visit */
function walkExpression(expression, visit) {
  if (expression === null || expression === undefined) return;
  visit(expression);
  switch (expression.type) {
    case 'BinaryExpression':
      walkExpression(expression.left, visit);
      walkExpression(expression.right, visit);
      break;
    case 'UnaryExpression':
    case 'IsNullExpression':
    case 'CastExpression':
      walkExpression(expression.expression, visit);
      break;
    case 'InExpression':
      walkExpression(expression.expression, visit);
      for (const value of expression.values) walkExpression(value, visit);
      break;
    case 'BetweenExpression':
      walkExpression(expression.expression, visit);
      walkExpression(expression.lower, visit);
      walkExpression(expression.upper, visit);
      break;
    case 'LikeExpression':
      walkExpression(expression.expression, visit);
      walkExpression(expression.pattern, visit);
      walkExpression(expression.escape, visit);
      break;
    case 'CaseExpression':
      walkExpression(expression.operand, visit);
      for (const clause of expression.whenClauses) {
        walkExpression(clause.condition, visit);
        walkExpression(clause.result, visit);
      }
      walkExpression(expression.else, visit);
      break;
    case 'FunctionCall':
      for (const argument of expression.args) walkExpression(argument, visit);
      if (expression.over?.type === 'WindowSpec') {
        for (const partition of expression.over.partitionBy) walkExpression(partition, visit);
        for (const term of expression.over.orderBy) walkExpression(term.expression, visit);
      }
      break;
    default:
      break;
  }
}

/** @param {object[]} expressions @param {boolean} windows @returns {object[]} */
function specialFunctions(expressions, windows) {
  const result = [];
  const seen = new Set();
  for (const root of expressions.filter(Boolean)) {
    walkExpression(root, (expression) => {
      if (expression.type !== 'FunctionCall') return;
      const special = windows ? expression.over !== null : expression.over === null && AGGREGATES.has(functionName(expression.name));
      if (!special) return;
      const key = astToSql(expression);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(expression);
      }
    });
  }
  return result;
}

/** @param {any} value @param {object} dataType @returns {any} */
function coerceType(value, dataType) {
  if (isNull(value)) return null;
  const type = nameKey(dataType.name).replace(/\s+/g, ' ');
  if (['int', 'integer', 'bigint', 'smallint', 'tinyint', 'serial', 'bigserial'].includes(type)) {
    const number = Number(value);
    if (!Number.isFinite(number) || !Number.isSafeInteger(Math.trunc(number))) {
      throw new QueryExecutionError(`Cannot cast ${describeValue(value)} to ${dataType.name}`);
    }
    return Math.trunc(number);
  }
  if (['float', 'real', 'double', 'double precision', 'decimal', 'numeric', 'number'].includes(type)) {
    const number = Number(value);
    if (Number.isNaN(number)) throw new QueryExecutionError(`Cannot cast ${describeValue(value)} to ${dataType.name}`);
    return number;
  }
  if (['varchar', 'char', 'text', 'string', 'character varying', 'character'].includes(type)) return String(value);
  if (['bool', 'boolean'].includes(type)) {
    if (typeof value === 'boolean') return value;
    if (value === 1 || value === '1' || nameKey(value) === 'true') return true;
    if (value === 0 || value === '0' || nameKey(value) === 'false') return false;
    throw new QueryExecutionError(`Cannot cast ${describeValue(value)} to BOOLEAN`);
  }
  if (['date', 'time', 'timestamp', 'datetime', 'timestamp with time zone', 'timestamp without time zone'].includes(type)) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) throw new QueryExecutionError(`Cannot cast ${describeValue(value)} to ${dataType.name}`);
    return date.toISOString();
  }
  if (['json', 'jsonb'].includes(type)) {
    if (typeof value === 'string') {
      try {
        return assertStorableJson(JSON.parse(value));
      } catch (error) {
        if (error instanceof QueryExecutionError) throw error;
        throw new QueryExecutionError(`Cannot cast ${describeValue(value)} to ${dataType.name}`, { cause: error });
      }
    }
    return assertStorableJson(value);
  }
  return assertStorableJson(value);
}

/** @param {string} value @param {string} pattern @param {string|null} escape @returns {boolean} */
function like(value, pattern, escape) {
  if (escape !== null && [...escape].length !== 1) throw new QueryExecutionError('LIKE ESCAPE must be one character');
  const tokens = [];
  let escaped = false;
  for (const character of pattern) {
    if (escaped) {
      tokens.push({ type: 'literal', value: character });
      escaped = false;
    } else if (character === escape) {
      escaped = true;
    } else if (character === '%') {
      tokens.push({ type: 'anySequence' });
    } else if (character === '_') {
      tokens.push({ type: 'anyCharacter' });
    } else {
      tokens.push({ type: 'literal', value: character });
    }
  }
  if (escaped) tokens.push({ type: 'literal', value: escape });

  const characters = [...value];
  let patternIndex = 0;
  let valueIndex = 0;
  let starIndex = -1;
  let starValueIndex = 0;
  while (valueIndex < characters.length) {
    const token = tokens[patternIndex];
    if (token !== undefined && (token.type === 'anyCharacter'
      || (token.type === 'literal' && token.value === characters[valueIndex]))) {
      patternIndex += 1;
      valueIndex += 1;
    } else if (token?.type === 'anySequence') {
      starIndex = patternIndex;
      patternIndex += 1;
      starValueIndex = valueIndex;
    } else if (starIndex >= 0) {
      patternIndex = starIndex + 1;
      starValueIndex += 1;
      valueIndex = starValueIndex;
    } else {
      return false;
    }
  }
  while (tokens[patternIndex]?.type === 'anySequence') patternIndex += 1;
  return patternIndex === tokens.length;
}

/** @param {any} expression @returns {string} */
function expressionName(expression) {
  if (expression.type === 'ColumnRef') return expression.name.parts.at(-1).name;
  if (expression.type === 'FunctionCall') return functionName(expression.name);
  return expression.type === 'Star' ? '*' : '?column?';
}

/** @param {any} expression @param {any} row @param {ColumnDescriptor[]} columns @returns {any} */
export function evaluateExpression(expression, row = {}, columns = [], parameters = []) {
  astToSql(expression);
  const context = { outer: [], ctes: new Map(), parameters };
  const evaluator = Object.create(QueryExecutor.prototype);
  evaluator._parameters = parameters;
  evaluator._parameterCursor = 0;
  return evaluator._evaluate(expression, row, columns, context);
}

export class QueryExecutor {
  /** @param {any} store @param {{ batchSize?: number, parameters?: any[] }} [options={}] */
  constructor(store, options = {}) {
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

  /** @param {Relation} relation @param {string} type @param {number} [affectedRows] @returns {object} */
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

  /** @returns {Promise<object[]>} */
  async listTables() {
    const prefix = `${SQL_PREFIX}schema:`;
    const tables = [];
    for await (const [, value] of this.store.scan(prefix, prefixEnd(new TextEncoder().encode(prefix)))) {
      tables.push(JSON.parse(value.toString('utf8')));
    }
    return tables.sort((left, right) => left.name.localeCompare(right.name));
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
  createIndex(table, columns, options = {}) {
    return serializeStoreMutation(this.store, () => this._createIndex(table, columns, options));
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
  dropIndex(table, index) {
    return serializeStoreMutation(this.store, () => this._dropIndex(table, index));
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
   * @param {object|null} predicate @param {ColumnDescriptor[]} columns @returns {object|null}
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

  /** @param {object} schema @param {string} alias @param {object|null} [predicate=null] @param {object} [context={ outer: [], ctes: new Map() }] @returns {Promise<Relation>} */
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

  /** @param {object} factor @param {object} context @param {Map<string, Relation>} ctes @param {object|null} [predicate=null] @returns {Promise<Relation>} */
  async _source(factor, context, ctes, predicate = null) {
    if (factor.type === 'SubqueryRef') {
      const relation = await this._executeSelect(factor.query, context.outer, ctes);
      const columns = relation.columns.filter((column) => !column.hidden).map((column) => ({ ...column, qualifier: factor.alias?.name ?? null, hidden: false }));
      return { columns, rows: relation.rows };
    }
    const name = tableName(factor.name);
    const shortName = factor.name.parts.at(-1).name;
    const cte = ctes.get(nameKey(shortName));
    if (cte !== undefined) {
      return {
        columns: cte.columns.filter((column) => !column.hidden).map((column) => ({ ...column, qualifier: factor.alias?.name ?? shortName, hidden: false })),
        rows: cte.rows.map((row) => ({ ...row })),
      };
    }
    const schema = await this._requireSchema(name);
    return this._scanTable(schema, factor.alias?.name ?? shortName, predicate, context);
  }

  /** @param {object} withClause @param {object[]} outer @param {Map<string, Relation>} ctes @returns {Promise<void>} */
  async _with(withClause, outer, ctes) {
    for (const cte of withClause.ctes) {
      const key = nameKey(cte.name.name);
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

  /** @param {object} condition @param {ColumnDescriptor[]} left @param {ColumnDescriptor[]} right @returns {object[]} */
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

  /** @param {object} ast @param {object[]} [outer=[]] @param {Map<string, Relation>} [ctes=new Map()] @returns {Promise<Relation>} */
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

  /** @param {Relation} relation @returns {Relation} */
  _publicRelation(relation) {
    const columns = relation.columns.filter((column) => !column.hidden);
    return { columns, rows: relation.rows };
  }

  /** @param {Relation} input @param {object[]} groupBy @param {object[]} aggregates @param {object} context @returns {Promise<Relation>} */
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

  /** @param {Relation} input @param {object[]} items @param {boolean} distinct @param {object} context @returns {Promise<Relation>} */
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

  /** @param {object} reference @param {ColumnDescriptor[]} columns @param {boolean} [required=true] @returns {number} */
  _findColumn(reference, columns, required = true) {
    const parts = reference.name.parts;
    const columnName = nameKey(parts.at(-1).name);
    const qualifier = parts.length > 1 ? nameKey(parts.at(-2).name) : null;
    let matches = [];
    for (let index = 0; index < columns.length; index += 1) {
      const column = columns[index];
      if (nameKey(column.name) !== columnName) continue;
      if (qualifier !== null && nameKey(column.qualifier ?? column.source) !== qualifier && nameKey(column.source) !== qualifier) continue;
      matches.push(index);
    }
    if (qualifier === null) {
      const publicMatches = matches.filter((index) => !columns[index].hidden);
      if (publicMatches.length > 0) matches = publicMatches;
    }
    if (matches.length === 0) {
      if (!required) return -1;
      throw new QueryExecutionError(`Unknown column reference: ${parts.map((part) => part.name).join('.')}`);
    }
    if (matches.length > 1) throw new QueryExecutionError(`Ambiguous column reference: ${parts.map((part) => part.name).join('.')}`);
    return matches[0];
  }

  /** @param {object} expression @param {object} row @param {ColumnDescriptor[]} columns @param {object} context @returns {Promise<any>} */
  async _evaluate(expression, row, columns, context) {
    if (expression === null || expression === undefined) return null;
    switch (expression.type) {
      case 'NumberLiteral':
      case 'StringLiteral':
      case 'BooleanLiteral': return expression.value;
      case 'NullLiteral': return null;
      case 'Parameter': {
        const execution = this._execution?.getStore();
        const parameters = execution?.parameters ?? this._parameters;
        const index = expression.index === null
          ? (execution ? execution.cursor++ : this._parameterCursor++)
          : expression.index - 1;
        const value = Array.isArray(parameters) ? parameters[index] : parameters?.[index + 1] ?? parameters?.[index];
        if (value === undefined) throw new QueryExecutionError(`Missing query parameter ${index + 1}`);
        return value;
      }
      case 'ColumnRef': {
        const index = this._findColumn(expression, columns, false);
        if (index >= 0) return row[columns[index].key] ?? null;
        for (const scope of context.outer) {
          const outerIndex = this._findColumn(expression, scope.columns, false);
          if (outerIndex >= 0) return scope.row[scope.columns[outerIndex].key] ?? null;
        }
        this._findColumn(expression, columns);
        return null;
      }
      case 'UnaryExpression': {
        const value = await this._evaluate(expression.expression, row, columns, context);
        if (expression.operator === 'NOT') return isNull(value) ? null : !value;
        if (isNull(value)) return null;
        if (expression.operator === '+') return +value;
        if (expression.operator === '-') return -value;
        throw new QueryExecutionError(`Unsupported unary operator: ${expression.operator}`);
      }
      case 'BinaryExpression': {
        if (expression.operator === 'AND') {
          const left = await this._evaluate(expression.left, row, columns, context);
          if (left === false) return false;
          const right = await this._evaluate(expression.right, row, columns, context);
          if (right === false) return false;
          return isNull(left) || isNull(right) ? null : Boolean(left && right);
        }
        if (expression.operator === 'OR') {
          const left = await this._evaluate(expression.left, row, columns, context);
          if (left === true) return true;
          const right = await this._evaluate(expression.right, row, columns, context);
          if (right === true) return true;
          return isNull(left) || isNull(right) ? null : Boolean(left || right);
        }
        const left = await this._evaluate(expression.left, row, columns, context);
        const right = await this._evaluate(expression.right, row, columns, context);
        if (isNull(left) || isNull(right)) return null;
        if (COMPARISONS.has(expression.operator)) {
          const comparison = compareValues(left, right);
          switch (expression.operator) {
            case '=': return comparison === 0;
            case '!=':
            case '<>': return comparison !== 0;
            case '<': return comparison < 0;
            case '<=': return comparison <= 0;
            case '>': return comparison > 0;
            case '>=': return comparison >= 0;
            default: break;
          }
        }
        switch (expression.operator) {
          case '||': return String(left) + String(right);
          case '+':
          case '-':
          case '*':
          case '/':
          case '%':
            return arithmetic(expression.operator, left, right);
          default: throw new QueryExecutionError(`Unsupported binary operator: ${expression.operator}`);
        }
      }
      case 'IsNullExpression': {
        const result = isNull(await this._evaluate(expression.expression, row, columns, context));
        return expression.negated ? !result : result;
      }
      case 'BetweenExpression': {
        const value = await this._evaluate(expression.expression, row, columns, context);
        const lower = await this._evaluate(expression.lower, row, columns, context);
        const upper = await this._evaluate(expression.upper, row, columns, context);
        if ([value, lower, upper].some(isNull)) return null;
        const result = compareValues(value, lower) >= 0 && compareValues(value, upper) <= 0;
        return expression.negated ? !result : result;
      }
      case 'LikeExpression': {
        const value = await this._evaluate(expression.expression, row, columns, context);
        const pattern = await this._evaluate(expression.pattern, row, columns, context);
        const escape = expression.escape === null ? null : await this._evaluate(expression.escape, row, columns, context);
        if (isNull(value) || isNull(pattern) || (expression.escape !== null && isNull(escape))) return null;
        const result = like(String(value), String(pattern), escape === null ? null : String(escape));
        return expression.negated ? !result : result;
      }
      case 'InExpression': {
        const value = await this._evaluate(expression.expression, row, columns, context);
        if (isNull(value)) return null;
        const candidates = [];
        if (expression.query !== null) {
          const subquery = await this._executeSelect(expression.query, [{ row, columns }, ...context.outer], context.ctes);
          const output = this._publicRelation(subquery);
          if (output.columns.length !== 1) throw new QueryExecutionError('IN subquery must return exactly one column');
          for (const subrow of output.rows) candidates.push(subrow[output.columns[0].key] ?? null);
        } else {
          for (const candidate of expression.values) candidates.push(await this._evaluate(candidate, row, columns, context));
        }
        let hasNull = false;
        for (const candidate of candidates) {
          if (isNull(candidate)) hasNull = true;
          else if (compareValues(value, candidate) === 0) return !expression.negated;
        }
        return hasNull ? null : Boolean(expression.negated);
      }
      case 'CaseExpression': {
        if (expression.operand !== null) {
          const operand = await this._evaluate(expression.operand, row, columns, context);
          for (const clause of expression.whenClauses) {
            const condition = await this._evaluate(clause.condition, row, columns, context);
            if (!isNull(operand) && !isNull(condition) && compareValues(operand, condition) === 0) return this._evaluate(clause.result, row, columns, context);
          }
        } else {
          for (const clause of expression.whenClauses) {
            if (await this._evaluate(clause.condition, row, columns, context) === true) return this._evaluate(clause.result, row, columns, context);
          }
        }
        return expression.else === null ? null : this._evaluate(expression.else, row, columns, context);
      }
      case 'CastExpression': return coerceType(await this._evaluate(expression.expression, row, columns, context), expression.dataType);
      case 'ScalarSubquery': {
        const relation = await this._executeSelect(expression.query, [{ row, columns }, ...context.outer], context.ctes);
        const output = this._publicRelation(relation);
        if (output.columns.length !== 1) throw new QueryExecutionError('Scalar subquery must return exactly one column');
        if (output.rows.length > 1) throw new QueryExecutionError('Scalar subquery returned more than one row');
        return output.rows.length === 0 ? null : output.rows[0][output.columns[0].key] ?? null;
      }
      case 'ExistsExpression': {
        const relation = await this._executeSelect(expression.query, [{ row, columns }, ...context.outer], context.ctes);
        return relation.rows.length > 0;
      }
      case 'FunctionCall': return this._evaluateFunction(expression, row, columns, context);
      default: throw new QueryExecutionError(`Unsupported expression node: ${expression.type}`);
    }
  }

  /** @param {object} expression @param {object} row @param {ColumnDescriptor[]} columns @param {object} context @returns {Promise<any>} */
  async _evaluateFunction(expression, row, columns, context) {
    const signature = astToSql(expression);
    const computed = columns.find((column) => column.expression && astToSql(column.expression) === signature && Object.hasOwn(row, column.key));
    if (computed) return row[computed.key];
    const name = functionName(expression.name);
    if (expression.over !== null || AGGREGATES.has(name)) throw new QueryExecutionError(`Aggregate or window function was not initialized: ${signature}`);
    if (name === 'coalesce') {
      for (const argument of expression.args) {
        const value = await this._evaluate(argument, row, columns, context);
        if (!isNull(value)) return value;
      }
      return null;
    }
    const args = [];
    for (const argument of expression.args) args.push(await this._evaluate(argument, row, columns, context));
    if (name === 'nullif') return isNull(args[0]) || isNull(args[1]) ? args[0] : compareValues(args[0], args[1]) === 0 ? null : args[0];
    if (name === 'concat') return args.some(isNull) ? null : args.map(String).join('');
    if (name === 'greatest' || name === 'least') {
      const values = args.filter((value) => !isNull(value));
      if (values.length === 0) return null;
      return values.reduce((best, value) => (name === 'greatest' ? compareValues(value, best) > 0 : compareValues(value, best) < 0) ? value : best);
    }
    if (name === 'now') return new Date().toISOString();
    if (args.some(isNull)) return null;
    switch (name) {
      case 'lower': return String(args[0]).toLocaleLowerCase('en-US');
      case 'upper': return String(args[0]).toLocaleUpperCase('en-US');
      case 'length':
      case 'char_length':
      case 'character_length': return [...String(args[0])].length;
      case 'substr':
      case 'substring': {
        const text = [...String(args[0])];
        const start = Math.max(0, Number(args[1]) - 1);
        return text.slice(start, args.length > 2 ? start + Number(args[2]) : undefined).join('');
      }
      case 'trim': return String(args[0]).trim();
      case 'ltrim': return String(args[0]).trimStart();
      case 'rtrim': return String(args[0]).trimEnd();
      case 'abs': return typeof args[0] === 'bigint' ? (args[0] < 0n ? -args[0] : args[0]) : Math.abs(args[0]);
      case 'ceil':
      case 'ceiling': return typeof args[0] === 'bigint' ? args[0] : Math.ceil(args[0]);
      case 'floor': return typeof args[0] === 'bigint' ? args[0] : Math.floor(args[0]);
      case 'round': {
        if (typeof args[0] === 'bigint') {
          const digits = Number(args[1] ?? 0);
          if (!Number.isSafeInteger(digits)) throw new QueryExecutionError('ROUND digits must be a safe integer');
          if (digits >= 0) return args[0];
          const places = -digits;
          const negative = args[0] < 0n;
          const magnitude = (negative ? -args[0] : args[0]).toString();
          if (places > magnitude.length) return 0n;
          if (places === magnitude.length) {
            const belowHalf = magnitude[0] < '5';
            const aboveHalf = magnitude[0] > '5' || (magnitude[0] === '5' && /[1-9]/.test(magnitude.slice(1)));
            if (belowHalf || (negative && !aboveHalf)) return 0n;
            return (negative ? -1n : 1n) * 10n ** BigInt(places);
          }
          const factor = 10n ** BigInt(places);
          const quotient = args[0] / factor;
          const remainder = args[0] % factor;
          const doubled = (remainder < 0n ? -remainder : remainder) * 2n;
          if (!negative && doubled >= factor) return (quotient + 1n) * factor;
          if (negative && doubled > factor) return (quotient - 1n) * factor;
          return quotient * factor;
        }
        const digits = Number(args[1] ?? 0);
        if (!Number.isSafeInteger(digits)) throw new QueryExecutionError('ROUND digits must be a safe integer');
        const factor = 10 ** digits;
        if (digits >= 0) {
          if (!Number.isFinite(factor)) return args[0];
          const scaled = args[0] * factor;
          if (!Number.isFinite(scaled)) return args[0];
          return Math.round(scaled) / factor;
        }
        if (factor === 0) return args[0] < 0 || Object.is(args[0], -0) ? -0 : 0;
        return Math.round(args[0] * factor) / factor;
      }
      case 'sqrt': return Math.sqrt(Number(args[0]));
      case 'power': {
        const [base, exponent] = args;
        const integral = (item) => typeof item === 'bigint' || (typeof item === 'number' && Number.isInteger(item));
        if (integral(base) && integral(exponent)) {
          const e = typeof exponent === 'bigint' ? exponent : BigInt(exponent);
          if (e >= 0n && e <= 1024n) {
            return (typeof base === 'bigint' ? base : BigInt(base)) ** e;
          }
          return Number(base) ** Number(exponent);
        }
        if (typeof base === 'bigint' || typeof exponent === 'bigint') {
          throw new QueryExecutionError('Cannot apply power() to a bigint and a non-integer value');
        }
        return base ** exponent;
      }
      case 'mod': return arithmetic('%', args[0], args[1]);
      default: throw new QueryExecutionError(`Unsupported SQL function: ${name}`);
    }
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

export { QueryExecutor as SqlExecutor, QueryExecutor as Executor };
export default QueryExecutor;
