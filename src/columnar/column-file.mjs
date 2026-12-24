// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { BloomFilter } from '../storage/bloom.mjs';
import { crc32c } from '../storage/crc32.mjs';
import {
  COLUMN_TYPES,
  decodeColumn,
  encodeColumn,
} from './encodings.mjs';
import { assertOptions, syncDirectory } from '../common/utils.mjs';

const FILE_MAGIC = Object.freeze([0x41, 0x47, 0x43, 0x46]);
const PAGE_MAGIC = Object.freeze([0x41, 0x47, 0x43, 0x50]);
const FILE_HEADER_SIZE = 16;
const PAGE_HEADER_SIZE = 24;
const FOOTER_SIZE = 32;
const FORMAT_VERSION = 1;
const MAX_UINT32 = 0xffffffff;
const MAX_METADATA_BYTES = 64 * 1024 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const ENCODING_IDS = Object.freeze({ plain: 1, rle: 2, dictionary: 3, delta: 4 });
const TYPE_IDS = Object.freeze({ int32: 1, float64: 2, string: 3, bool: 4 });
/** @type {Map<string, Set<ColumnFileReader>>} */
const OPEN_READERS = new Map();

export const DEFAULT_ROW_GROUP_SIZE = 16_384;
export const DEFAULT_PAGE_SIZE = 1024;
export const COLUMN_FILE_HEADER_SIZE = FILE_HEADER_SIZE;
export const COLUMN_FILE_FOOTER_SIZE = FOOTER_SIZE;
export const COLUMN_PAGE_HEADER_SIZE = PAGE_HEADER_SIZE;
export const COLUMN_FILE_MAGIC = Uint8Array.from(FILE_MAGIC);
export const COLUMN_PAGE_MAGIC = Uint8Array.from(PAGE_MAGIC);

/** @typedef {'int32'|'float64'|'string'|'bool'} ColumnType */
/** @typedef {{ name: string, type: ColumnType }} ColumnDefinition */
/** @typedef {{ min: any, max: any, nullCount: number, distinctEstimate: number, hasNaN?: boolean }} ZoneMap */
/** @typedef {{ offset: number, size: number, startRow: number, rowCount: number, encoding: string, checksum: number }} PageHandle */
/** @typedef {{ zoneMap: ZoneMap, bloomFilter: string|null, pages: PageHandle[], rawSize: number, compressedSize: number }} ColumnMetadata */
/** @typedef {{ index: number, startRow: number, rowCount: number, columns: Record<string, ColumnMetadata> }} RowGroupMetadata */

export class ColumnFileFormatError extends Error {
  /** @param {string} message @param {{cause?:unknown}} [options] */
  constructor(message, options) {
    super(message, options);
    this.name = 'ColumnFileFormatError';
  }
}

export class ColumnChecksumError extends ColumnFileFormatError {
  /**
   * @param {string} blockType
   * @param {number} offset
   * @param {number} expected
   * @param {number} actual
   * @param {{rowGroup?:number,column?:string}} [details={}]
   */
  constructor(blockType, offset, expected, actual, details = {}) {
    super(`Column file ${blockType} checksum mismatch at offset ${offset}: expected ${expected}, got ${actual}`);
    this.name = 'ColumnChecksumError';
    this.blockType = blockType;
    this.offset = offset;
    this.expected = expected;
    this.actual = actual;
    this.rowGroup = details.rowGroup;
    this.column = details.column;
  }
}

export const ColumnarChecksumError = ColumnChecksumError;
export const ColumnarFormatError = ColumnFileFormatError;

/** @param {unknown} value @param {string} name @returns {asserts value is string} */
function assertPath(value, name = 'column file path') {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} must be a non-empty string`);
}

/** @param {unknown} value @param {string} name @param {boolean} [allowZero=false] @returns {number} */
function safeInteger(value, name, allowZero = false) {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new RangeError(`${name} must be ${allowZero ? 'a non-negative' : 'a positive'} safe integer`);
  }
  return value;
}

/** @param {Uint8Array} bytes @param {number} offset @returns {DataView} */
function viewAt(bytes, offset = 0) {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, bytes.byteLength - offset);
}

/** @param {Uint8Array} bytes @param {number[]} magic @param {string} kind */
function checkMagic(bytes, magic, kind) {
  for (let index = 0; index < magic.length; index += 1) {
    if (bytes[index] !== magic[index]) throw new ColumnFileFormatError(`Invalid ${kind} magic`);
  }
}

/** @param {Uint8Array[]} chunks @returns {Uint8Array} */
function concatenate(chunks) {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

/** @param {any} value @param {any} other @returns {number|null} */
function compareValues(value, other) {
  if (value === null || value === undefined || other === null || other === undefined) return null;
  if ((typeof value === 'number' && Number.isNaN(value))
    || (typeof other === 'number' && Number.isNaN(other))) return null;
  if (typeof value === 'boolean' && typeof other === 'boolean') {
    return value === other ? 0 : value ? 1 : -1;
  }
  if (value === other || (Object.is(value, other) && typeof value !== 'number')) return 0;
  if (Object.is(value, -0) && Object.is(other, 0) || Object.is(value, 0) && Object.is(other, -0)) return 0;
  return value < other ? -1 : value > other ? 1 : null;
}

/** @param {any} value @returns {any} */
function jsonReplacer(value) {
  if (typeof value !== 'number') return value;
  if (Number.isNaN(value)) return { $number: 'NaN' };
  if (value === Infinity) return { $number: 'Infinity' };
  if (value === -Infinity) return { $number: '-Infinity' };
  if (Object.is(value, -0)) return { $number: '-0' };
  return value;
}

/** @param {string} metadata @returns {any} */
function parseMetadata(metadata) {
  return JSON.parse(metadata, (_key, value) => {
    if (value !== null && typeof value === 'object' && Object.keys(value).length === 1
      && typeof value.$number === 'string') {
      if (value.$number === 'NaN') return NaN;
      if (value.$number === 'Infinity') return Infinity;
      if (value.$number === '-Infinity') return -Infinity;
      if (value.$number === '-0') return -0;
    }
    return value;
  });
}

/** @param {any} value @returns {any} */
function freezeMetadata(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) freezeMetadata(value[key]);
  return value;
}

/** @param {unknown} schema @returns {ColumnDefinition[]} */
function normalizeSchema(schema) {
  let input = schema;
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    input = Object.entries(input).map(([name, type]) => ({ name, type }));
  }
  if (!Array.isArray(input) || input.length === 0) throw new TypeError('column file schema must be a non-empty array or type map');
  const names = new Set();
  return input.map((column) => {
    if (typeof column === 'string') throw new TypeError('schema columns must include a name and type');
    if (column === null || typeof column !== 'object' || typeof column.name !== 'string'
      || column.name.length === 0 || !COLUMN_TYPES.includes(column.type)) {
      throw new TypeError('each schema column must have a non-empty name and a supported type');
    }
    if (names.has(column.name)) throw new RangeError(`duplicate column name: ${column.name}`);
    names.add(column.name);
    return Object.freeze({ name: column.name, type: column.type });
  });
}

/** @param {any} value @param {ColumnType} type @returns {Uint8Array} */
function bloomKey(value, type) {
  const normalized = type === 'float64' && Object.is(value, -0) ? 0 : value;
  return encodeColumn([normalized], type, { encoding: 'plain' });
}

/** @param {any[]} values @param {ColumnType} type @returns {ZoneMap} */
function buildZoneMap(values, type) {
  let min = null;
  let max = null;
  let nullCount = 0;
  let hasNaN = false;
  const distinct = new Set();
  for (const value of values) {
    if (value === null || value === undefined) {
      nullCount += 1;
      continue;
    }
    if (type === 'float64' && Number.isNaN(value)) {
      hasNaN = true;
      continue;
    }
    const key = type === 'float64' && Object.is(value, -0) ? 0 : value;
    distinct.add(key);
    if (min === null || compareValues(value, min) < 0) min = value;
    if (max === null || compareValues(value, max) > 0) max = value;
  }
  const result = { min, max, nullCount, distinctEstimate: distinct.size + (hasNaN ? 1 : 0) };
  if (type === 'float64') result.hasNaN = hasNaN;
  return result;
}

/** @param {any[]} values @param {ColumnType} type @returns {number} */
function rawColumnSize(values, type) {
  let size = Math.ceil(values.length / 8);
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (type === 'int32') size += 4;
    else if (type === 'float64') size += 8;
    else if (type === 'bool') size += 1;
    else size += 4 + Buffer.byteLength(value, 'utf8');
  }
  return size;
}

/** @param {ZoneMap} zoneMap @param {string} op @param {any} value @param {number} rowCount @returns {boolean} */
function comparisonMayMatch(zoneMap, op, value, rowCount) {
  if (op === 'is null') return zoneMap.nullCount > 0;
  if (op === 'is not null') return zoneMap.nullCount < rowCount;
  if (op === '=' && value === null) return zoneMap.nullCount > 0;
  if ((op === '!=' || op === '<>') && value === null) return zoneMap.nullCount < rowCount;
  if (value === null || value === undefined) return false;
  if (op === 'in' || op === 'not in') {
    const values = value;
    if (op === 'in') return values.some((candidate) => comparisonMayMatch(zoneMap, '=', candidate, rowCount));
    if (zoneMap.nullCount === 0 && zoneMap.hasNaN !== true && zoneMap.min !== null
      && compareValues(zoneMap.min, zoneMap.max) === 0
      && values.some((candidate) => compareValues(zoneMap.min, candidate) === 0)) return false;
    return true;
  }
  if (zoneMap.min === null || zoneMap.max === null) return false;
  if (op === '=') {
    return compareValues(zoneMap.min, value) <= 0 && compareValues(zoneMap.max, value) >= 0;
  }
  if (op === '!=' || op === '<>') {
    return !(zoneMap.nullCount === 0 && zoneMap.distinctEstimate === 1
      && compareValues(zoneMap.min, zoneMap.max) === 0 && compareValues(zoneMap.min, value) === 0);
  }
  if (op === '<') return compareValues(zoneMap.min, value) < 0;
  if (op === '<=') return compareValues(zoneMap.min, value) <= 0;
  if (op === '>') return compareValues(zoneMap.max, value) > 0;
  if (op === '>=') return compareValues(zoneMap.max, value) >= 0;
  return true;
}

/** @param {string} operator @returns {string} */
function normalizeOperator(operator) {
  if (typeof operator !== 'string') throw new TypeError('predicate operator must be a string');
  const normalized = operator.toLocaleLowerCase('en-US').replaceAll('_', ' ').replace(/\s+/g, ' ').trim();
  const operators = Object.assign(Object.create(null), {
    '=': '=', '==': '=', eq: '=', '$eq': '=',
    '!=': '!=', '<>': '!=', ne: '!=', '$ne': '!=',
    '<': '<', lt: '<', '$lt': '<',
    '<=': '<=', lte: '<=', le: '<=', '$lte': '<=', '$le': '<=',
    '>': '>', gt: '>', '$gt': '>',
    '>=': '>=', gte: '>=', ge: '>=', '$gte': '>=', '$ge': '>=',
    in: 'in', $in: 'in', 'not in': 'not in', $nin: 'not in',
    'is null': 'is null', isnull: 'is null', $isnull: 'is null',
    'is not null': 'is not null', notnull: 'is not null', $notnull: 'is not null',
  });
  const result = operators[normalized];
  if (result === undefined) throw new RangeError(`unsupported predicate operator: ${operator}`);
  return result;
}

/** @param {any} predicate @returns {any} */
function normalizePredicate(predicate) {
  const ancestors = new Set();
  const visit = (value, depth) => {
    if (depth > 128) throw new RangeError('predicate nesting exceeds 128 levels');
    if (value === null || value === undefined) return null;
    if (typeof value === 'function') return value;
    if (typeof value !== 'object') throw new TypeError('predicate must be an object, array, function, or null');
    if (ancestors.has(value)) throw new RangeError('predicate must not contain cycles');
    ancestors.add(value);
    try {
      if (Array.isArray(value)) return { kind: 'and', predicates: value.map((child) => visit(child, depth + 1)) };
      if (Array.isArray(value.and)) return { kind: 'and', predicates: value.and.map((child) => visit(child, depth + 1)) };
      if (Array.isArray(value.or)) return { kind: 'or', predicates: value.or.map((child) => visit(child, depth + 1)) };
      if (value.not !== undefined) return { kind: 'not', predicate: visit(value.not, depth + 1) };
      const column = value.column ?? value.field ?? value.name;
      if (column !== undefined) {
        if (typeof column !== 'string') throw new TypeError('predicate column must be a string');
        const op = normalizeOperator(value.op ?? value.operator ?? (value.value === null ? 'is null' : '='));
        let expected = value.value;
        if (op === 'in' || op === 'not in') {
          if (expected === null || expected === undefined || typeof expected === 'string'
            || typeof expected[Symbol.iterator] !== 'function') {
            throw new TypeError(`${op} predicate value must be an iterable`);
          }
          expected = Array.from(expected);
        }
        return { kind: 'compare', column, op, value: expected };
      }
      const entries = Object.entries(value);
      if (entries.length === 0) return null;
      return {
        kind: 'and',
        predicates: entries.flatMap(([name, condition]) => {
          if (condition !== null && typeof condition === 'object' && !Array.isArray(condition)) {
            return Object.entries(condition).map(([operator, expected]) => visit({ column: name, op: operator, value: expected }, depth + 1));
          }
          return [visit({ column: name, op: condition === null ? 'is null' : '=', value: condition }, depth + 1)];
        }),
      };
    } finally {
      ancestors.delete(value);
    }
  };
  return visit(predicate, 0);
}

/** @param {any} predicate @param {Set<string>} names */
function validatePredicateColumns(predicate, names) {
  if (predicate === null || typeof predicate === 'function') return;
  if (predicate.kind === 'compare') {
    if (!names.has(predicate.column)) throw new RangeError(`unknown predicate column: ${predicate.column}`);
    return;
  }
  if (predicate.kind === 'not') validatePredicateColumns(predicate.predicate, names);
  else for (const child of predicate.predicates) validatePredicateColumns(child, names);
}

/** @param {any} predicate @param {Set<string>} [output=new Set()] @returns {Set<string>} */
function predicateColumns(predicate, output = new Set()) {
  if (predicate === null || typeof predicate === 'function') return output;
  if (predicate.kind === 'compare') output.add(predicate.column);
  else if (predicate.kind === 'not') predicateColumns(predicate.predicate, output);
  else for (const child of predicate.predicates) predicateColumns(child, output);
  return output;
}

/** @param {any} predicate @param {Record<string, any>} row @returns {boolean|null} */
function evaluatePredicate(predicate, row) {
  if (predicate === null) return true;
  if (typeof predicate === 'function') return predicate(row) === true;
  if (predicate.kind === 'and') {
    let unknown = false;
    for (const child of predicate.predicates) {
      const result = evaluatePredicate(child, row);
      if (result === false) return false;
      if (result === null) unknown = true;
    }
    return unknown ? null : true;
  }
  if (predicate.kind === 'or') {
    let unknown = false;
    for (const child of predicate.predicates) {
      const result = evaluatePredicate(child, row);
      if (result === true) return true;
      if (result === null) unknown = true;
    }
    return unknown ? null : false;
  }
  if (predicate.kind === 'not') {
    const result = evaluatePredicate(predicate.predicate, row);
    return result === null ? null : !result;
  }
  const actual = row[predicate.column];
  const op = predicate.op;
  const expected = predicate.value;
  if (op === 'is null') return actual === null || actual === undefined;
  if (op === 'is not null') return actual !== null && actual !== undefined;
  if (op === '=' && expected === null) return actual === null || actual === undefined;
  if (op === '!=' && expected === null) return actual !== null && actual !== undefined;
  if (actual === null || actual === undefined || expected === null || expected === undefined) return null;
  if (op === 'in' || op === 'not in') {
    let unknown = false;
    for (const candidate of expected) {
      if (candidate === null || candidate === undefined) {
        unknown = true;
        continue;
      }
      if (compareValues(actual, candidate) === 0) return op === 'in' ? true : false;
    }
    if (unknown) return null;
    return op === 'in' ? false : true;
  }
  const comparison = compareValues(actual, expected);
  if (comparison === null) return null;
  switch (op) {
    case '=': return comparison === 0;
    case '!=': return comparison !== 0;
    case '<': return comparison < 0;
    case '<=': return comparison <= 0;
    case '>': return comparison > 0;
    case '>=': return comparison >= 0;
    default: return null;
  }
}

/**
 * @param {RowGroupMetadata} rowGroup
 * @param {any} predicate
 * @returns {boolean}
 */
export function rowGroupMayMatch(rowGroup, predicate) {
  const normalized = normalizePredicate(predicate);
  if (normalized === null || typeof normalized === 'function') return true;
  const names = new Set(Object.keys(rowGroup.columns));
  validatePredicateColumns(normalized, names);
  return inspectRowGroup(rowGroup, normalized, null).matches;
}

export const mayMatchRowGroup = rowGroupMayMatch;

/** @param {ZoneMap} zoneMap @param {any} predicate @param {number} rowCount @returns {boolean} */
export function zoneMapMayMatch(zoneMap, predicate, rowCount) {
  const normalized = normalizePredicate(predicate);
  if (normalized === null || typeof normalized === 'function' || normalized.kind !== 'compare') return true;
  return comparisonMayMatch(zoneMap, normalized.op, normalized.value, rowCount);
}

/**
 * @param {RowGroupMetadata} rowGroup
 * @param {any} predicate
 * @param {Map<string, BloomFilter>|null} blooms
 * @returns {{matches:boolean, reason:string|null, column?:string}}
 */
function inspectRowGroup(rowGroup, predicate, blooms) {
  if (predicate === null || typeof predicate === 'function') return { matches: true, reason: null };
  if (predicate.kind === 'and') {
    let bloomReason = null;
    for (const child of predicate.predicates) {
      const result = inspectRowGroup(rowGroup, child, blooms);
      if (!result.matches && result.reason === 'zoneMap') return result;
      if (!result.matches) bloomReason = result;
    }
    return bloomReason ?? { matches: true, reason: null };
  }
  if (predicate.kind === 'or') {
    for (const child of predicate.predicates) {
      if (inspectRowGroup(rowGroup, child, blooms).matches) return { matches: true, reason: null };
    }
    return { matches: false, reason: 'zoneMap' };
  }
  if (predicate.kind === 'not') return { matches: true, reason: null };
  const metadata = rowGroup.columns[predicate.column];
  if (!comparisonMayMatch(metadata.zoneMap, predicate.op, predicate.value, rowGroup.rowCount)) {
    return { matches: false, reason: 'zoneMap', column: predicate.column };
  }
  if (metadata.bloomFilter !== null && blooms !== null && predicate.op === '=' && predicate.value !== null) {
    const key = `${rowGroup.index}:${predicate.column}`;
    let filter = blooms.get(key);
    if (filter === undefined) {
      try {
        filter = BloomFilter.deserialize(Buffer.from(metadata.bloomFilter, 'base64'));
      } catch (error) {
        throw new ColumnFileFormatError(`invalid Bloom filter for row group ${rowGroup.index}, column ${predicate.column}`, { cause: error });
      }
      blooms.set(key, filter);
    }
    const type = rowGroup.columnTypes?.[predicate.column];
    if (type !== undefined) {
      let key;
      try {
        key = bloomKey(predicate.value, type);
      } catch (error) {
        if (!(error instanceof TypeError) && !(error instanceof RangeError)) throw error;
        return { matches: true, reason: null };
      }
      if (!filter.mightContain(key)) return { matches: false, reason: 'bloom', column: predicate.column };
    }
  }
  return { matches: true, reason: null };
}

/** @param {{ read: Function }} file @param {number} offset @param {number} length @returns {Promise<Buffer>} */
async function readExact(file, offset, length) {
  const output = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const result = await file.read(output, read, length - read, offset + read);
    if (result.bytesRead === 0) throw new ColumnFileFormatError(`truncated column file at offset ${offset + read}`);
    read += result.bytesRead;
  }
  return output;
}

/** @param {Buffer} contents */
function memoryFile(contents) {
  return {
    detached: true,
    async read(output, offset, length, position) {
      const bytesRead = Math.max(0, Math.min(length, contents.length - position));
      contents.copy(output, offset, position, position + bytesRead);
      return { bytesRead, buffer: output };
    },
    async close() {},
  };
}

/** @param {string} path */
async function detachReaders(path) {
  const readers = OPEN_READERS.get(resolve(path));
  if (readers === undefined || readers.size === 0) return false;
  await Promise.all([...readers].map((reader) => reader._detach()));
  return true;
}

export class ColumnFileWriter {
  /**
   * @param {string} filePath
   * @param {ColumnDefinition[]|Record<string,ColumnType>} schema
   * @param {{rowGroupSize?:number,pageSize?:number,encoding?:string|Record<string,string>,bloomFilters?:boolean|string[]|Record<string,boolean>,bloomFalsePositiveRate?:number}} [options={}]
   */
  constructor(filePath, schema, options = {}) {
    assertPath(filePath);
    assertOptions(options, 'ColumnFileWriter options');
    this._path = filePath;
    this._schema = normalizeSchema(schema);
    this._rowGroupSize = safeInteger(options.rowGroupSize ?? DEFAULT_ROW_GROUP_SIZE, 'rowGroupSize');
    this._pageSize = safeInteger(options.pageSize ?? DEFAULT_PAGE_SIZE, 'pageSize');
    if (this._rowGroupSize > MAX_UINT32 || this._pageSize > MAX_UINT32) {
      throw new RangeError('rowGroupSize and pageSize must fit in unsigned 32-bit fields');
    }
    this._encoding = options.encoding ?? 'auto';
    if (typeof this._encoding !== 'string' && (this._encoding === null || typeof this._encoding !== 'object')) {
      throw new TypeError('encoding must be a name or a column-to-encoding map');
    }
    this._bloomFilters = options.bloomFilters ?? false;
    if (typeof this._bloomFilters !== 'boolean' && !Array.isArray(this._bloomFilters)
      && (this._bloomFilters === null || typeof this._bloomFilters !== 'object')) {
      throw new TypeError('bloomFilters must be a boolean, column array, or column map');
    }
    const rate = options.bloomFalsePositiveRate ?? 0.01;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || rate >= 1) {
      throw new RangeError('bloomFalsePositiveRate must be between zero and one');
    }
    this._bloomFalsePositiveRate = rate;
    this._rows = [];
    this._rowGroups = [];
    this._chunks = [];
    this._rowCount = 0;
    this._offset = FILE_HEADER_SIZE;
    this._rawSize = 0;
    this._finished = false;
    this._finishPromise = null;
  }

  get path() { return this._path; }
  get filePath() { return this._path; }
  get rowCount() { return this._rowCount; }
  get rowGroups() { return this._rowGroups.length; }
  get finished() { return this._finished; }

  /** @param {string} name @returns {boolean} */
  _bloomEnabled(name) {
    if (typeof this._bloomFilters === 'boolean') return this._bloomFilters;
    if (Array.isArray(this._bloomFilters)) return this._bloomFilters.includes(name);
    return Object.hasOwn(this._bloomFilters, name) && this._bloomFilters[name] === true;
  }

  /** @param {string} name @returns {string} */
  _encodingFor(name) {
    if (typeof this._encoding === 'string') return this._encoding;
    return Object.hasOwn(this._encoding, name) ? this._encoding[name] : 'auto';
  }

  /** @param {Record<string,any>} row @returns {ColumnFileWriter} */
  addRow(row) {
    if (this._finished) throw new Error('cannot add rows after ColumnFileWriter.finish()');
    if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new TypeError('column file rows must be objects');
    this._rows.push(row);
    this._rowCount += 1;
    if (this._rows.length === this._rowGroupSize) this._flushRowGroup();
    return this;
  }

  add(row) { return this.addRow(row); }
  append(row) { return this.addRow(row); }

  /** @param {Iterable<Record<string,any>>} rows @returns {ColumnFileWriter} */
  addRows(rows) {
    if (rows === null || rows === undefined || typeof rows[Symbol.iterator] !== 'function') {
      throw new TypeError('rows must be iterable');
    }
    for (const row of rows) this.addRow(row);
    return this;
  }

  appendAll(rows) { return this.addRows(rows); }

  /** @param {Iterable<Record<string,any>>} rows @returns {ColumnFileWriter} */
  writeRowGroup(rows) {
    if (this._finished) throw new Error('cannot write a row group after finish()');
    if (this._rows.length !== 0) throw new Error('finish the pending row group before writing an explicit row group');
    const input = Array.from(rows);
    if (input.length === 0) return this;
    if (input.length > this._rowGroupSize) throw new RangeError('explicit row group exceeds rowGroupSize');
    for (const row of input) this.addRow(row);
    if (this._rows.length !== 0) this._flushRowGroup();
    return this;
  }

  _flushRowGroup() {
    if (this._rows.length === 0) return;
    const rows = this._rows;
    const index = this._rowGroups.length;
    const startRow = this._rowCount - rows.length;
    /** @type {Record<string,ColumnMetadata>} */
    const columnMetadata = Object.create(null);
    const columnTypes = Object.create(null);
    for (const definition of this._schema) {
      const { name, type } = definition;
      const values = rows.map((row) => row[name] ?? null);
      const pages = [];
      let compressedSize = 0;
      for (let pageStart = 0; pageStart < rows.length; pageStart += this._pageSize) {
        const pageValues = values.slice(pageStart, pageStart + this._pageSize);
        const payload = encodeColumn(pageValues, type, { encoding: this._encodingFor(name) });
        const encodingId = payload[6];
        const encoding = Object.entries(ENCODING_IDS).find(([, id]) => id === encodingId)[0];
        const page = new Uint8Array(PAGE_HEADER_SIZE + payload.length);
        page.set(PAGE_MAGIC, 0);
        page[4] = FORMAT_VERSION;
        page[5] = payload[5];
        page[6] = encodingId;
        const view = viewAt(page);
        view.setUint32(8, pageValues.length, true);
        view.setUint32(12, payload.length, true);
        view.setUint32(16, payload.length, true);
        const checksum = crc32c(payload);
        view.setUint32(20, checksum, true);
        page.set(payload, PAGE_HEADER_SIZE);
        pages.push({
          offset: this._offset,
          size: page.length,
          startRow: pageStart,
          rowCount: pageValues.length,
          encoding,
          checksum,
        });
        this._chunks.push(page);
        this._offset += page.length;
        compressedSize += page.length;
      }
      let bloom = null;
      if (this._bloomEnabled(name)) {
        let valueCount = 0;
        for (const value of values) {
          if (value !== null && !(typeof value === 'number' && Number.isNaN(value))) valueCount += 1;
        }
        bloom = new BloomFilter(Math.max(1, valueCount), this._bloomFalsePositiveRate);
        for (const value of values) {
          if (value !== null && !(typeof value === 'number' && Number.isNaN(value))) {
            bloom.add(bloomKey(value, type));
          }
        }
      }
      const rawSize = rawColumnSize(values, type);
      this._rawSize += rawSize;
      columnMetadata[name] = {
        zoneMap: buildZoneMap(values, type),
        bloomFilter: bloom === null ? null : Buffer.from(bloom.serialize()).toString('base64'),
        pages,
        rawSize,
        compressedSize,
      };
      columnTypes[name] = type;
    }
    this._rowGroups.push({ index, startRow, rowCount: rows.length, columns: columnMetadata, columnTypes });
    this._rows = [];
  }

  /** @returns {Promise<object>} */
  finish() {
    if (this._finishPromise === null) {
      this._finished = true;
      this._finishPromise = this._finish();
    }
    return this._finishPromise;
  }

  async _finish() {
    this._flushRowGroup();
    const metadataOffset = this._offset;
    const metadata = {
      version: FORMAT_VERSION,
      schema: this._schema,
      rowCount: this._rowCount,
      rowGroupSize: this._rowGroupSize,
      pageSize: this._pageSize,
      rawSize: this._rawSize,
      rowGroups: this._rowGroups,
    };
    const metadataBytes = textEncoder.encode(JSON.stringify(metadata, (_key, value) => jsonReplacer(value)));
    const footer = new Uint8Array(FOOTER_SIZE);
    const footerView = viewAt(footer);
    footerView.setBigUint64(0, BigInt(metadataOffset), true);
    footerView.setUint32(8, metadataBytes.length, true);
    footerView.setUint32(12, crc32c(metadataBytes), true);
    footer.set(FILE_MAGIC, 16);
    footer[20] = FORMAT_VERSION;
    footerView.setUint32(24, FOOTER_SIZE, true);
    footerView.setUint32(28, crc32c(footer.subarray(0, 28)), true);
    const header = new Uint8Array(FILE_HEADER_SIZE);
    header.set(FILE_MAGIC, 0);
    header[4] = FORMAT_VERSION;
    viewAt(header).setUint16(6, FILE_HEADER_SIZE, true);
    viewAt(header).setUint32(8, this._pageSize, true);
    viewAt(header).setUint32(12, this._rowGroupSize, true);
    const output = concatenate([header, ...this._chunks, metadataBytes, footer]);
    const temporaryPath = join(dirname(this._path), `.${basename(this._path)}.${process.pid}.${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await fs.open(temporaryPath, 'wx');
      await handle.writeFile(output);
      await handle.sync();
      await handle.close();
      handle = undefined;
      try {
        await fs.rename(temporaryPath, this._path);
      } catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)
          || !await detachReaders(this._path)) throw error;
        await fs.rename(temporaryPath, this._path);
      }
      await syncDirectory(dirname(this._path));
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return Object.freeze({
      filePath: this._path,
      fileSize: output.length,
      rowCount: this._rowCount,
      rowGroupCount: this._rowGroups.length,
      pageCount: this._rowGroups.reduce((total, group) => total + Object.values(group.columns)
        .reduce((count, column) => count + column.pages.length, 0), 0),
      rawSize: this._rawSize,
      compressedSize: output.length,
      compressionRatio: output.length === 0 ? 1 : this._rawSize / output.length,
      schema: this._schema,
      rowGroups: this._rowGroups,
    });
  }

  /**
   * @param {string} filePath
   * @param {ColumnDefinition[]|Record<string,ColumnType>} schema
   * @param {Iterable<Record<string,any>>} rows
   * @param {object} [options={}]
   * @returns {Promise<object>}
   */
  static async write(filePath, schema, rows, options = {}) {
    const writer = new ColumnFileWriter(filePath, schema, options);
    writer.addRows(rows);
    return writer.finish();
  }
}

/** @param {any} metadata @param {number} fileSize @param {number} metadataOffset @returns {any} */
function validateMetadata(metadata, fileSize, metadataOffset) {
  if (metadata === null || typeof metadata !== 'object' || metadata.version !== FORMAT_VERSION
    || !Array.isArray(metadata.schema) || !Array.isArray(metadata.rowGroups)) {
    throw new ColumnFileFormatError('invalid column file metadata');
  }
  let schema;
  try {
    schema = normalizeSchema(metadata.schema);
  } catch (error) {
    throw new ColumnFileFormatError('invalid column file schema', { cause: error });
  }
  safeInteger(metadata.rowCount, 'metadata rowCount', true);
  safeInteger(metadata.rowGroupSize, 'metadata rowGroupSize');
  safeInteger(metadata.pageSize, 'metadata pageSize');
  safeInteger(metadata.rawSize, 'metadata rawSize', true);
  let startRow = 0;
  let calculatedRawSize = 0;
  const names = new Set(schema.map((column) => column.name));
  for (let index = 0; index < metadata.rowGroups.length; index += 1) {
    const group = metadata.rowGroups[index];
    if (group === null || typeof group !== 'object' || group.index !== index || group.startRow !== startRow) {
      throw new ColumnFileFormatError('row groups are not contiguous');
    }
    safeInteger(group.rowCount, 'row group rowCount');
    if (group.rowCount > metadata.rowGroupSize || group.columns === null || typeof group.columns !== 'object'
      || group.columnTypes === null || typeof group.columnTypes !== 'object') {
      throw new ColumnFileFormatError('invalid row group metadata');
    }
    if (Object.keys(group.columns).length !== names.size) throw new ColumnFileFormatError('row group is missing columns');
    for (const definition of schema) {
      const column = group.columns[definition.name];
      if (column === null || typeof column !== 'object' || group.columnTypes[definition.name] !== definition.type
        || !Array.isArray(column.pages)) throw new ColumnFileFormatError(`invalid metadata for column ${definition.name}`);
      const zone = column.zoneMap;
      if (zone === null || typeof zone !== 'object') throw new ColumnFileFormatError('missing column zone map');
      safeInteger(zone.nullCount, 'zone map nullCount', true);
      safeInteger(zone.distinctEstimate, 'zone map distinctEstimate', true);
      if (zone.nullCount > group.rowCount || zone.distinctEstimate > group.rowCount - zone.nullCount
        || (zone.min === null) !== (zone.max === null)
        || (zone.min === null && zone.nullCount !== group.rowCount && zone.hasNaN !== true)) {
        throw new ColumnFileFormatError('inconsistent column zone map');
      }
      safeInteger(column.rawSize, 'column rawSize', true);
      safeInteger(column.compressedSize, 'column compressedSize', true);
      calculatedRawSize += column.rawSize;
      let pageStart = 0;
      let pageBytes = 0;
      for (const page of column.pages) {
        safeInteger(page.offset, 'page offset', true);
        safeInteger(page.size, 'page size');
        safeInteger(page.startRow, 'page startRow', true);
        safeInteger(page.rowCount, 'page rowCount');
        safeInteger(page.checksum, 'page checksum', true);
        if (page.startRow !== pageStart || page.rowCount > metadata.pageSize || page.size < PAGE_HEADER_SIZE
          || page.offset < FILE_HEADER_SIZE || page.offset > metadataOffset - page.size
          || !Object.hasOwn(ENCODING_IDS, page.encoding) || page.checksum > 0xffffffff) {
          throw new ColumnFileFormatError('invalid column page handle');
        }
        pageStart += page.rowCount;
        pageBytes += page.size;
      }
      if (pageStart !== group.rowCount || pageBytes !== column.compressedSize) {
        throw new ColumnFileFormatError('column pages do not cover the row group');
      }
      if (column.bloomFilter !== null && typeof column.bloomFilter !== 'string') {
        throw new ColumnFileFormatError('invalid serialized Bloom filter');
      }
    }
    startRow += group.rowCount;
  }
  if (startRow !== metadata.rowCount || calculatedRawSize !== metadata.rawSize) {
    throw new ColumnFileFormatError('file totals do not match row group metadata');
  }
  if (metadataOffset > fileSize - FOOTER_SIZE) throw new ColumnFileFormatError('metadata offset is outside the file');
  return { ...metadata, schema };
}

/** @param {string[]} columns @param {Record<string, any[]>} decoded @param {number} index */
function materializeRow(columns, decoded, index) {
  const row = {};
  for (const name of columns) {
    const value = decoded[name][index];
    if (name === '__proto__') Object.defineProperty(row, name, { value, enumerable: true, configurable: true, writable: true });
    else row[name] = value;
  }
  return row;
}

export class ColumnFileReader {
  /** @param {string} filePath @returns {Promise<ColumnFileReader>} */
  static async open(filePath) {
    assertPath(filePath);
    const file = await fs.open(filePath, 'r');
    try {
      const stat = await file.stat();
      if (stat.size < FILE_HEADER_SIZE + FOOTER_SIZE) throw new ColumnFileFormatError('column file is too short');
      const header = await readExact(file, 0, FILE_HEADER_SIZE);
      checkMagic(header, FILE_MAGIC, 'column file header');
      if (header[4] !== FORMAT_VERSION || header[5] !== 0 || viewAt(header).getUint16(6, true) !== FILE_HEADER_SIZE) {
        throw new ColumnFileFormatError('unsupported column file header');
      }
      const footerOffset = stat.size - FOOTER_SIZE;
      const footer = await readExact(file, footerOffset, FOOTER_SIZE);
      checkMagic(footer.subarray(16), FILE_MAGIC, 'column file footer');
      if (footer[20] !== FORMAT_VERSION || footer[21] !== 0 || footer[22] !== 0 || footer[23] !== 0
        || viewAt(footer).getUint32(24, true) !== FOOTER_SIZE) {
        throw new ColumnFileFormatError('unsupported column file footer');
      }
      const expectedFooterCrc = viewAt(footer).getUint32(28, true);
      const actualFooterCrc = crc32c(footer.subarray(0, 28));
      if (expectedFooterCrc !== actualFooterCrc) {
        throw new ColumnChecksumError('footer', footerOffset, expectedFooterCrc, actualFooterCrc);
      }
      const offsetValue = viewAt(footer).getBigUint64(0, true);
      const metadataLength = viewAt(footer).getUint32(8, true);
      if (offsetValue > BigInt(Number.MAX_SAFE_INTEGER)) throw new ColumnFileFormatError('metadata offset exceeds the safe integer range');
      const metadataOffset = Number(offsetValue);
      if (metadataOffset < FILE_HEADER_SIZE || metadataOffset > footerOffset - metadataLength
        || metadataOffset + metadataLength !== footerOffset) {
        throw new ColumnFileFormatError('invalid metadata bounds');
      }
      if (metadataLength > MAX_METADATA_BYTES) {
        throw new ColumnFileFormatError('column file metadata exceeds the 64 MiB limit');
      }
      const metadataBytes = await readExact(file, metadataOffset, metadataLength);
      const expectedMetadataCrc = viewAt(footer).getUint32(12, true);
      const actualMetadataCrc = crc32c(metadataBytes);
      if (expectedMetadataCrc !== actualMetadataCrc) {
        throw new ColumnChecksumError('metadata', metadataOffset, expectedMetadataCrc, actualMetadataCrc);
      }
      let metadata;
      try {
        metadata = parseMetadata(textDecoder.decode(metadataBytes));
      } catch (error) {
        throw new ColumnFileFormatError('invalid column file metadata JSON', { cause: error });
      }
      metadata = validateMetadata(metadata, stat.size, metadataOffset);
      if (metadata.pageSize !== viewAt(header).getUint32(8, true)
        || metadata.rowGroupSize !== viewAt(header).getUint32(12, true)) {
        throw new ColumnFileFormatError('header options do not match metadata');
      }
      return new ColumnFileReader(filePath, file, stat.size, metadata, metadataOffset);
    } catch (error) {
      await file.close();
      if (error instanceof ColumnFileFormatError) throw error;
      if (error instanceof RangeError || error instanceof TypeError) {
        throw new ColumnFileFormatError(error.message, { cause: error });
      }
      throw error;
    }
  }

  constructor(filePath, file, fileSize, metadata, metadataOffset) {
    this._path = filePath;
    this._file = file;
    this._fileSize = fileSize;
    this._metadata = freezeMetadata(metadata);
    this._metadataOffset = metadataOffset;
    this._blooms = new Map();
    this._stats = {
      rowGroupsSkipped: 0,
      rowGroupsRead: 0,
      pagesRead: 0,
      pageChecksumsVerified: 0,
      bloomSkips: 0,
      rowsScanned: 0,
      rowsReturned: 0,
      columnsMaterialized: 0,
    };
    this._lastScanStats = { ...this._stats };
    this._pendingReads = new Set();
    this._detachPromise = null;
    this._closePromise = null;
    const key = resolve(filePath);
    let readers = OPEN_READERS.get(key);
    if (readers === undefined) {
      readers = new Set();
      OPEN_READERS.set(key, readers);
    }
    readers.add(this);
  }

  get path() { return this._path; }
  get filePath() { return this._path; }
  get fileSize() { return this._fileSize; }
  get closed() { return this._file === null; }
  get schema() { return this._metadata.schema.map((column) => ({ ...column })); }
  get rowCount() { return this._metadata.rowCount; }
  get metadata() { return this._metadata; }
  get rowGroups() { return this._metadata.rowGroups; }
  get rowGroupMetadata() { return this._metadata.rowGroups; }
  get stats() { return { ...this._stats }; }
  get lastScanStats() { return { ...this._lastScanStats }; }

  get pageHandles() {
    return this._metadata.rowGroups.flatMap((group) => Object.entries(group.columns).flatMap(([name, column]) => (
      column.pages.map((page) => ({ ...page, rowGroup: group.index, column: name }))
    )));
  }

  async _detach() {
    if (this._file === null || this._file.detached === true) return;
    if (this._detachPromise !== null) return this._detachPromise;
    this._detachPromise = (async () => {
      await Promise.all([...this._pendingReads]);
      const file = this._file;
      if (file === null || file.detached === true) return;
      const contents = await readExact(file, 0, this._fileSize);
      await file.close();
      this._file = memoryFile(contents);
    })();
    try {
      await this._detachPromise;
    } catch (error) {
      this._detachPromise = null;
      throw error;
    }
  }

  _requireOpen() {
    if (this._file === null || this._closePromise !== null) throw new Error('ColumnFileReader is closed');
  }

  /** @param {string} name @returns {ColumnDefinition} */
  _definition(name) {
    const definition = this._metadata.schema.find((column) => column.name === name);
    if (definition === undefined) throw new RangeError(`unknown column: ${name}`);
    return definition;
  }

  /** @param {RowGroupMetadata} group @param {string} name @param {PageHandle} page @returns {Promise<any[]>} */
  async _readPage(group, name, page) {
    if (this._detachPromise !== null) await this._detachPromise;
    this._requireOpen();
    const pending = readExact(this._file, page.offset, page.size);
    this._pendingReads.add(pending);
    let stored;
    try {
      stored = await pending;
    } finally {
      this._pendingReads.delete(pending);
    }
    checkMagic(stored, PAGE_MAGIC, 'column page');
    if (stored[4] !== FORMAT_VERSION || stored[7] !== 0) throw new ColumnFileFormatError('unsupported column page header');
    const view = viewAt(stored);
    const payloadLength = view.getUint32(16, true);
    if (view.getUint32(8, true) !== page.rowCount || view.getUint32(12, true) !== payloadLength
      || payloadLength !== page.size - PAGE_HEADER_SIZE || stored[6] !== ENCODING_IDS[page.encoding]) {
      throw new ColumnFileFormatError('column page header does not match its metadata');
    }
    const type = this._definition(name).type;
    if (stored[5] !== TYPE_IDS[type]) throw new ColumnFileFormatError('column page type does not match the schema');
    const payload = stored.subarray(PAGE_HEADER_SIZE);
    const expected = view.getUint32(20, true);
    const actual = crc32c(payload);
    this._stats.pageChecksumsVerified += 1;
    if (expected !== actual || expected !== page.checksum) {
      throw new ColumnChecksumError('page', page.offset, expected, actual, { rowGroup: group.index, column: name });
    }
    this._stats.pagesRead += 1;
    let values;
    try {
      values = decodeColumn(payload, type);
    } catch (error) {
      throw new ColumnFileFormatError(`cannot decode row group ${group.index}, column ${name}`, { cause: error });
    }
    if (values.length !== page.rowCount) throw new ColumnFileFormatError('decoded page row count mismatch');
    return values;
  }

  /**
   * @param {RowGroupMetadata} group
   * @param {string} name
   * @param {number[]|null} [selection=null]
   * @returns {Promise<any[]>}
   */
  async _readColumn(group, name, selection = null) {
    const metadata = group.columns[name];
    const output = new Array(group.rowCount).fill(null);
    let selectedOffset = 0;
    for (const page of metadata.pages) {
      let pageSelectionStart = 0;
      if (selection !== null) {
        while (selectedOffset < selection.length && selection[selectedOffset] < page.startRow) selectedOffset += 1;
        if (selectedOffset >= selection.length || selection[selectedOffset] >= page.startRow + page.rowCount) continue;
        pageSelectionStart = selectedOffset;
        const pageEnd = page.startRow + page.rowCount;
        while (selectedOffset < selection.length && selection[selectedOffset] < pageEnd) selectedOffset += 1;
      }
      const values = await this._readPage(group, name, page);
      if (selection === null) {
        for (let index = 0; index < values.length; index += 1) output[page.startRow + index] = values[index];
      } else {
        for (let index = pageSelectionStart; index < selectedOffset; index += 1) {
          const selected = selection[index];
          output[selected] = values[selected - page.startRow];
        }
      }
    }
    this._stats.columnsMaterialized += 1;
    return output;
  }

  /**
   * @param {number} index
   * @param {string[]} [columns]
   * @returns {Promise<Record<string,any>[]>}
   */
  async readRowGroup(index, columns = undefined) {
    this._requireOpen();
    if (!Number.isInteger(index) || index < 0 || index >= this._metadata.rowGroups.length) {
      throw new RangeError('row group index is out of range');
    }
    const selected = columns ?? this._metadata.schema.map((column) => column.name);
    if (!Array.isArray(selected)) throw new TypeError('columns must be an array');
    for (const name of selected) this._definition(name);
    const group = this._metadata.rowGroups[index];
    const decoded = Object.create(null);
    for (const name of selected) decoded[name] = await this._readColumn(group, name);
    const rows = new Array(group.rowCount);
    for (let index = 0; index < group.rowCount; index += 1) rows[index] = materializeRow(selected, decoded, index);
    return rows;
  }

  /** @param {string} name @returns {Promise<any[]>} */
  async readColumn(name) {
    this._requireOpen();
    this._definition(name);
    const output = [];
    for (const group of this._metadata.rowGroups) {
      const values = await this._readColumn(group, name);
      for (const value of values) output.push(value);
    }
    return output;
  }

  /**
   * @param {{columns?:string[],predicate?:any,where?:any,limit?:number,offset?:number}|any} [options={}]
   * @param {string[]} [selectedColumns]
   * @returns {Promise<Record<string,any>[]>}
   */
  async scan(options = {}, selectedColumns = undefined) {
    this._requireOpen();
    if (typeof options === 'function' || Array.isArray(options)
      || (options !== null && typeof options === 'object'
        && !Object.keys(options).some((key) => ['columns', 'predicate', 'where', 'limit', 'offset'].includes(key)))) {
      options = { predicate: options, columns: selectedColumns };
    }
    assertOptions(options, 'scan options');
    const before = { ...this._stats };
    const selected = options.columns ?? this._metadata.schema.map((column) => column.name);
    if (!Array.isArray(selected) || new Set(selected).size !== selected.length) {
      throw new TypeError('scan columns must be an array without duplicates');
    }
    for (const name of selected) this._definition(name);
    const predicate = normalizePredicate(options.predicate ?? options.where ?? null);
    const names = new Set(this._metadata.schema.map((column) => column.name));
    validatePredicateColumns(predicate, names);
    const limit = options.limit ?? Infinity;
    const offset = options.offset ?? 0;
    if (limit !== Infinity) safeInteger(limit, 'scan limit', true);
    safeInteger(offset, 'scan offset', true);
    const requiredColumns = typeof predicate === 'function'
      ? this._metadata.schema.map((column) => column.name)
      : [...predicateColumns(predicate)];
    const output = [];
    let skippedRows = 0;
    for (const group of this._metadata.rowGroups) {
      if (output.length >= limit) break;
      const inspection = inspectRowGroup(group, predicate, this._blooms);
      if (!inspection.matches) {
        this._stats.rowGroupsSkipped += 1;
        if (inspection.reason === 'bloom') this._stats.bloomSkips += 1;
        continue;
      }
      this._stats.rowGroupsRead += 1;
      this._stats.rowsScanned += group.rowCount;
      const decoded = Object.create(null);
      for (const name of requiredColumns) decoded[name] = await this._readColumn(group, name);
      const selection = [];
      if (predicate === null) {
        for (let index = 0; index < group.rowCount; index += 1) selection.push(index);
      } else {
        for (let index = 0; index < group.rowCount; index += 1) {
          const row = Object.create(null);
          for (const name of requiredColumns) row[name] = decoded[name][index];
          if (typeof predicate === 'function') {
            if (await predicate(row, group.startRow + index) === true) selection.push(index);
          } else if (evaluatePredicate(predicate, row) === true) selection.push(index);
        }
      }
      for (const name of selected) {
        if (!Object.hasOwn(decoded, name)) decoded[name] = await this._readColumn(group, name, selection);
      }
      for (const index of selection) {
        if (skippedRows < offset) {
          skippedRows += 1;
          continue;
        }
        if (output.length >= limit) break;
        output.push(materializeRow(selected, decoded, index));
      }
    }
    this._stats.rowsReturned += output.length;
    this._lastScanStats = Object.fromEntries(Object.keys(this._stats).map((key) => [key, this._stats[key] - before[key]]));
    return output;
  }

  /** @param {object} [options={}] @returns {AsyncGenerator<Record<string,any>>} */
  async *iterate(options = {}) {
    for (const row of await this.scan(options)) yield row;
  }

  rows(options = {}) { return this.scan(options); }

  async verifyChecksum() {
    this._requireOpen();
    for (const group of this._metadata.rowGroups) {
      for (const definition of this._metadata.schema) {
        await this._readColumn(group, definition.name);
        const metadata = group.columns[definition.name];
        if (metadata.bloomFilter !== null) {
          try {
            BloomFilter.deserialize(Buffer.from(metadata.bloomFilter, 'base64'));
          } catch (error) {
            throw new ColumnFileFormatError(`invalid Bloom filter for row group ${group.index}, column ${definition.name}`, { cause: error });
          }
        }
      }
    }
    return true;
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    this._closePromise = (async () => {
      if (this._detachPromise !== null) await this._detachPromise;
      const file = this._file;
      if (file === null) return;
      await Promise.allSettled([...this._pendingReads]);
      await file.close();
      this._file = null;
      const key = resolve(this._path);
      const readers = OPEN_READERS.get(key);
      readers?.delete(this);
      if (readers?.size === 0) OPEN_READERS.delete(key);
    })();
    try {
      await this._closePromise;
    } finally {
      this._closePromise = null;
    }
  }
}

export const ColumnarWriter = ColumnFileWriter;
export const ColumnarReader = ColumnFileReader;
export const ColumnStoreWriter = ColumnFileWriter;
export const ColumnStoreReader = ColumnFileReader;

/** @param {string} filePath @param {ColumnDefinition[]|Record<string,ColumnType>} schema @param {Iterable<Record<string,any>>} rows @param {object} [options={}] */
export async function writeColumnFile(filePath, schema, rows, options = {}) {
  return ColumnFileWriter.write(filePath, schema, rows, options);
}

/** @param {string} filePath @returns {Promise<ColumnFileReader>} */
export async function openColumnFile(filePath) {
  return ColumnFileReader.open(filePath);
}

export default ColumnFileReader;
