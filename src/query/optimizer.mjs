import { astToSql, parse } from './sql-parser.mjs';

/** @typedef {object} Expression */
/** @typedef {object} SelectStatement */
/** @typedef {{ name: string, qualifier?: string|null, table?: string|null, type?: string,
 * nullable?: boolean, source?: string|null, column?: object|null, expression?: Expression|null }} OutputColumn */

const DEFAULT_SCAN_ROWS = 1000;
const COMPARISONS = new Set(['=', '!=', '<>', '<', '<=', '>', '>=']);
const AGGREGATE_FUNCTIONS = new Set([
  'avg', 'count', 'max', 'min', 'sum', 'stddev', 'stddev_pop', 'stddev_samp',
  'var_pop', 'var_samp', 'variance', 'array_agg', 'string_agg', 'bool_and', 'bool_or',
]);

/** @param {unknown} value @returns {value is object} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {string} */
function nameKey(value) {
  return String(value).toLocaleLowerCase('en-US');
}

/** @param {number} value @param {number} [minimum=0] @param {number} [maximum=1] @returns {number} */
function clamp(value, minimum = 0, maximum = 1) {
  return Number.isFinite(value) ? Math.min(maximum, Math.max(minimum, value)) : minimum;
}

/** @param {unknown} value @returns {unknown} */
function comparable(value) {
  return value instanceof Date ? value.getTime() : value;
}

/** @param {unknown} left @param {unknown} right @returns {number} */
function compareValues(left, right) {
  const a = comparable(left);
  const b = comparable(right);
  if (a === b) return 0;
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    try {
      const bigA = typeof a === 'bigint' ? a : BigInt(a);
      const bigB = typeof b === 'bigint' ? b : BigInt(b);
      return bigA === bigB ? 0 : bigA < bigB ? -1 : 1;
    } catch {
    }
  }
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return 0;
  return a < b ? -1 : 1;
}

/** @param {unknown} value @returns {string} */
function valueKey(value) {
  const actual = comparable(value);
  if (typeof actual === 'bigint' || (typeof actual === 'number' && Number.isInteger(actual))) {
    return `number:${BigInt(actual)}`;
  }
  return `${typeof actual}:${String(actual)}`;
}

/** @param {unknown} lower @param {unknown} upper @param {unknown} value @returns {number} */
function rangeFraction(lower, upper, value) {
  const a = comparable(lower);
  const b = comparable(upper);
  const point = comparable(value);
  if (typeof a === 'number' && typeof b === 'number' && typeof point === 'number' && b !== a) {
    return clamp((point - a) / (b - a));
  }
  if (typeof a === 'bigint' && typeof b === 'bigint' && typeof point === 'bigint' && b !== a) {
    return clamp(Number(point - a) / Number(b - a));
  }
  if (typeof a === 'string' && typeof b === 'string' && typeof point === 'string' && a !== b) {
    const length = Math.max(a.length, b.length, point.length, 1);
    const encode = (text) => {
      let result = 0;
      for (let index = 0; index < length; index += 1) {
        result += (text.codePointAt(index) ?? 0) / (0x110000 ** (index + 1));
      }
      return result;
    };
    const low = encode(a);
    const high = encode(b);
    return high === low ? 0.5 : clamp((encode(point) - low) / (high - low));
  }
  return 0.5;
}

/** @param {unknown} value @returns {boolean} */
function isLiteral(value) {
  return isObject(value) && ['NumberLiteral', 'StringLiteral', 'BooleanLiteral', 'NullLiteral'].includes(value.type);
}

/** @param {unknown} value @returns {Expression} */
function literal(value) {
  if (value === null || value === undefined) return { type: 'NullLiteral' };
  if (typeof value === 'number' || typeof value === 'bigint') return { type: 'NumberLiteral', value, raw: String(value) };
  if (typeof value === 'string') return { type: 'StringLiteral', value };
  if (typeof value === 'boolean') return { type: 'BooleanLiteral', value };
  throw new TypeError(`Unsupported literal value: ${String(value)}`);
}

/** @param {Expression} expression @returns {unknown} */
function literalValue(expression) {
  return expression.type === 'NullLiteral' ? null : expression.value;
}

/** @param {string} name @returns {object} */
function identifier(name) {
  return { type: 'Identifier', name, quoted: false, quote: null };
}

/** @param {string} name @returns {Expression} */
function columnReference(name) {
  return {
    type: 'ColumnRef',
    name: { type: 'QualifiedName', parts: name.split('.').map(identifier) },
  };
}

/** @param {Expression} expression @returns {string} */
function expressionName(expression) {
  if (expression.type === 'ColumnRef') return expression.name.parts.at(-1).name;
  if (expression.type === 'FunctionCall') return expression.name.parts.at(-1).name;
  return expression.type;
}

/** @param {Expression} expression @returns {string} */
function referenceName(expression) {
  return expression.name.parts.map((part) => nameKey(part.name)).join('.');
}

/** @param {Expression} expression @returns {string} */
function unqualifiedReferenceName(expression) {
  return nameKey(expression.name.parts.at(-1).name);
}

/** @param {Expression} expression @returns {string|null} */
function referenceQualifier(expression) {
  return expression.name.parts.length > 1
    ? nameKey(expression.name.parts.at(-2).name)
    : null;
}

/**
 * Equi-depth histogram over non-null values. Frequencies are row counts, while
 * selectivity methods return fractions of the non-null population.
 */
export class EquiDepthHistogram {
  /**
   * @param {unknown[]|{ buckets?: object[], values?: unknown[], bucketCount?: number,
   * totalCount?: number, rowCount?: number, nullCount?: number, distinctCount?: number,
   * valueFrequencies?: Map<unknown, number>|Object<string, number> }} [input=[]]
   * @param {number} [bucketCount=16]
   */
  constructor(input = [], bucketCount = 16) {
    if (!Number.isInteger(bucketCount) || bucketCount < 1) {
      throw new RangeError('Histogram bucket count must be a positive integer');
    }
    const options = Array.isArray(input) ? null : input;
    const values = options?.values ?? (Array.isArray(input) ? input : null);
    /** @type {Map<string, { value: unknown, frequency: number }>} */
    this.valueFrequencies = new Map();
    this.rowCount = 0;
    this.nullCount = 0;
    this.totalCount = 0;
    this.buckets = [];
    this.boundaries = [];
    this.bucketBoundaries = this.boundaries;
    this.frequencies = [];
    this._distinctCount = options?.distinctCount ?? null;

    if (values !== null && values !== undefined) {
      this._buildFromValues(values, options?.bucketCount ?? bucketCount);
    } else if (options?.buckets) {
      this._buildFromBuckets(options);
    } else {
      throw new TypeError('EquiDepthHistogram requires values or bucket descriptors');
    }
    this.distinctCount = this.estimateNDV();
    this.ndv = this.distinctCount;
  }

  /** @param {unknown[]} values @param {number} [bucketCount=16] @returns {EquiDepthHistogram} */
  static fromValues(values, bucketCount = 16) {
    return new EquiDepthHistogram(values, bucketCount);
  }

  /** @param {object[]} buckets @param {object} [options={}] @returns {EquiDepthHistogram} */
  static fromBuckets(buckets, options = {}) {
    return new EquiDepthHistogram({ ...options, buckets });
  }

  /** @param {unknown[]} values @param {number} bucketCount */
  _buildFromValues(values, bucketCount) {
    if (!Array.isArray(values)) throw new TypeError('Histogram values must be an array');
    this.rowCount = values.length;
    const nonNull = values.filter((value) => value !== null && value !== undefined);
    this.nullCount = values.length - nonNull.length;
    this.totalCount = nonNull.length;
    nonNull.sort(compareValues);
    for (const value of nonNull) {
      const key = valueKey(value);
      const entry = this.valueFrequencies.get(key);
      if (entry) entry.frequency += 1;
      else this.valueFrequencies.set(key, { value, frequency: 1 });
    }
    if (nonNull.length === 0) return;

    let start = 0;
    while (start < nonNull.length) {
      const remainingValues = nonNull.length - start;
      const remainingBuckets = Math.max(1, bucketCount - this.buckets.length);
      let end = Math.min(nonNull.length, start + Math.ceil(remainingValues / remainingBuckets));
      while (end < nonNull.length && compareValues(nonNull[end - 1], nonNull[end]) === 0) end += 1;
      const distinctValues = new Set();
      for (let index = start; index < end; index += 1) distinctValues.add(valueKey(nonNull[index]));
      this.buckets.push({
        lower: nonNull[start],
        upper: nonNull[end - 1],
        frequency: end - start,
        distinctCount: distinctValues.size,
      });
      start = end;
    }
    this._refreshArrays();
  }

  /** @param {object} options */
  _buildFromBuckets(options) {
    if (!Array.isArray(options.buckets)) throw new TypeError('Histogram buckets must be an array');
    this.buckets = options.buckets.map((bucket) => {
      const lower = bucket.lower ?? bucket.min;
      const upper = bucket.upper ?? bucket.max;
      const frequency = Number(bucket.frequency ?? bucket.count);
      if (lower === undefined || upper === undefined || compareValues(lower, upper) > 0) {
        throw new RangeError('Histogram bucket boundaries must be ordered');
      }
      if (!Number.isFinite(frequency) || frequency < 0) {
        throw new RangeError('Histogram bucket frequencies must be non-negative');
      }
      return {
        lower,
        upper,
        frequency,
        distinctCount: clamp(Math.trunc(bucket.distinctCount ?? bucket.ndv ?? 1), 1, Math.max(1, frequency)),
      };
    }).sort((left, right) => compareValues(left.lower, right.lower));
    this.totalCount = options.totalCount ?? this.buckets.reduce((sum, bucket) => sum + bucket.frequency, 0);
    this.rowCount = options.rowCount ?? this.totalCount + (options.nullCount ?? 0);
    this.nullCount = options.nullCount ?? Math.max(0, this.rowCount - this.totalCount);
    if (options.valueFrequencies instanceof Map) {
      for (const [value, frequency] of options.valueFrequencies) {
        this.valueFrequencies.set(valueKey(value), { value, frequency: Number(frequency) });
      }
    } else if (isObject(options.valueFrequencies)) {
      for (const [value, frequency] of Object.entries(options.valueFrequencies)) {
        this.valueFrequencies.set(valueKey(value), { value, frequency: Number(frequency) });
      }
    }
    this._refreshArrays();
  }

  _refreshArrays() {
    this.boundaries = this.buckets.map((bucket) => bucket.upper);
    this.bucketBoundaries = this.boundaries;
    this.frequencies = this.buckets.map((bucket) => bucket.frequency);
  }

  /** @returns {number} */
  estimateNDV() {
    if (this._distinctCount !== null && this._distinctCount !== undefined) {
      return Math.max(0, Number(this._distinctCount));
    }
    if (this.valueFrequencies.size > 0) return this.valueFrequencies.size;
    return this.buckets.reduce((sum, bucket) => sum + Math.min(bucket.frequency, bucket.distinctCount), 0);
  }

  /** @returns {number} */
  estimateDistinct() {
    return this.estimateNDV();
  }

  /** @param {unknown} value @returns {number} */
  _equalityFrequency(value) {
    const exact = this.valueFrequencies.get(valueKey(value));
    if (exact) return exact.frequency;
    if (this.valueFrequencies.size > 0) return 0;
    const bucket = this.buckets.find((candidate) =>
      compareValues(value, candidate.lower) >= 0 && compareValues(value, candidate.upper) <= 0);
    if (!bucket) return 0;
    return bucket.frequency / Math.max(1, bucket.distinctCount);
  }

  /** @param {unknown} value @returns {number} */
  _lessThanFrequency(value) {
    let result = 0;
    for (const bucket of this.buckets) {
      if (compareValues(value, bucket.lower) <= 0) continue;
      if (compareValues(value, bucket.upper) > 0) {
        result += bucket.frequency;
        continue;
      }
      if (compareValues(value, bucket.upper) === 0) {
        result += Math.max(0, bucket.frequency - this._bucketEqualityFrequency(bucket, value));
        continue;
      }
      if (bucket.distinctCount === 1 || compareValues(bucket.lower, bucket.upper) === 0) continue;
      result += bucket.frequency * rangeFraction(bucket.lower, bucket.upper, value);
    }
    return clamp(result, 0, this.totalCount);
  }

  /** @param {object} bucket @param {unknown} value @returns {number} */
  _bucketEqualityFrequency(bucket, value) {
    const exact = this.valueFrequencies.get(valueKey(value));
    if (exact) return exact.frequency;
    return bucket.frequency / Math.max(1, bucket.distinctCount);
  }

  /** @param {unknown} value @returns {number} */
  equals(value) {
    return this.totalCount === 0 || value === null || value === undefined
      ? 0
      : clamp(this._equalityFrequency(value) / this.totalCount);
  }

  /** @param {unknown} value @returns {number} */
  lessThan(value) {
    return this.totalCount === 0 ? 0 : clamp(this._lessThanFrequency(value) / this.totalCount);
  }

  /** @param {unknown} value @returns {number} */
  lessThanOrEqual(value) {
    return clamp(this.lessThan(value) + this.equals(value));
  }

  /** @param {unknown} value @returns {number} */
  greaterThan(value) {
    return clamp(1 - this.lessThanOrEqual(value));
  }

  /** @param {unknown} value @returns {number} */
  greaterThanOrEqual(value) {
    return clamp(1 - this.lessThan(value));
  }

  /** @param {unknown} lower @param {unknown} upper @returns {number} */
  between(lower, upper) {
    if (lower === null || upper === null || lower === undefined || upper === undefined) return 0;
    if (compareValues(lower, upper) > 0) return 0;
    return clamp(this.lessThanOrEqual(upper) - this.lessThan(lower));
  }

  /** @param {unknown[]} values @returns {number} */
  in(values) {
    if (!Array.isArray(values)) throw new TypeError('IN selectivity expects an array');
    const seen = new Set();
    let result = 0;
    for (const value of values) {
      const key = valueKey(value);
      if (value === null || value === undefined || seen.has(key)) continue;
      seen.add(key);
      result += this.equals(value);
    }
    return clamp(result);
  }

  /**
   * @param {string} operator
   * @param {unknown} [value]
   * @param {unknown} [upper]
   * @returns {number}
   */
  selectivity(operator, value, upper) {
    switch (String(operator).toUpperCase()) {
      case '=':
      case 'EQ': return this.equals(value);
      case '!=':
      case '<>':
      case 'NE': return clamp(1 - this.equals(value));
      case '<':
      case 'LT': return this.lessThan(value);
      case '<=':
      case 'LE': return this.lessThanOrEqual(value);
      case '>':
      case 'GT': return this.greaterThan(value);
      case '>=':
      case 'GE': return this.greaterThanOrEqual(value);
      case 'BETWEEN': return this.between(value, upper);
      case 'NOT BETWEEN': return clamp(1 - this.between(value, upper));
      case 'IN': return this.in(value);
      case 'NOT IN': return clamp(1 - this.in(value));
      default: throw new RangeError(`Unsupported histogram operator: ${operator}`);
    }
  }

  /** @param {string} operator @param {unknown} [value] @param {unknown} [upper] @returns {number} */
  estimateSelectivity(operator, value, upper) {
    return this.selectivity(operator, value, upper);
  }

  /** @param {string} operator @param {unknown} [value] @param {unknown} [upper] @returns {number} */
  getSelectivity(operator, value, upper) {
    return this.selectivity(operator, value, upper);
  }
}

export class CatalogError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'CatalogError';
  }
}

/** Schema and statistics registry used by planning and cardinality estimation. */
export class Catalog {
  /** @param {object[]|Object<string, object>|{ tables?: object[]|Object<string, object> }} [tables=[]] */
  constructor(tables = []) {
    this.tables = new Map();
    const source = isObject(tables) && 'tables' in tables ? tables.tables : tables;
    if (Array.isArray(source)) {
      for (const table of source) this.addTable(table);
    } else if (isObject(source)) {
      for (const [name, table] of Object.entries(source)) this.addTable(name, table);
    } else {
      throw new TypeError('Catalog tables must be an array or object');
    }
  }

  /**
   * @param {string|object} name
   * @param {object} [definition={}]
   * @returns {object}
   */
  addTable(name, definition = {}) {
    const tableDefinition = isObject(name) ? name : definition;
    const tableName = isObject(name) ? name.name : name;
    if (typeof tableName !== 'string' || tableName.length === 0) {
      throw new CatalogError('A table must have a non-empty name');
    }
    const key = nameKey(tableName);
    if (this.tables.has(key)) throw new CatalogError(`Table already exists: ${tableName}`);
    const columnDefinitions = tableDefinition.columns ?? [];
    const entries = Array.isArray(columnDefinitions)
      ? columnDefinitions.map((column) => typeof column === 'string' ? [column, {}] : [column.name, column])
      : Object.entries(columnDefinitions);
    const columns = entries.map(([columnName, value]) => {
      const column = typeof value === 'string' ? { type: value } : value;
      let histogram = column.histogram ?? column.stats?.histogram ?? null;
      if (histogram && !(histogram instanceof EquiDepthHistogram)) {
        histogram = Array.isArray(histogram)
          ? new EquiDepthHistogram(histogram, column.bucketCount ?? 16)
          : new EquiDepthHistogram(histogram);
      }
      if (!histogram && Array.isArray(column.values)) {
        histogram = new EquiDepthHistogram(column.values, column.bucketCount ?? 16);
      }
      return {
        ...column,
        name: String(columnName),
        type: String(column.type ?? 'UNKNOWN'),
        nullable: column.nullable ?? !column.notNull,
        nullFraction: clamp(column.nullFraction ?? column.stats?.nullFraction ?? (histogram?.rowCount ? histogram.nullCount / histogram.rowCount : 0)),
        distinctCount: Math.max(0, column.distinctCount ?? column.ndv ?? column.stats?.distinctCount ?? histogram?.estimateNDV() ?? 1),
        histogram,
      };
    });
    const names = new Set();
    for (const column of columns) {
      if (!column.name || names.has(nameKey(column.name))) {
        throw new CatalogError(`Duplicate or empty column in table ${tableName}: ${column.name}`);
      }
      names.add(nameKey(column.name));
    }
    const primaryKeyDefinition = tableDefinition.primaryKey ?? tableDefinition.primaryKeys ?? [];
    const primaryKey = (Array.isArray(primaryKeyDefinition) ? primaryKeyDefinition : [primaryKeyDefinition])
      .map((column) => typeof column === 'string' ? column : column.name);
    const normalizeIndexColumns = (index) => {
      const columns = index.columns ?? (index.column ? [index.column] : []);
      return Array.isArray(columns) ? [...columns] : [columns];
    };
    const indexes = (tableDefinition.indexes ?? []).map((index, position) => ({
      name: index.name ?? `${key}_${position + 1}_idx`,
      columns: normalizeIndexColumns(index),
      unique: Boolean(index.unique),
      type: index.type ?? 'btree',
    }));
    const rowCount = Number(tableDefinition.rowCount ?? tableDefinition.rows ?? tableDefinition.cardinality ?? DEFAULT_SCAN_ROWS);
    if (!Number.isFinite(rowCount) || rowCount < 0) throw new CatalogError(`Invalid row count for ${tableName}`);
    const table = {
      ...tableDefinition,
      name: tableName,
      rowCount,
      columns,
      columnMap: new Map(columns.map((column) => [nameKey(column.name), column])),
      primaryKey,
      indexes,
    };
    for (const columnName of primaryKey) {
      if (!table.columnMap.has(nameKey(columnName))) throw new CatalogError(`Unknown primary-key column ${tableName}.${columnName}`);
    }
    for (const index of indexes) {
      if (index.columns.length === 0) throw new CatalogError(`Index ${index.name} has no columns`);
      for (const columnName of index.columns) {
        if (!table.columnMap.has(nameKey(columnName))) throw new CatalogError(`Unknown indexed column ${tableName}.${columnName}`);
      }
    }
    this.tables.set(key, table);
    return table;
  }

  /** @param {string|object} name @param {object} [definition={}] @returns {object} */
  registerTable(name, definition = {}) {
    return this.addTable(name, definition);
  }

  /** @param {string} name @returns {object|undefined} */
  getTable(name) {
    return this.tables.get(nameKey(name));
  }

  /** @param {string} name @returns {object} */
  requireTable(name) {
    const table = this.getTable(name);
    if (!table) throw new CatalogError(`Unknown table: ${name}`);
    return table;
  }

  /** @param {string} name @returns {boolean} */
  hasTable(name) {
    return this.tables.has(nameKey(name));
  }

  /** @param {string} tableName @param {string} columnName @returns {object|undefined} */
  getColumn(tableName, columnName) {
    return this.getTable(tableName)?.columnMap.get(nameKey(columnName));
  }

  /** @param {string} tableName @param {string|object} index @returns {object} */
  addIndex(tableName, index) {
    const table = this.requireTable(tableName);
    const normalized = typeof index === 'string' ? { columns: [index] } : index;
    if (!isObject(normalized)) throw new TypeError('Index definition must be a column name or object');
    const normalizedColumns = Array.isArray(normalized.columns)
      ? [...normalized.columns]
      : normalized.columns ? [normalized.columns] : [];
    for (const column of normalizedColumns) {
      if (!table.columnMap.has(nameKey(column))) throw new CatalogError(`Unknown indexed column ${tableName}.${column}`);
    }
    const result = {
      name: normalized.name ?? `${nameKey(tableName)}_${table.indexes.length + 1}_idx`,
      columns: normalizedColumns,
      unique: Boolean(normalized.unique),
      type: normalized.type ?? 'btree',
    };
    if (result.columns.length === 0) throw new CatalogError('An index must contain at least one column');
    table.indexes.push(result);
    return result;
  }

  /** @param {string} tableName @param {string|object} index @returns {object} */
  registerIndex(tableName, index) {
    return this.addIndex(tableName, index);
  }

  /** @param {string} tableName @param {string} columnName @param {object} statistics @returns {object} */
  setColumnStatistics(tableName, columnName, statistics) {
    const column = this.getColumn(tableName, columnName);
    if (!column) throw new CatalogError(`Unknown column: ${tableName}.${columnName}`);
    if (statistics.histogram && !(statistics.histogram instanceof EquiDepthHistogram)) {
      statistics.histogram = Array.isArray(statistics.histogram)
        ? new EquiDepthHistogram(statistics.histogram, statistics.bucketCount ?? 16)
        : new EquiDepthHistogram(statistics.histogram);
    }
    Object.assign(column, statistics);
    if (statistics.nullFraction !== undefined) column.nullFraction = clamp(statistics.nullFraction);
    if (statistics.distinctCount !== undefined) column.distinctCount = Math.max(0, statistics.distinctCount);
    return column;
  }
}

export { Catalog as SchemaRegistry };

/** Base class for all logical and physical plan nodes. */
export class PlanNode {
  constructor() {
    this.type = this.constructor.name;
    this.schema = [];
    this.estimatedRows = null;
    this.selectivity = 1;
    this.cost = null;
    this.ioCost = null;
    this.cpuCost = null;
    this.physicalOperator = null;
  }
}

export class Scan extends PlanNode {
  /** @param {string} table @param {object} [options={}] */
  constructor(table, options = {}) {
    super();
    this.table = table;
    this.alias = options.alias ?? table.split('.').at(-1);
    this.columns = [...(options.columns ?? [])];
    this.schema = options.schema ?? this.columns.map((column) => ({
      name: typeof column === 'string' ? column : column.name,
      qualifier: this.alias,
      table,
      ...(typeof column === 'object' ? column : {}),
    }));
    this.predicate = options.predicate ?? null;
    this.rowCount = options.rowCount ?? null;
  }
}

export class Filter extends PlanNode {
  /** @param {PlanNode} input @param {Expression} predicate */
  constructor(input, predicate) {
    super();
    this.input = input;
    this.predicate = predicate;
    this.schema = input.schema;
  }
}

export class Project extends PlanNode {
  /** @param {PlanNode} input @param {object[]} [expressions=[]] @param {object} [options={}] */
  constructor(input, expressions = [], options = {}) {
    super();
    this.input = input;
    this.expressions = expressions.map((expression) => expression.type === 'SelectItem'
      ? expression
      : { type: 'SelectItem', expression, alias: null });
    this.columns = this.expressions;
    this.distinct = Boolean(options.distinct);
    this.alias = options.alias ?? null;
    this.schema = options.schema ?? this.expressions.map((item) => ({
      name: item.alias?.name ?? expressionName(item.expression),
      qualifier: this.alias,
      expression: item.expression,
      source: null,
    }));
  }
}

export class Join extends PlanNode {
  /** @param {PlanNode} left @param {PlanNode} right @param {string|object} [joinType='inner'] @param {Expression|null} [condition=null] */
  constructor(left, right, joinType = 'inner', condition = null) {
    super();
    const options = isObject(joinType) ? joinType : { joinType, condition };
    this.left = left;
    this.right = right;
    this.joinType = String(options.joinType ?? 'inner').toLowerCase();
    if (!['inner', 'left', 'right', 'full', 'cross'].includes(this.joinType)) {
      throw new RangeError(`Unsupported join type: ${this.joinType}`);
    }
    this.condition = options.condition ?? null;
    this.schema = [...left.schema, ...right.schema];
    this.joinAlgorithm = null;
    this.index = null;
  }
}

export class Aggregate extends PlanNode {
  /** @param {PlanNode} input @param {Expression[]|object} [groupBy=[]] @param {Expression[]} [aggregates=[]] */
  constructor(input, groupBy = [], aggregates = []) {
    super();
    const options = Array.isArray(groupBy) ? { groupBy, aggregates } : groupBy;
    this.input = input;
    this.groupBy = [...(options.groupBy ?? [])];
    this.aggregates = [...(options.aggregates ?? [])];
    this.schema = options.schema ?? [
      ...this.groupBy.map((expression) => ({ name: expressionName(expression), expression, source: null })),
      ...this.aggregates.map((expression) => ({ name: expressionName(expression), expression, source: null })),
    ];
  }
}

export class Sort extends PlanNode {
  /** @param {PlanNode} input @param {object[]} [orderBy=[]] */
  constructor(input, orderBy = []) {
    super();
    this.input = input;
    this.orderBy = orderBy;
    this.schema = input.schema;
  }
}

export class Limit extends PlanNode {
  /** @param {PlanNode} input @param {Expression|number} limit @param {Expression|number|null} [offset=null] */
  constructor(input, limit, offset = null) {
    super();
    this.input = input;
    this.limit = typeof limit === 'number' ? literal(limit) : limit;
    this.offset = typeof offset === 'number' ? literal(offset) : offset;
    this.schema = input.schema;
  }
}

export class TopN extends PlanNode {
  /** @param {PlanNode} input @param {object[]} orderBy @param {Expression|number} limit @param {Expression|number|null} [offset=null] */
  constructor(input, orderBy, limit, offset = null) {
    super();
    this.input = input;
    this.orderBy = orderBy;
    this.limit = typeof limit === 'number' ? literal(limit) : limit;
    this.offset = typeof offset === 'number' ? literal(offset) : offset;
    this.schema = input.schema;
  }
}

export class Union extends PlanNode {
  /** @param {PlanNode[]|PlanNode} inputs @param {PlanNode|boolean} [rightOrAll=true] @param {boolean|string} [allOrOperator=true] @param {string} [operator='UNION'] */
  constructor(inputs, rightOrAll = true, allOrOperator = true, operator = 'UNION') {
    super();
    if (Array.isArray(inputs)) {
      this.inputs = inputs;
      this.all = typeof rightOrAll === 'boolean' ? rightOrAll : true;
      this.operator = typeof allOrOperator === 'string'
        ? allOrOperator
        : typeof rightOrAll === 'string' ? rightOrAll : operator;
    } else {
      this.inputs = [inputs, rightOrAll];
      this.all = typeof allOrOperator === 'boolean' ? allOrOperator : true;
      this.operator = typeof allOrOperator === 'string' ? allOrOperator : operator;
    }
    this.operator = this.operator.toUpperCase();
    this.schema = this.inputs[0]?.schema ?? [];
  }
}

export class Window extends PlanNode {
  /** @param {PlanNode} input @param {Expression[]|object[]} [functions=[]] */
  constructor(input, functions = []) {
    super();
    this.input = input;
    this.functions = functions;
    this.schema = input.schema;
  }
}

export class CteRef extends PlanNode {
  /** @param {string} name @param {PlanNode|null} [definition=null] @param {object} [options={}] */
  constructor(name, definition = null, options = {}) {
    super();
    this.name = name;
    this.definition = definition;
    this.columns = [...(options.columns ?? [])];
    this.recursive = Boolean(options.recursive);
    this.schema = options.schema ?? definition?.schema ?? this.columns.map((column) => ({ name: column, qualifier: name }));
  }
}

export class Values extends PlanNode {
  /** @param {Expression[][]} rows @param {Array<string|OutputColumn>} [columns=[]] @param {object} [options={}] */
  constructor(rows, columns = [], options = {}) {
    super();
    this.rows = rows;
    this.columns = columns;
    this.schema = options.schema ?? columns.map((column) => typeof column === 'string' ? { name: column } : column);
    this.alias = options.alias ?? null;
  }
}

/** @param {PlanNode} plan @returns {PlanNode[]} */
export function planChildren(plan) {
  if (Array.isArray(plan.inputs)) return plan.inputs;
  if (plan.left && plan.right) return [plan.left, plan.right];
  if (plan.input) return [plan.input];
  return [];
}

/** @param {PlanNode} plan @returns {PlanNode} */
function clonePlan(plan) {
  return Object.assign(Object.create(Object.getPrototypeOf(plan)), plan);
}

/** @param {PlanNode} plan @param {PlanNode[]} children @returns {PlanNode} */
function withChildren(plan, children) {
  const result = clonePlan(plan);
  if (Array.isArray(plan.inputs)) result.inputs = children;
  else if (plan.left && plan.right) [result.left, result.right] = children;
  else if (plan.input) result.input = children[0];
  return result;
}

/** @param {Expression} expression @returns {Expression[]} */
function expressionChildren(expression) {
  if (!isObject(expression)) return [];
  switch (expression.type) {
    case 'BinaryExpression': return [expression.left, expression.right];
    case 'UnaryExpression': return [expression.expression];
    case 'IsNullExpression': return [expression.expression];
    case 'InExpression': return [expression.expression, ...expression.values];
    case 'BetweenExpression': return [expression.expression, expression.lower, expression.upper];
    case 'LikeExpression': return [expression.expression, expression.pattern, ...(expression.escape ? [expression.escape] : [])];
    case 'CaseExpression': return [
      ...(expression.operand ? [expression.operand] : []),
      ...expression.whenClauses.flatMap((clause) => [clause.condition, clause.result]),
      ...(expression.else ? [expression.else] : []),
    ];
    case 'CastExpression': return [expression.expression];
    case 'FunctionCall': return [
      ...expression.args,
      ...(expression.over?.type === 'WindowSpec' ? [expression.over] : []),
    ];
    case 'WindowSpec': return [
      ...expression.partitionBy,
      ...expression.orderBy,
      ...(expression.frame ? [expression.frame] : []),
    ];
    case 'OrderTerm': return [expression.expression];
    case 'WindowFrame': return [expression.start, ...(expression.end ? [expression.end] : [])];
    case 'FrameBound': return expression.value ? [expression.value] : [];
    default: return [];
  }
}

/** @param {Expression} expression @param {(node: Expression) => void} visitor */
function visitExpression(expression, visitor) {
  if (!expression) return;
  visitor(expression);
  for (const child of expressionChildren(expression)) visitExpression(child, visitor);
}

/** @param {Expression|null} expression @returns {Expression[]} */
export function collectColumnRefs(expression) {
  const references = [];
  if (expression) {
    visitExpression(expression, (node) => {
      if (node.type === 'ColumnRef') references.push(node);
    });
  }
  return references;
}

/** @param {Expression} expression @param {(node: Expression) => Expression|null} replacer @returns {Expression} */
function replaceReferences(expression, replacer) {
  if (expression.type === 'ColumnRef') {
    const replacement = replacer(expression);
    if (replacement) return replacement;
  }
  const result = { ...expression };
  switch (expression.type) {
    case 'BinaryExpression':
      result.left = replaceReferences(expression.left, replacer);
      result.right = replaceReferences(expression.right, replacer);
      break;
    case 'UnaryExpression':
    case 'IsNullExpression':
      result.expression = replaceReferences(expression.expression, replacer);
      break;
    case 'InExpression':
      result.expression = replaceReferences(expression.expression, replacer);
      result.values = expression.values.map((value) => replaceReferences(value, replacer));
      break;
    case 'BetweenExpression':
      result.expression = replaceReferences(expression.expression, replacer);
      result.lower = replaceReferences(expression.lower, replacer);
      result.upper = replaceReferences(expression.upper, replacer);
      break;
    case 'LikeExpression':
      result.expression = replaceReferences(expression.expression, replacer);
      result.pattern = replaceReferences(expression.pattern, replacer);
      if (expression.escape) result.escape = replaceReferences(expression.escape, replacer);
      break;
    case 'CaseExpression':
      if (expression.operand) result.operand = replaceReferences(expression.operand, replacer);
      result.whenClauses = expression.whenClauses.map((clause) => ({
        ...clause,
        condition: replaceReferences(clause.condition, replacer),
        result: replaceReferences(clause.result, replacer),
      }));
      if (expression.else) result.else = replaceReferences(expression.else, replacer);
      break;
    case 'CastExpression':
      result.expression = replaceReferences(expression.expression, replacer);
      break;
    case 'FunctionCall':
      result.args = expression.args.map((argument) => replaceReferences(argument, replacer));
      break;
    default:
      break;
  }
  return result;
}

/** @param {Expression|null} predicate @returns {Expression[]} */
export function splitConjuncts(predicate) {
  if (!predicate) return [];
  if (predicate.type === 'BinaryExpression' && predicate.operator === 'AND') {
    return [...splitConjuncts(predicate.left), ...splitConjuncts(predicate.right)];
  }
  return [predicate];
}

/** @param {Expression[]} predicates @returns {Expression|null} */
export function combinePredicates(predicates) {
  const present = predicates.filter(Boolean);
  if (present.length === 0) return null;
  return present.slice(1).reduce((left, right) => ({
    type: 'BinaryExpression', operator: 'AND', left, right,
  }), present[0]);
}

/** @param {OutputColumn|string} column @returns {string} */
function outputName(column) {
  return typeof column === 'string' ? column : column.name;
}

/** @param {OutputColumn|string} column @returns {string|null} */
function outputQualifier(column) {
  return typeof column === 'string' ? null : column.qualifier ?? column.table ?? null;
}

/** @param {PlanNode} plan @param {Expression} reference @returns {OutputColumn[]} */
function matchingColumns(plan, reference) {
  const qualifier = referenceQualifier(reference);
  const name = unqualifiedReferenceName(reference);
  return plan.schema.filter((column) => {
    if (nameKey(outputName(column)) !== name) return false;
    if (qualifier === null) return true;
    const candidate = outputQualifier(column);
    return candidate !== null && nameKey(candidate) === qualifier;
  });
}

/** @param {Expression|null} predicate @param {PlanNode} input @returns {boolean} */
function referencesBelongTo(predicate, input) {
  const references = collectColumnRefs(predicate);
  return references.length === 0 || references.every((reference) => matchingColumns(input, reference).length === 1);
}

/** @param {Expression} expression @returns {boolean} */
function containsWindow(expression) {
  let found = false;
  visitExpression(expression, (node) => {
    if (node.type === 'FunctionCall' && node.over) found = true;
  });
  return found;
}

/** @param {Expression} expression @returns {boolean} */
function containsAggregate(expression) {
  let found = false;
  visitExpression(expression, (node) => {
    if (node.type === 'FunctionCall' && !node.over && AGGREGATE_FUNCTIONS.has(nameKey(node.name.parts.at(-1).name))) {
      found = true;
    }
  });
  return found;
}

/** @param {Expression[]} expressions @returns {Expression[]} */
function collectAggregates(expressions) {
  const result = [];
  const seen = new Set();
  for (const expression of expressions.filter(Boolean)) {
    visitExpression(expression, (node) => {
      if (node.type !== 'FunctionCall' || node.over || !AGGREGATE_FUNCTIONS.has(nameKey(node.name.parts.at(-1).name))) return;
      const key = astToSql(node);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(node);
      }
    });
  }
  return result;
}

/** @param {Expression[]} expressions @returns {Expression[]} */
function collectWindows(expressions) {
  const result = [];
  const seen = new Set();
  for (const expression of expressions.filter(Boolean)) {
    visitExpression(expression, (node) => {
      if (node.type !== 'FunctionCall' || !node.over) return;
      const key = astToSql(node);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(node);
      }
    });
  }
  return result;
}

export class QueryPlannerError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'QueryPlannerError';
  }
}

/** Converts parser SELECT AST nodes into relational algebra. */
export class LogicalPlanner {
  /** @param {Catalog|null|{ catalog?: Catalog|null }} [catalog=null] */
  constructor(catalog = null) {
    this.catalog = catalog instanceof Catalog || catalog === null
      ? catalog
      : catalog.catalog ?? null;
    this.ctes = new Map();
  }

  /** @param {SelectStatement|string} ast @returns {PlanNode} */
  plan(ast) {
    const statement = typeof ast === 'string' ? parse(ast) : ast;
    if (statement?.type === 'Explain') return this.plan(statement.statement);
    if (statement?.type !== 'Select') {
      throw new QueryPlannerError('LogicalPlanner expects a parsed SELECT statement');
    }
    this.ctes = new Map();
    return this.planSelect(statement, []);
  }

  /**
   * @param {SelectStatement} ast
   * @param {PlanNode[]} outerScopes
   * @returns {PlanNode}
   */
  planSelect(ast, outerScopes) {
    if (ast.with) this.planCtes(ast.with, outerScopes);
    let plan = ast.from ? this.planTableFactor(ast.from, outerScopes) : new Values([[]]);
    let scope = plan;

    for (const join of ast.joins) {
      const right = this.planTableFactor(join.table, outerScopes);
      let condition = join.condition;
      if (join.using.length > 0) {
        const leftQualifier = scope.schema.map(outputQualifier).find(Boolean);
        const rightQualifier = right.schema.map(outputQualifier).find(Boolean) ?? join.table.alias?.name;
        condition = combinePredicates(join.using.map((column) => ({
          type: 'BinaryExpression',
          operator: '=',
          left: columnReference(`${leftQualifier}.${column.name}`),
          right: columnReference(`${rightQualifier}.${column.name}`),
        })));
      }
      if (condition) this.validateExpression(condition, [scope, right, ...outerScopes]);
      plan = new Join(scope, right, join.joinType, condition);
      scope = plan;
    }

    if (ast.where) {
      this.validateExpression(ast.where, [scope, ...outerScopes]);
      plan = new Filter(plan, ast.where);
    }

    const selectExpressions = ast.columns.map((item) => item.expression);
    const aggregates = collectAggregates([...selectExpressions, ast.having, ...ast.orderBy.map((term) => term.expression)]);
    if (ast.groupBy.length > 0 || aggregates.length > 0) {
      for (const expression of ast.groupBy) this.validateExpression(expression, [scope, ...outerScopes]);
      plan = new Aggregate(plan, { groupBy: ast.groupBy, aggregates, schema: scope.schema });
    }

    if (ast.having) {
      this.validateExpression(ast.having, [scope, ...outerScopes]);
      plan = new Filter(plan, ast.having);
    }

    const windows = collectWindows([...selectExpressions, ...ast.orderBy.map((term) => term.expression)]);
    if (windows.length > 0) plan = new Window(plan, windows);

    const items = this.expandStars(ast.columns, scope);
    for (const item of items) this.validateExpression(item.expression, [scope, ...outerScopes]);
    const outputSchema = items.map((item) => {
      const sourceColumns = collectColumnRefs(item.expression);
      const source = sourceColumns.length === 1 ? matchingColumns(scope, sourceColumns[0])[0] : null;
      return {
        name: item.alias?.name ?? expressionName(item.expression),
        qualifier: null,
        expression: item.expression,
        source: source?.source ?? null,
        table: source?.table ?? null,
        type: source?.type ?? 'UNKNOWN',
        column: source?.column ?? null,
      };
    });
    plan = new Project(plan, items, { distinct: ast.distinct, schema: outputSchema });
    const projected = plan;

    for (const operation of ast.setOperations) {
      const right = this.planSelect(operation.query, outerScopes);
      if (projected.schema.length > 0 && right.schema.length > 0 && projected.schema.length !== right.schema.length) {
        throw new QueryPlannerError(`${operation.operator} inputs must have the same number of columns`);
      }
      plan = new Union([plan, right], operation.all, operation.operator);
    }

    if (ast.orderBy.length > 0) {
      for (const term of ast.orderBy) {
        const directAlias = term.expression.type === 'ColumnRef'
          && matchingColumns(projected, term.expression).length === 1
          && term.expression.name.parts.length === 1;
        this.validateExpression(term.expression, directAlias ? [projected, ...outerScopes] : [scope, projected, ...outerScopes]);
      }
      plan = new Sort(plan, ast.orderBy);
    }
    if (ast.limit) plan = new Limit(plan, ast.limit, ast.offset);
    return plan;
  }

  /** @param {object} withClause @param {PlanNode[]} outerScopes */
  planCtes(withClause, outerScopes) {
    for (const cte of withClause.ctes) {
      const key = nameKey(cte.name.name);
      if (withClause.recursive) {
        const placeholder = new CteRef(cte.name.name, null, {
          columns: cte.columns.map((column) => column.name),
          recursive: true,
        });
        this.ctes.set(key, { ...placeholder, definition: null, columns: cte.columns.map((column) => column.name) });
      }
      const definition = this.planSelect(cte.query, outerScopes);
      if (cte.columns.length > 0 && definition.schema.length > 0 && cte.columns.length !== definition.schema.length) {
        throw new QueryPlannerError(`CTE ${cte.name.name} declares the wrong number of columns`);
      }
      const columns = cte.columns.length > 0
        ? cte.columns.map((column) => column.name)
        : definition.schema.map(outputName);
      const schema = definition.schema.map((column, index) => ({
        ...column,
        name: columns[index] ?? outputName(column),
        qualifier: cte.name.name,
      }));
      definition.schema = schema;
      this.ctes.set(key, {
        name: cte.name.name,
        definition,
        columns,
        schema,
        recursive: withClause.recursive,
      });
    }
  }

  /** @param {object} factor @param {PlanNode[]} outerScopes @returns {PlanNode} */
  planTableFactor(factor, outerScopes) {
    const alias = factor.alias?.name ?? null;
    if (factor.type === 'SubqueryRef') {
      const input = this.planSelect(factor.query, outerScopes);
      input.schema = input.schema.map((column) => ({ ...column, qualifier: alias }));
      return input;
    }
    if (factor.type !== 'TableRef') throw new QueryPlannerError(`Unsupported table factor: ${factor.type}`);
    const tableName = factor.name.parts.map((part) => part.name).join('.');
    const shortName = factor.name.parts.at(-1).name;
    const cte = this.ctes.get(nameKey(shortName));
    if (cte) {
      return new CteRef(cte.name, cte.definition, {
        columns: cte.columns,
        recursive: cte.recursive,
        schema: cte.schema.map((column) => ({ ...column, qualifier: alias ?? cte.name })),
      });
    }
    const table = this.catalog?.requireTable(tableName) ?? this.catalog?.requireTable(shortName);
    if (this.catalog && !table) throw new QueryPlannerError(`Unknown table: ${tableName}`);
    const qualifier = alias ?? shortName;
    const schema = table
      ? table.columns.map((column) => ({
        name: column.name,
        qualifier,
        table: table.name,
        source: table.name,
        type: column.type,
        nullable: column.nullable,
        column,
      }))
      : [];
    return new Scan(table?.name ?? tableName, {
      alias: qualifier,
      columns: table?.columns ?? [],
      schema,
      rowCount: table?.rowCount ?? null,
    });
  }

  /** @param {object[]} items @param {PlanNode} scope @returns {object[]} */
  expandStars(items, scope) {
    const result = [];
    for (const item of items) {
      if (item.expression.type !== 'Star') {
        result.push(item);
        continue;
      }
      const qualifier = item.expression.qualifier?.at(-1)?.name;
      const columns = scope.schema.filter((column) =>
        qualifier === undefined || nameKey(outputQualifier(column)) === nameKey(qualifier));
      if (columns.length === 0) {
        if (this.catalog) throw new QueryPlannerError(`Cannot expand ${qualifier ? `${qualifier}.` : ''}*`);
        result.push(item);
        continue;
      }
      for (const column of columns) {
        const prefix = outputQualifier(column);
        result.push({
          type: 'SelectItem',
          expression: columnReference(`${prefix ? `${prefix}.` : ''}${outputName(column)}`),
          alias: identifier(outputName(column)),
        });
      }
    }
    return result;
  }

  /** @param {Expression} expression @param {PlanNode[]} scopes */
  validateExpression(expression, scopes) {
    if (!expression) return;
    if (expression.type === 'ScalarSubquery' || expression.type === 'ExistsExpression') {
      this.planSelect(expression.query, scopes);
      return;
    }
    if (expression.type === 'InExpression' && expression.query) {
      this.validateExpression(expression.expression, scopes);
      for (const value of expression.values) this.validateExpression(value, scopes);
      this.planSelect(expression.query, scopes);
      return;
    }
    if (expression.type === 'ColumnRef') {
      if (!this.catalog) return;
      const matches = scopes.flatMap((scope) => matchingColumns(scope, expression));
      const unique = new Set(matches.map((column) => `${nameKey(outputQualifier(column))}.${nameKey(outputName(column))}`));
      if (matches.length === 0) {
        throw new QueryPlannerError(`Unknown column reference: ${referenceName(expression)}`);
      }
      if (matches.length > 1 && unique.size > 1) {
        throw new QueryPlannerError(`Ambiguous column reference: ${referenceName(expression)}`);
      }
      return;
    }
    if (expression.type === 'Star') return;
    for (const child of expressionChildren(expression)) this.validateExpression(child, scopes);
  }
}

/** @param {SelectStatement|string} ast @param {Catalog|null} [catalog=null] @returns {PlanNode} */
export function planQuery(ast, catalog = null) {
  return new LogicalPlanner(catalog).plan(ast);
}

/** @param {Expression} expression @returns {Expression} */
export function foldExpression(expression) {
  if (!expression) return expression;
  let result = { ...expression };
  switch (expression.type) {
    case 'BinaryExpression':
      result.left = foldExpression(expression.left);
      result.right = foldExpression(expression.right);
      break;
    case 'UnaryExpression':
    case 'IsNullExpression':
      result.expression = foldExpression(expression.expression);
      break;
    case 'InExpression':
      result.expression = foldExpression(expression.expression);
      result.values = expression.values.map(foldExpression);
      break;
    case 'BetweenExpression':
      result.expression = foldExpression(expression.expression);
      result.lower = foldExpression(expression.lower);
      result.upper = foldExpression(expression.upper);
      break;
    case 'LikeExpression':
      result.expression = foldExpression(expression.expression);
      result.pattern = foldExpression(expression.pattern);
      if (expression.escape) result.escape = foldExpression(expression.escape);
      break;
    case 'CaseExpression':
      if (expression.operand) result.operand = foldExpression(expression.operand);
      result.whenClauses = expression.whenClauses.map((clause) => ({
        ...clause,
        condition: foldExpression(clause.condition),
        result: foldExpression(clause.result),
      }));
      if (expression.else) result.else = foldExpression(expression.else);
      break;
    case 'CastExpression':
      result.expression = foldExpression(expression.expression);
      break;
    case 'FunctionCall':
      result.args = expression.args.map(foldExpression);
      break;
    default:
      return expression;
  }

  if (result.type === 'UnaryExpression') {
    const value = result.expression;
    if (result.operator === 'NOT' && isLiteral(value)) {
      const input = literalValue(value);
      return literal(input === null ? null : !input);
    }
    if (['+', '-'].includes(result.operator) && value.type === 'NumberLiteral') {
      return literal(result.operator === '-' ? -value.value : value.value);
    }
    return result;
  }

  if (result.type === 'IsNullExpression' && isLiteral(result.expression)) {
    const isNull = result.expression.type === 'NullLiteral';
    return literal(result.negated ? !isNull : isNull);
  }

  if (result.type === 'BinaryExpression') {
    const { left, right, operator } = result;
    if (operator === 'AND' || operator === 'OR') {
      const truth = (node) => node.type === 'BooleanLiteral' ? node.value : node.type === 'NullLiteral' ? null : undefined;
      const a = truth(left);
      const b = truth(right);
      if (operator === 'AND') {
        if (a === false || b === false) return literal(false);
        if (a === true) return right;
        if (b === true) return left;
        if (a === null && b === null) return literal(null);
      } else {
        if (a === true || b === true) return literal(true);
        if (a === false) return right;
        if (b === false) return left;
        if (a === null && b === null) return literal(null);
      }
      return result;
    }
    if (!isLiteral(left) || !isLiteral(right)) return result;
    const a = literalValue(left);
    const b = literalValue(right);
    if (a === null || b === null) return literal(null);
    // Bigint arithmetic has exact integer semantics in the executor; leaving
    // these folded here would either crash or silently round the operands.
    if (['+', '-', '*', '/', '%'].includes(operator)
      && (typeof a === 'bigint' || typeof b === 'bigint')) return result;
    if (operator === '+') return literal(a + b);
    if (operator === '-') return literal(a - b);
    if (operator === '*') return literal(a * b);
    if (operator === '/') return b === 0 ? result : literal(a / b);
    if (operator === '%') return b === 0 ? result : literal(a % b);
    if (operator === '||') return literal(String(a) + String(b));
    if (COMPARISONS.has(operator)) {
      const comparison = compareValues(a, b);
      switch (operator) {
        case '=': return literal(comparison === 0);
        case '!=':
        case '<>': return literal(comparison !== 0);
        case '<': return literal(comparison < 0);
        case '<=': return literal(comparison <= 0);
        case '>': return literal(comparison > 0);
        case '>=': return literal(comparison >= 0);
        default: break;
      }
    }
    return result;
  }

  if (result.type === 'BetweenExpression' && [result.expression, result.lower, result.upper].every(isLiteral)) {
    const values = [result.expression, result.lower, result.upper].map(literalValue);
    if (values.some((value) => value === null)) return literal(null);
    const inside = compareValues(values[0], values[1]) >= 0 && compareValues(values[0], values[2]) <= 0;
    return literal(result.negated ? !inside : inside);
  }

  if (result.type === 'InExpression' && !result.query && isLiteral(result.expression) && result.values.every(isLiteral)) {
    const value = literalValue(result.expression);
    if (value === null) return literal(null);
    let hasNull = false;
    let found = false;
    for (const candidate of result.values) {
      const item = literalValue(candidate);
      if (item === null) hasNull = true;
      else if (compareValues(value, item) === 0) found = true;
    }
    if (found) return literal(!result.negated);
    if (hasNull) return literal(null);
    return literal(result.negated);
  }

  if (result.type === 'CaseExpression') {
    if (result.operand && isLiteral(result.operand)) {
      const operand = literalValue(result.operand);
      for (const clause of result.whenClauses) {
        if (!isLiteral(clause.condition)) return result;
        const condition = literalValue(clause.condition);
        if (operand !== null && condition !== null && compareValues(operand, condition) === 0) return clause.result;
      }
      return result.else ?? literal(null);
    }
    if (!result.operand) {
      const remaining = [];
      for (const clause of result.whenClauses) {
        if (clause.condition.type === 'BooleanLiteral') {
          if (clause.condition.value) return clause.result;
          continue;
        }
        if (clause.condition.type === 'NullLiteral') continue;
        remaining.push(clause);
      }
      result.whenClauses = remaining;
      if (remaining.length === 0) return result.else ?? literal(null);
    }
  }

  if (result.type === 'CastExpression' && isLiteral(result.expression)) {
    const value = literalValue(result.expression);
    if (value === null) return result;
    // A bigint literal beyond the safe-integer range must reach the executor,
    // which rejects the cast cleanly, instead of folding to a rounded double.
    if (typeof value === 'bigint' && !Number.isSafeInteger(Number(value))) return result;
    const type = nameKey(result.dataType.name);
    if (['int', 'integer', 'bigint', 'smallint'].includes(type) && Number.isSafeInteger(Math.trunc(Number(value)))) {
      return literal(Math.trunc(Number(value)));
    }
    if (['float', 'real', 'double', 'double precision', 'decimal', 'numeric', 'number'].includes(type) && Number.isFinite(Number(value))) {
      return literal(Number(value));
    }
    if (['varchar', 'char', 'text', 'character varying'].includes(type)) return literal(String(value));
    if (['bool', 'boolean'].includes(type) && typeof value === 'boolean') return literal(value);
  }
  return result;
}

/** @param {PlanNode} plan @returns {PlanNode} */
function foldPlanExpressions(plan) {
  const result = clonePlan(plan);
  if (result.predicate) result.predicate = foldExpression(result.predicate);
  if (result.condition) result.condition = foldExpression(result.condition);
  if (result.limit) result.limit = foldExpression(result.limit);
  if (result.offset) result.offset = foldExpression(result.offset);
  if (result.expressions) {
    result.expressions = result.expressions.map((item) => ({ ...item, expression: foldExpression(item.expression) }));
    result.columns = result.expressions;
  }
  if (result.groupBy) result.groupBy = result.groupBy.map(foldExpression);
  if (result.aggregates) result.aggregates = result.aggregates.map(foldExpression);
  if (result.orderBy) result.orderBy = result.orderBy.map((term) => ({ ...term, expression: foldExpression(term.expression) }));
  if (result.functions) result.functions = result.functions.map(foldExpression);
  if (result.rows) result.rows = result.rows.map((row) => row.map(foldExpression));
  return result;
}

/** @param {unknown} value @param {Set<string>} seen @returns {unknown} */
function signatureValue(value, seen) {
  if (value === undefined || typeof value === 'function') return undefined;
  if (typeof value === 'bigint') return { bigint: String(value) };
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, item]) => [key, signatureValue(item, seen)]));
  if (value instanceof Set) return [...value].map((item) => signatureValue(item, seen));
  if (!isObject(value) && !Array.isArray(value)) return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => signatureValue(item, seen));
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (['estimatedRows', 'selectivity', 'cost', 'ioCost', 'cpuCost', 'physicalOperator', 'definition', 'columnMap'].includes(key)) continue;
    const normalized = signatureValue(item, seen);
    if (normalized !== undefined) result[key] = normalized;
  }
  return result;
}

/** @param {unknown} value @returns {string} */
function structuralSignature(value) {
  return JSON.stringify(signatureValue(value, new Set()));
}

/** @param {Expression} predicate @param {Project} project @returns {Expression|null} */
function mapPredicateThroughProject(predicate, project) {
  if (containsAggregate(predicate) || containsWindow(predicate)) return null;
  const aliases = new Map();
  for (const item of project.expressions) {
    if (item.expression.type === 'Star') return null;
    aliases.set(nameKey(item.alias?.name ?? expressionName(item.expression)), item.expression);
  }
  const mapped = replaceReferences(predicate, (reference) => {
    if (reference.name.parts.length === 1) return aliases.get(unqualifiedReferenceName(reference)) ?? null;
    return null;
  });
  return referencesBelongTo(mapped, project.input) ? mapped : null;
}

/** @param {Expression} predicate @param {Aggregate} aggregate @returns {boolean} */
function canPushThroughAggregate(predicate, aggregate) {
  if (containsAggregate(predicate) || containsWindow(predicate)) return false;
  const groupNames = new Set();
  for (const group of aggregate.groupBy) {
    for (const reference of collectColumnRefs(group)) {
      groupNames.add(referenceName(reference));
      groupNames.add(unqualifiedReferenceName(reference));
    }
  }
  const references = collectColumnRefs(predicate);
  return references.length > 0 && references.every((reference) =>
    groupNames.has(referenceName(reference)) || groupNames.has(unqualifiedReferenceName(reference)));
}

/** @param {Join} join @param {Expression} predicate @returns {'left'|'right'|'both'|'none'} */
function predicateSide(join, predicate) {
  const references = collectColumnRefs(predicate);
  if (references.length === 0) return 'none';
  const left = references.every((reference) => matchingColumns(join.left, reference).length === 1);
  const right = references.every((reference) => matchingColumns(join.right, reference).length === 1);
  if (left && !right) return 'left';
  if (right && !left) return 'right';
  if (!left && !right && references.every((reference) => matchingColumns(join, reference).length >= 1)) return 'both';
  return 'none';
}

/** @param {PlanNode} input @param {Expression[]} predicates @returns {PlanNode} */
function addFilters(input, predicates) {
  return predicates.length > 0 ? new Filter(input, combinePredicates(predicates)) : input;
}

/** @param {Join} original @param {Expression[]} predicates @param {boolean} keepResidualOnJoin @returns {{ plan: PlanNode, remaining: Expression[] }} */
function pushJoinPredicates(original, predicates, keepResidualOnJoin) {
  let join = clonePlan(original);
  const left = [];
  const right = [];
  const remaining = [];
  for (const predicate of predicates) {
    const side = predicateSide(join, predicate);
    const canPushLeft = side === 'left' && ['inner', 'cross', 'left'].includes(join.joinType);
    const canPushRight = side === 'right' && ['inner', 'cross', 'right'].includes(join.joinType);
    if (canPushLeft) left.push(predicate);
    else if (canPushRight) right.push(predicate);
    else remaining.push(predicate);
  }
  join.left = addFilters(join.left, left);
  join.right = addFilters(join.right, right);
  if (keepResidualOnJoin && ['inner', 'cross'].includes(join.joinType)) {
    join.condition = combinePredicates([join.condition, ...remaining].filter(Boolean));
    join.schema = [...join.left.schema, ...join.right.schema];
    return { plan: join, remaining: [] };
  }
  join.schema = [...join.left.schema, ...join.right.schema];
  return { plan: join, remaining };
}

/** @param {PlanNode} plan @param {Set<string>|null} [required=null] @returns {PlanNode} */
function pruneProjections(plan, required = null) {
  const result = clonePlan(plan);
  const needs = (column) => {
    if (required === null) return true;
    const name = nameKey(outputName(column));
    const qualifier = outputQualifier(column);
    return required.has(name) || (qualifier && required.has(`${nameKey(qualifier)}.${name}`));
  };
  const withRequirements = (expressions) => {
    const names = new Set(required ?? []);
    for (const expression of expressions.filter(Boolean)) {
      for (const reference of collectColumnRefs(expression)) {
        names.add(referenceName(reference));
        names.add(unqualifiedReferenceName(reference));
      }
    }
    return names;
  };

  if (plan.type === 'Project') {
    if (required !== null) {
      result.expressions = plan.expressions.filter((item) =>
        item.expression.type === 'Star' || required.has(nameKey(item.alias?.name ?? expressionName(item.expression))));
      result.columns = result.expressions;
      result.schema = plan.schema.filter(needs);
    }
    const childRequired = withRequirements(result.expressions.map((item) => item.expression));
    result.input = pruneProjections(plan.input, childRequired);
    return result;
  }
  if (plan.type === 'Filter') {
    result.input = pruneProjections(plan.input, required === null ? null : withRequirements([plan.predicate]));
    return result;
  }
  if (plan.type === 'Sort' || plan.type === 'TopN') {
    result.input = pruneProjections(plan.input, required === null ? null : withRequirements(plan.orderBy.map((term) => term.expression)));
    return result;
  }
  if (plan.type === 'Aggregate') {
    const childRequired = withRequirements([...plan.groupBy, ...plan.aggregates]);
    result.input = pruneProjections(plan.input, childRequired);
    if (required !== null) result.schema = plan.schema.filter(needs);
    return result;
  }
  if (plan.type === 'Window') {
    result.input = pruneProjections(plan.input, required === null ? null : withRequirements(plan.functions));
    return result;
  }
  if (plan.type === 'Join') {
    if (required === null) {
      result.left = pruneProjections(plan.left, null);
      result.right = pruneProjections(plan.right, null);
      result.schema = [...result.left.schema, ...result.right.schema];
      return result;
    }
    const allRequired = withRequirements([plan.condition]);
    const leftRequired = new Set();
    const rightRequired = new Set();
    for (const referenceName of allRequired) {
      if (!referenceName.includes('.') && [...allRequired].some((name) => name.endsWith(`.${referenceName}`))) continue;
      const reference = columnReference(referenceName);
      if (matchingColumns(plan.left, reference).length === 1) {
        leftRequired.add(referenceName);
        leftRequired.add(unqualifiedReferenceName(reference));
      }
      if (matchingColumns(plan.right, reference).length === 1) {
        rightRequired.add(referenceName);
        rightRequired.add(unqualifiedReferenceName(reference));
      }
    }
    result.left = pruneProjections(plan.left, leftRequired);
    result.right = pruneProjections(plan.right, rightRequired);
    result.schema = [...result.left.schema, ...result.right.schema];
    return result;
  }
  if (plan.type === 'Union') {
    result.inputs = plan.inputs.map((input) => pruneProjections(input, required));
    return result;
  }
  if (plan.type === 'Scan' && required !== null && plan.schema.length > 0) {
    result.schema = plan.schema.filter(needs);
    result.columns = result.schema;
    return result;
  }
  if (plan.input) result.input = pruneProjections(plan.input, required);
  return result;
}

/** Rule-based optimizer with deterministic fixed-point iteration. */
export class RuleBasedOptimizer {
  /** @param {{ maxIterations?: number }} [options={}] */
  constructor(options = {}) {
    this.maxIterations = options.maxIterations ?? 32;
    if (!Number.isInteger(this.maxIterations) || this.maxIterations < 1) throw new RangeError('maxIterations must be positive');
    this.trace = [];
    this.ruleTrace = this.trace;
    this.iterations = 0;
  }

  /** @param {PlanNode} plan @returns {PlanNode} */
  optimize(plan) {
    this.trace = [];
    this.ruleTrace = this.trace;
    this.iterations = 0;
    let current = plan;
    for (let iteration = 1; iteration <= this.maxIterations; iteration += 1) {
      this.iterations = iteration;
      const before = structuralSignature(current);
      current = this.rewriteTree(current, iteration);
      current = this.applyRule(current, iteration, 'ProjectionPruning', (node) => pruneProjections(node));
      if (structuralSignature(current) === before) return current;
    }
    return current;
  }

  /** @param {PlanNode} plan @returns {PlanNode} */
  optimizeFixedPoint(plan) {
    return this.optimize(plan);
  }

  /** @returns {string[]} */
  formatTrace() {
    return this.trace.map((entry) => `iteration ${entry.iteration}: ${entry.rule} at ${entry.node}`);
  }

  /**
   * @param {PlanNode} plan
   * @param {number} iteration
   * @param {string} rule
   * @param {(node: PlanNode) => PlanNode} transform
   * @returns {PlanNode}
   */
  applyRule(plan, iteration, rule, transform) {
    const before = structuralSignature(plan);
    const result = transform(plan);
    if (structuralSignature(result) !== before) {
      this.trace.push({ iteration, rule, node: plan.type, description: `${rule} applied to ${plan.type}` });
    }
    return result;
  }

  /** @param {PlanNode} original @param {number} iteration @returns {PlanNode} */
  rewriteTree(original, iteration) {
    let plan = withChildren(original, planChildren(original).map((child) => this.rewriteTree(child, iteration)));
    plan = this.applyRule(plan, iteration, 'ConstantFolding', foldPlanExpressions);

    if (plan.type === 'Filter') {
      plan = this.applyRule(plan, iteration, 'DeadFilterElimination', (node) => {
        if (node.predicate.type === 'BooleanLiteral') {
          if (node.predicate.value) return node.input;
          return new Values([], [], { schema: node.schema });
        }
        if (node.predicate.type === 'NullLiteral') return new Values([], [], { schema: node.schema });
        return node;
      });
      if (plan.type === 'Filter' && plan.input.type === 'Filter') {
        plan = this.applyRule(plan, iteration, 'PredicateMerge', (node) =>
          new Filter(node.input.input, combinePredicates([node.input.predicate, node.predicate])));
      }
      if (plan.type === 'Filter' && plan.input.type === 'Project') {
        plan = this.applyRule(plan, iteration, 'PredicatePushdownThroughProject', (node) => {
          const pushable = [];
          const remaining = [];
          for (const predicate of splitConjuncts(node.predicate)) {
            const mapped = mapPredicateThroughProject(predicate, node.input);
            (mapped ? pushable : remaining).push(mapped ?? predicate);
          }
          if (pushable.length === 0) return node;
          const project = clonePlan(node.input);
          project.input = addFilters(project.input, pushable);
          return remaining.length > 0 ? new Filter(project, combinePredicates(remaining)) : project;
        });
      }
      if (plan.type === 'Filter' && plan.input.type === 'Aggregate') {
        plan = this.applyRule(plan, iteration, 'PredicatePushdownThroughAggregate', (node) => {
          const pushable = [];
          const remaining = [];
          for (const predicate of splitConjuncts(node.predicate)) {
            (canPushThroughAggregate(predicate, node.input) ? pushable : remaining).push(predicate);
          }
          if (pushable.length === 0) return node;
          const aggregate = clonePlan(node.input);
          aggregate.input = addFilters(aggregate.input, pushable);
          return remaining.length > 0 ? new Filter(aggregate, combinePredicates(remaining)) : aggregate;
        });
      }
      if (plan.type === 'Filter' && plan.input.type === 'Join') {
        plan = this.applyRule(plan, iteration, 'PredicatePushdownIntoJoin', (node) => {
          const pushed = pushJoinPredicates(node.input, splitConjuncts(node.predicate), true);
          return pushed.remaining.length > 0 ? new Filter(pushed.plan, combinePredicates(pushed.remaining)) : pushed.plan;
        });
      }
      if (plan.type === 'Filter' && plan.input.type === 'Sort') {
        plan = this.applyRule(plan, iteration, 'PredicatePushdownThroughSort', (node) => {
          const sort = clonePlan(node.input);
          sort.input = new Filter(sort.input, node.predicate);
          return sort;
        });
      }
    }

    if (plan.type === 'Join' && ['inner', 'cross'].includes(plan.joinType) && plan.condition) {
      plan = this.applyRule(plan, iteration, 'JoinConditionPushdown', (node) => {
        const pushed = pushJoinPredicates(node, splitConjuncts(node.condition), false);
        const result = pushed.plan;
        result.condition = combinePredicates(pushed.remaining);
        return result;
      });
    }

    if (plan.type === 'Limit') {
      plan = this.applyRule(plan, iteration, 'DeadLimitElimination', (node) => {
        if (node.limit.type === 'NumberLiteral' && node.limit.value <= 0) return new Values([], [], { schema: node.schema });
        return node;
      });
      if (plan.type === 'Limit' && plan.input.type === 'Sort') {
        plan = this.applyRule(plan, iteration, 'LimitPushdownToTopN', (node) =>
          new TopN(node.input.input, node.input.orderBy, node.limit, node.offset));
      }
    }

    if (plan.type === 'Sort') {
      plan = this.applyRule(plan, iteration, 'RedundantSortElimination', (node) => {
        if (node.input.type === 'Sort') return new Sort(node.input.input, node.orderBy);
        if (node.input.type === 'Values' && node.input.rows.length <= 1) return node.input;
        if (node.input.type === 'Aggregate' && node.input.groupBy.length === 0) return node.input;
        return node;
      });
    }
    return plan;
  }
}

export { RuleBasedOptimizer as RBO };

/** @param {PlanNode} plan @returns {Scan[]} */
function collectScans(plan) {
  if (plan.type === 'Scan') return [plan];
  return planChildren(plan).flatMap(collectScans);
}

/** @param {PlanNode} plan @param {Expression} reference @param {Catalog|null} catalog @returns {object|null} */
function columnStatistic(plan, reference, catalog) {
  const match = matchingColumns(plan, reference);
  if (match.length === 1 && match[0].column) return match[0].column;
  if (!catalog) return null;
  const qualifier = referenceQualifier(reference);
  const name = unqualifiedReferenceName(reference);
  const candidates = [];
  for (const scan of collectScans(plan)) {
    const scanNames = [scan.alias, scan.table, scan.table.split('.').at(-1)].filter(Boolean).map(nameKey);
    if (qualifier !== null && !scanNames.includes(qualifier)) continue;
    const column = catalog.getColumn(scan.table, name);
    if (column) candidates.push(column);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

/** @param {Expression} expression @returns {boolean} */
function isColumnReference(expression) {
  return expression?.type === 'ColumnRef';
}

/** @param {object|null} stats @returns {number} */
function nonNullFraction(stats) {
  return 1 - clamp(stats?.nullFraction ?? 0);
}

/** @param {object|null} stats @returns {number} */
function distinctCount(stats) {
  return Math.max(1, stats?.distinctCount ?? stats?.histogram?.estimateNDV() ?? 10);
}

/** Cardinality estimator using histograms, independence, and join containment. */
export class CardinalityEstimator {
  /** @param {Catalog|null|{ catalog?: Catalog|null }} [catalog=null] */
  constructor(catalog = null) {
    this.catalog = catalog instanceof Catalog || catalog === null ? catalog : catalog.catalog ?? null;
  }

  /** @param {PlanNode} plan @returns {number} */
  estimate(plan) {
    switch (plan.type) {
      case 'Scan': {
        const rows = plan.rowCount ?? this.catalog?.getTable(plan.table)?.rowCount ?? DEFAULT_SCAN_ROWS;
        return rows * (plan.predicate ? this.estimatePredicate(plan.predicate, plan) : 1);
      }
      case 'Values': return plan.rows.length;
      case 'Filter': return this.estimate(plan.input) * this.estimatePredicate(plan.predicate, plan.input);
      case 'Project': {
        const rows = this.estimate(plan.input);
        if (!plan.distinct) return rows;
        const ndv = plan.schema.reduce((product, column) => product * distinctCount(column.column), 1);
        return Math.min(rows, ndv);
      }
      case 'Join': {
        const left = this.estimate(plan.left);
        const right = this.estimate(plan.right);
        if (plan.joinType === 'cross' && !plan.condition) return left * right;
        const selectivity = plan.condition ? this.estimatePredicate(plan.condition, plan) : 1;
        const inner = left * right * selectivity;
        if (plan.joinType === 'left') return Math.max(left, inner);
        if (plan.joinType === 'right') return Math.max(right, inner);
        if (plan.joinType === 'full') return Math.max(left, right, inner);
        return inner;
      }
      case 'Aggregate': {
        const input = this.estimate(plan.input);
        if (plan.groupBy.length === 0) return 1;
        const groups = plan.groupBy.reduce((product, expression) => {
          if (expression.type === 'ColumnRef') {
            return product * distinctCount(columnStatistic(plan.input, expression, this.catalog));
          }
          return product * Math.max(1, Math.min(input, 10));
        }, 1);
        return Math.min(input, Math.max(1, groups));
      }
      case 'Sort':
      case 'Window': return this.estimate(plan.input);
      case 'Limit':
      case 'TopN': {
        const input = this.estimate(plan.input);
        const offset = plan.offset?.type === 'NumberLiteral' ? Math.max(0, plan.offset.value) : 0;
        const available = Math.max(0, input - offset);
        return plan.limit?.type === 'NumberLiteral'
          ? Math.min(available, Math.max(0, plan.limit.value))
          : Math.min(available, DEFAULT_SCAN_ROWS);
      }
      case 'Union': {
        const counts = plan.inputs.map((input) => this.estimate(input));
        if (plan.operator === 'INTERSECT') return Math.min(...counts);
        if (plan.operator === 'EXCEPT') return Math.max(0, counts[0] - (counts[1] ?? 0));
        const total = counts.reduce((sum, count) => sum + count, 0);
        return plan.all ? total : Math.min(total, plan.schema.reduce((product, column) => product * distinctCount(column.column), 1));
      }
      case 'CteRef': return plan.definition ? this.estimate(plan.definition) : DEFAULT_SCAN_ROWS;
      default: throw new TypeError(`Cannot estimate cardinality for plan node ${plan.type}`);
    }
  }

  /** @param {PlanNode} plan @returns {PlanNode} */
  estimatePlan(plan) {
    const children = planChildren(plan);
    for (const child of children) this.estimatePlan(child);
    const inputRows = children.length > 0 ? children.reduce((sum, child) => sum + (child.estimatedRows ?? 0), 0) : null;
    plan.estimatedRows = this.estimate(plan);
    plan.selectivity = inputRows && inputRows > 0 ? clamp(plan.estimatedRows / inputRows, 0, 1) : 1;
    return plan;
  }

  /** @param {Expression} predicate @param {PlanNode} scope @returns {number} */
  estimatePredicate(predicate, scope) {
    if (!predicate) return 1;
    if (predicate.type === 'BooleanLiteral') return predicate.value ? 1 : 0;
    if (predicate.type === 'NullLiteral') return 0;
    if (predicate.type === 'UnaryExpression' && predicate.operator === 'NOT') {
      return clamp(1 - this.estimatePredicate(predicate.expression, scope));
    }
    if (predicate.type === 'BinaryExpression' && predicate.operator === 'AND') {
      return clamp(this.estimatePredicate(predicate.left, scope) * this.estimatePredicate(predicate.right, scope));
    }
    if (predicate.type === 'BinaryExpression' && predicate.operator === 'OR') {
      const left = this.estimatePredicate(predicate.left, scope);
      const right = this.estimatePredicate(predicate.right, scope);
      return clamp(left + right - left * right);
    }
    if (predicate.type === 'IsNullExpression') {
      const stats = isColumnReference(predicate.expression)
        ? columnStatistic(scope, predicate.expression, this.catalog)
        : null;
      const fraction = stats?.nullFraction ?? 0.01;
      return clamp(predicate.negated ? 1 - fraction : fraction);
    }
    if (predicate.type === 'BetweenExpression' && isColumnReference(predicate.expression)
      && isLiteral(predicate.lower) && isLiteral(predicate.upper)) {
      const stats = columnStatistic(scope, predicate.expression, this.catalog);
      const lower = literalValue(predicate.lower);
      const upper = literalValue(predicate.upper);
      const fraction = stats?.histogram?.between(lower, upper) ?? 0.25;
      return clamp((predicate.negated ? 1 - fraction : fraction) * nonNullFraction(stats));
    }
    if (predicate.type === 'InExpression' && isColumnReference(predicate.expression) && !predicate.query
      && predicate.values.every(isLiteral)) {
      const stats = columnStatistic(scope, predicate.expression, this.catalog);
      const values = predicate.values.map(literalValue);
      const fraction = stats?.histogram?.in(values) ?? clamp(new Set(values.map(valueKey)).size / distinctCount(stats));
      return clamp((predicate.negated ? 1 - fraction : fraction) * nonNullFraction(stats));
    }
    if (predicate.type === 'LikeExpression') return predicate.negated ? 0.75 : 0.25;
    if (predicate.type === 'BinaryExpression' && COMPARISONS.has(predicate.operator)) {
      return this.estimateComparison(predicate, scope);
    }
    return 1 / 3;
  }

  /** @param {Expression} predicate @param {PlanNode} scope @returns {number} */
  estimateComparison(predicate, scope) {
    const { left, right, operator } = predicate;
    if (isColumnReference(left) && isColumnReference(right)) {
      const leftStats = columnStatistic(scope, left, this.catalog);
      const rightStats = columnStatistic(scope, right, this.catalog);
      const nulls = nonNullFraction(leftStats) * nonNullFraction(rightStats);
      if (operator === '=') return clamp(nulls / Math.max(distinctCount(leftStats), distinctCount(rightStats)));
      if (operator === '!=' || operator === '<>') return clamp(nulls * (1 - 1 / Math.max(distinctCount(leftStats), distinctCount(rightStats))));
      return clamp(nulls / 3);
    }
    let reference = left;
    let valueExpression = right;
    let normalized = operator;
    if (!isColumnReference(left) && isColumnReference(right)) {
      reference = right;
      valueExpression = left;
      normalized = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' }[operator] ?? operator;
    }
    if (!isColumnReference(reference) || !isLiteral(valueExpression)) return 1 / 3;
    const value = literalValue(valueExpression);
    if (value === null) return 0;
    const stats = columnStatistic(scope, reference, this.catalog);
    const histogram = stats?.histogram;
    let fraction;
    if (histogram) fraction = histogram.selectivity(normalized, value);
    else if (normalized === '=') fraction = 1 / distinctCount(stats);
    else if (normalized === '!=' || normalized === '<>') fraction = 1 - 1 / distinctCount(stats);
    else fraction = 1 / 3;
    return clamp(fraction * nonNullFraction(stats));
  }
}

/** @param {PlanNode} plan @param {Catalog|null} [catalog=null] @returns {number} */
export function estimateCardinality(plan, catalog = null) {
  return new CardinalityEstimator(catalog).estimate(plan);
}

/** @param {Expression} predicate @param {PlanNode} scope @param {Catalog|null} [catalog=null] @returns {number} */
export function estimatePredicateSelectivity(predicate, scope, catalog = null) {
  return new CardinalityEstimator(catalog).estimatePredicate(predicate, scope);
}

/** @param {PlanNode} plan @param {Expression} predicate @returns {Expression|null} */
function firstIndexablePredicate(plan, predicate) {
  return splitConjuncts(predicate).find((conjunct) =>
    conjunct.type === 'BinaryExpression' && COMPARISONS.has(conjunct.operator)
    && ((isColumnReference(conjunct.left) && isLiteral(conjunct.right))
      || (isColumnReference(conjunct.right) && isLiteral(conjunct.left)))) ?? null;
}

/** Cost-based physical optimizer and join enumerator. */
export class CostBasedOptimizer {
  /** @param {Catalog|null|{ catalog?: Catalog|null, optimizeJoinOrder?: boolean, ioWeight?: number, cpuWeight?: number }} [catalog=null] @param {object} [options={}] */
  constructor(catalog = null, options = {}) {
    this.catalog = catalog instanceof Catalog || catalog === null ? catalog : catalog.catalog ?? null;
    this.options = catalog instanceof Catalog || catalog === null ? options : catalog;
    this.ioWeight = this.options.ioWeight ?? 1;
    this.cpuWeight = this.options.cpuWeight ?? 1;
    this.optimizeJoinOrderEnabled = this.options.optimizeJoinOrder ?? true;
    this.estimator = new CardinalityEstimator(this.catalog);
    this.trace = [];
    this.optimizationTrace = this.trace;
    this.lastJoinOptimization = null;
  }

  /** @param {PlanNode} plan @returns {PlanNode} */
  optimize(plan) {
    this.trace = [];
    this.optimizationTrace = this.trace;
    return this.physical(plan);
  }

  /** @param {PlanNode} plan @returns {PlanNode} */
  physical(plan) {
    if (plan.type === 'Join' && ['inner', 'cross'].includes(plan.joinType) && this.optimizeJoinOrderEnabled) {
      return this.optimizeJoinOrder(plan);
    }
    if (plan.type === 'Join') {
      const left = this.physical(plan.left);
      const right = this.physical(plan.right);
      return this.choosePhysicalJoin(left, right, plan.condition, plan.joinType);
    }
    if (plan.type === 'Scan') return this.physicalScan(plan);
    if (plan.type === 'Filter') {
      const input = this.physical(plan.input);
      return this.physicalFilter(plan, input);
    }

    const result = withChildren(plan, planChildren(plan).map((child) => this.physical(child)));
    const rows = this.estimator.estimate(result);
    const inputRows = result.input ? this.estimator.estimate(result.input) : null;
    const selectivity = inputRows > 0 ? clamp(rows / inputRows) : 1;
    switch (plan.type) {
      case 'Project':
        result.physicalOperator = result.distinct ? 'HashDistinct' : 'Project';
        return this.setCost(result, rows, selectivity, 0, rows * (result.distinct ? 0.08 : 0.01));
      case 'Aggregate':
        result.physicalOperator = 'HashAggregate';
        return this.setCost(result, rows, selectivity, 0, this.estimator.estimate(result.input) * 0.12 + rows * 0.03);
      case 'Sort': {
        const input = this.estimator.estimate(result.input);
        result.physicalOperator = 'Sort';
        return this.setCost(result, rows, 1, 0, input * Math.log2(Math.max(2, input)) * 0.2);
      }
      case 'TopN':
        result.physicalOperator = 'TopN';
        return this.setCost(result, rows, selectivity, 0, this.estimator.estimate(result.input) * Math.log2(Math.max(2, rows)) * 0.05);
      case 'Limit':
        result.physicalOperator = 'Limit';
        return this.setCost(result, rows, selectivity, 0, rows * 0.005);
      case 'Union':
        result.physicalOperator = `${result.operator}${result.all ? 'All' : ''}SetOp`;
        return this.setCost(result, rows, 1, 0, rows * (result.all ? 0.01 : 0.1));
      case 'Window':
        result.physicalOperator = 'Window';
        return this.setCost(result, rows, 1, 0, rows * Math.log2(Math.max(2, rows)) * 0.08);
      case 'CteRef':
        result.physicalOperator = 'CteScan';
        if (result.definition) result.definition = this.physical(result.definition);
        return this.setCost(result, rows, 1, rows * 0.01, rows * 0.005);
      case 'Values':
        result.physicalOperator = 'Values';
        return this.setCost(result, rows, 1, 0, rows * 0.005);
      default:
        throw new TypeError(`Cannot create a physical plan for ${plan.type}`);
    }
  }

  /** @param {Scan} plan @returns {Scan} */
  physicalScan(plan) {
    const result = clonePlan(plan);
    const baseRows = plan.rowCount ?? this.catalog?.getTable(plan.table)?.rowCount ?? DEFAULT_SCAN_ROWS;
    const rows = this.estimator.estimate(result);
    const candidate = plan.predicate && firstIndexablePredicate(result, plan.predicate);
    const reference = candidate && (isColumnReference(candidate.left) ? candidate.left : candidate.right);
    const indexed = candidate && this.findIndex(result, reference);
    result.physicalOperator = indexed ? 'IndexScan' : 'TableScan';
    result.estimatedRows = rows;
    result.selectivity = baseRows > 0 ? clamp(rows / baseRows) : 1;
    if (indexed) {
      result.ioCost = Math.log2(Math.max(2, baseRows)) + rows * 0.12;
      result.cpuCost = rows * 0.01;
    } else {
      result.ioCost = baseRows * 0.1;
      result.cpuCost = baseRows * 0.01;
    }
    result.cost = this.ioWeight * result.ioCost + this.cpuWeight * result.cpuCost;
    return result;
  }

  /** @param {Filter} plan @param {PlanNode} input @returns {Filter} */
  physicalFilter(plan, input) {
    const result = clonePlan(plan);
    result.input = input;
    result.predicate = foldExpression(result.predicate);
    result.physicalOperator = 'Filter';
    const inputRows = input.estimatedRows ?? this.estimator.estimate(input);
    result.selectivity = this.estimator.estimatePredicate(result.predicate, input);
    result.estimatedRows = inputRows * result.selectivity;
    if (input.type === 'Scan') {
      const candidate = firstIndexablePredicate(input, result.predicate);
      const reference = candidate && (isColumnReference(candidate.left) ? candidate.left : candidate.right);
      if (candidate && this.findIndex(input, reference)) {
        input.physicalOperator = 'IndexScan';
        input.ioCost = Math.log2(Math.max(2, inputRows)) + result.estimatedRows * 0.12;
        input.cpuCost = result.estimatedRows * 0.01;
        input.cost = this.ioWeight * input.ioCost + this.cpuWeight * input.cpuCost;
      }
    }
    result.ioCost = input.ioCost ?? 0;
    result.cpuCost = (input.cpuCost ?? 0) + inputRows * 0.02;
    result.cost = this.ioWeight * result.ioCost + this.cpuWeight * result.cpuCost;
    return result;
  }

  /** @param {PlanNode} node @param {number} rows @param {number} selectivity @param {number} io @param {number} cpu @returns {PlanNode} */
  setCost(node, rows, selectivity, io, cpu) {
    const children = planChildren(node);
    node.estimatedRows = rows;
    node.selectivity = selectivity;
    node.ioCost = io + children.reduce((sum, child) => sum + (child.ioCost ?? 0), 0);
    node.cpuCost = cpu + children.reduce((sum, child) => sum + (child.cpuCost ?? 0), 0);
    node.cost = this.ioWeight * node.ioCost + this.cpuWeight * node.cpuCost;
    return node;
  }

  /** @param {PlanNode} input @param {Expression} reference @returns {object|null} */
  findIndex(input, reference) {
    if (!this.catalog || !isColumnReference(reference)) return null;
    for (const scan of collectScans(input)) {
      if (matchingColumns(scan, reference).length !== 1) continue;
      const table = this.catalog.getTable(scan.table);
      const column = table?.columnMap.get(unqualifiedReferenceName(reference));
      if (!table || !column) continue;
      const index = table.indexes.find((candidate) => nameKey(candidate.columns[0]) === nameKey(column.name));
      if (index) return { table, scan, column, index };
      if (table.primaryKey.some((key) => nameKey(key) === nameKey(column.name))) {
        return { table, scan, column, index: { name: `${table.name}_pkey`, columns: [column.name], unique: true } };
      }
    }
    return null;
  }

  /** @param {PlanNode} left @param {PlanNode} right @param {Expression|null} condition @returns {object[]} */
  equiPairs(left, right, condition) {
    const pairs = [];
    for (const predicate of splitConjuncts(condition)) {
      if (predicate.type !== 'BinaryExpression' || predicate.operator !== '='
        || !isColumnReference(predicate.left) || !isColumnReference(predicate.right)) continue;
      if (matchingColumns(left, predicate.left).length === 1 && matchingColumns(right, predicate.right).length === 1) {
        pairs.push({ left: predicate.left, right: predicate.right });
      } else if (matchingColumns(right, predicate.left).length === 1 && matchingColumns(left, predicate.right).length === 1) {
        pairs.push({ left: predicate.right, right: predicate.left });
      }
    }
    return pairs;
  }

  /**
   * @param {PlanNode} left
   * @param {PlanNode} right
   * @param {Expression|null} condition
   * @param {string} [joinType='inner']
   * @returns {Join}
   */
  choosePhysicalJoin(left, right, condition, joinType = 'inner') {
    const result = new Join(left, right, joinType, condition);
    const leftRows = left.estimatedRows ?? this.estimator.estimate(left);
    const rightRows = right.estimatedRows ?? this.estimator.estimate(right);
    const rows = this.estimator.estimate(result);
    const selectivity = leftRows * rightRows > 0 ? clamp(rows / (leftRows * rightRows)) : 0;
    const pairs = this.equiPairs(left, right, condition);
    const candidates = [];

    if (!condition) {
      result.physicalOperator = 'NestedLoopJoin';
      result.joinAlgorithm = 'NestedLoopJoin';
      return this.setCost(result, rows, 1, 0, leftRows * Math.max(1, rightRows) * 0.02);
    }

    if (pairs.length > 0) {
      const hash = clonePlan(result);
      hash.physicalOperator = 'HashJoin';
      hash.joinAlgorithm = 'HashJoin';
      this.setCost(hash, rows, selectivity, 0, leftRows + rightRows + rows * 0.02);
      candidates.push(hash);
    }

    const sort = clonePlan(result);
    sort.physicalOperator = 'SortMergeJoin';
    sort.joinAlgorithm = 'SortMergeJoin';
    const sortCpu = leftRows * Math.log2(Math.max(2, leftRows)) * 0.15
      + rightRows * Math.log2(Math.max(2, rightRows)) * 0.15
      + leftRows + rightRows + rows * 0.01;
    this.setCost(sort, rows, selectivity, (leftRows + rightRows) * 0.01, sortCpu);
    candidates.push(sort);

    if (joinType !== 'full') {
      for (const pair of pairs) {
        const directions = [
          { outer: left, inner: right, outerRef: pair.left, innerRef: pair.right, swap: false },
          { outer: right, inner: left, outerRef: pair.right, innerRef: pair.left, swap: true },
        ];
        for (const direction of directions) {
          if (joinType === 'left' && direction.swap) continue;
          if (joinType === 'right' && !direction.swap) continue;
          const index = this.findIndex(direction.inner, direction.innerRef);
          if (!index) continue;
          const outerRows = direction.swap ? rightRows : leftRows;
          const innerRows = direction.swap ? leftRows : rightRows;
          const matches = Math.max(1 / Math.max(1, outerRows), rows / Math.max(1, outerRows));
          const indexed = new Join(
            direction.swap ? right : left,
            direction.swap ? left : right,
            joinType,
            condition,
          );
          indexed.physicalOperator = 'IndexNestedLoopJoin';
          indexed.joinAlgorithm = 'IndexNestedLoopJoin';
          indexed.index = { table: index.table.name, column: index.column.name, name: index.index.name };
          indexed.estimatedRows = rows;
          indexed.selectivity = selectivity;
          indexed.ioCost = (direction.outer.ioCost ?? 0) + (direction.inner.ioCost ?? 0) * 0.01
            + outerRows * 0.05 + matches * outerRows * 0.08;
          indexed.cpuCost = (direction.outer.cpuCost ?? 0) + (direction.inner.cpuCost ?? 0) * 0.01
            + outerRows * 0.2 + rows * 0.02 + innerRows * 0.0001;
          indexed.cost = this.ioWeight * indexed.ioCost + this.cpuWeight * indexed.cpuCost;
          candidates.push(indexed);
        }
      }
    }

    candidates.sort((a, b) => a.cost - b.cost || a.physicalOperator.localeCompare(b.physicalOperator));
    return candidates[0];
  }

  /** @param {PlanNode} left @param {PlanNode} right @param {Expression|null} condition @returns {string} */
  selectJoinAlgorithm(left, right, condition) {
    return this.choosePhysicalJoin(left, right, condition).physicalOperator;
  }

  /** @param {PlanNode} plan @returns {{ leaves: PlanNode[], conditions: Expression[] }} */
  flattenJoins(plan) {
    if (plan.type === 'Join' && ['inner', 'cross'].includes(plan.joinType)) {
      const left = this.flattenJoins(plan.left);
      const right = this.flattenJoins(plan.right);
      return {
        leaves: [...left.leaves, ...right.leaves],
        conditions: [...left.conditions, ...right.conditions, ...splitConjuncts(plan.condition)],
      };
    }
    return { leaves: [plan], conditions: [] };
  }

  /** @param {PlanNode} original @returns {PlanNode} */
  optimizeJoinOrder(original) {
    const { leaves, conditions } = this.flattenJoins(original);
    if (leaves.length < 2) return this.physical(leaves[0]);
    const physicalLeaves = leaves.map((leaf) => this.physical(leaf));
    const result = physicalLeaves.length <= 8
      ? this.subsetDP(physicalLeaves, conditions)
      : this.greedyJoinOrder(physicalLeaves, conditions);
    this.lastJoinOptimization = {
      method: physicalLeaves.length <= 8 ? 'subset-dp' : 'greedy',
      tableCount: physicalLeaves.length,
      cost: result.cost,
      estimatedRows: result.estimatedRows,
    };
    this.trace.push({ ...this.lastJoinOptimization });
    return result;
  }

  /**
   * @param {number|Set<number>} mask
   * @param {number|Set<number>} leftMask
   * @param {number|Set<number>} rightMask
   * @param {PlanNode[]} leaves
   * @param {Expression[]} conditions
   * @returns {Expression[]}
   */
  applicableConditions(mask, leftMask, rightMask, leaves, conditions) {
    const includes = (selection, index) => selection instanceof Set
      ? selection.has(index)
      : (selection & (1 << index)) !== 0;
    const selected = leaves.filter((_, index) => includes(mask, index));
    const schema = selected.flatMap((leaf) => leaf.schema);
    const scope = { schema };
    const left = { schema: leaves.filter((_, index) => includes(leftMask, index)).flatMap((leaf) => leaf.schema) };
    const right = { schema: leaves.filter((_, index) => includes(rightMask, index)).flatMap((leaf) => leaf.schema) };
    return conditions.filter((condition) => {
      const references = collectColumnRefs(condition);
      if (references.length === 0) {
        return mask instanceof Set ? mask.size === leaves.length : mask === (1 << leaves.length) - 1;
      }
      if (!references.every((reference) => matchingColumns(scope, reference).length >= 1)) return false;
      const inLeft = references.some((reference) => matchingColumns(left, reference).length >= 1);
      const inRight = references.some((reference) => matchingColumns(right, reference).length >= 1);
      return inLeft && inRight;
    });
  }

  /** @param {PlanNode[]} leaves @param {Expression[]} conditions @returns {PlanNode} */
  subsetDP(leaves, conditions) {
    const size = 1 << leaves.length;
    const states = new Array(size);
    for (let index = 0; index < leaves.length; index += 1) states[1 << index] = leaves[index];
    for (let mask = 1; mask < size; mask += 1) {
      if ((mask & (mask - 1)) === 0) continue;
      const leastBit = mask & -mask;
      let best = null;
      for (let leftMask = (mask - 1) & mask; leftMask > 0; leftMask = (leftMask - 1) & mask) {
        if ((leftMask & leastBit) === 0) continue;
        const rightMask = mask ^ leftMask;
        if (!states[leftMask] || !states[rightMask]) continue;
        const predicates = this.applicableConditions(mask, leftMask, rightMask, leaves, conditions);
        const candidate = this.choosePhysicalJoin(
          states[leftMask],
          states[rightMask],
          combinePredicates(predicates),
          predicates.length > 0 ? 'inner' : 'cross',
        );
        if (!best || candidate.cost < best.cost) best = candidate;
      }
      states[mask] = best;
    }
    return states[size - 1];
  }

  /** @param {PlanNode[]} leaves @param {Expression[]} conditions @returns {PlanNode} */
  greedyJoinOrder(leaves, conditions) {
    let states = leaves.map((leaf, index) => ({ plan: leaf, members: new Set([index]) }));
    while (states.length > 1) {
      let best = null;
      for (let left = 0; left < states.length; left += 1) {
        for (let right = left + 1; right < states.length; right += 1) {
          const members = new Set([...states[left].members, ...states[right].members]);
          const predicates = this.applicableConditions(members, states[left].members, states[right].members, leaves, conditions);
          const candidate = this.choosePhysicalJoin(
            states[left].plan,
            states[right].plan,
            combinePredicates(predicates),
            predicates.length > 0 ? 'inner' : 'cross',
          );
          if (!best || candidate.cost < best.plan.cost) best = { plan: candidate, members };
        }
      }
      states = states.filter((state) => ![...state.members].every((index) => best.members.has(index)));
      states.push(best);
    }
    return states[0].plan;
  }
}

export { CostBasedOptimizer as CBO };

/** Convenience facade for logical planning, RBO, and CBO. */
export class QueryOptimizer {
  /** @param {Catalog|null|{ catalog?: Catalog|null, maxIterations?: number }} [catalog=null] @param {object} [options={}] */
  constructor(catalog = null, options = {}) {
    this.catalog = catalog instanceof Catalog || catalog === null ? catalog : catalog.catalog ?? null;
    this.options = catalog instanceof Catalog || catalog === null ? options : catalog;
    this.planner = new LogicalPlanner(this.catalog);
    this.rbo = new RuleBasedOptimizer(this.options);
    this.cbo = new CostBasedOptimizer(this.catalog, this.options);
    this.logicalPlan = null;
    this.optimizedLogicalPlan = null;
    this.physicalPlan = null;
  }

  /** @param {SelectStatement|string} ast @returns {PlanNode} */
  plan(ast) {
    return this.planner.plan(ast);
  }

  /** @param {SelectStatement|string|PlanNode} input @returns {PlanNode} */
  optimize(input) {
    const logical = input?.type === 'Select' || typeof input === 'string' || input?.type === 'Explain'
      ? this.plan(input)
      : input;
    if (!(logical instanceof PlanNode)) throw new TypeError('QueryOptimizer expects SELECT AST or a plan node');
    this.logicalPlan = logical;
    this.optimizedLogicalPlan = this.rbo.optimize(logical);
    this.physicalPlan = this.cbo.optimize(this.optimizedLogicalPlan);
    return this.physicalPlan;
  }

  /** @returns {string[]} */
  ruleTrace() {
    return this.rbo.formatTrace();
  }
}

/** @param {PlanNode} plan @param {Catalog|null} [catalog=null] @param {object} [options={}] @returns {PlanNode} */
export function optimizePlan(plan, catalog = null, options = {}) {
  return new QueryOptimizer(catalog, options).optimize(plan);
}

/** @param {SelectStatement|string} ast @param {Catalog|null} [catalog=null] @param {object} [options={}] @returns {PlanNode} */
export function optimizeQuery(ast, catalog = null, options = {}) {
  return new QueryOptimizer(catalog, options).optimize(ast);
}

/** @param {number|null|undefined} value @param {number} digits @returns {string} */
function metric(value, digits) {
  return Number.isFinite(value) ? Number(value).toFixed(digits) : '?';
}

/** @param {Expression|null} expression @returns {string} */
function safeSql(expression) {
  if (!expression) return '';
  try {
    return astToSql(expression);
  } catch {
    return expression.type ?? String(expression);
  }
}

/** @param {PlanNode} plan @returns {string} */
function planDetail(plan) {
  switch (plan.type) {
    case 'Scan': return ` ${plan.table}${plan.alias && nameKey(plan.alias) !== nameKey(plan.table.split('.').at(-1)) ? ` AS ${plan.alias}` : ''}`;
    case 'Filter': return ` ${safeSql(plan.predicate)}`;
    case 'Project': return ` ${plan.expressions.map((item) => safeSql(item.expression) + (item.alias ? ` AS ${item.alias.name}` : '')).join(', ')}`;
    case 'Join': return ` ${plan.joinType}${plan.condition ? ` ON ${safeSql(plan.condition)}` : ''}`;
    case 'Aggregate': return `${plan.groupBy.length ? ` GROUP BY ${plan.groupBy.map(safeSql).join(', ')}` : ''}${plan.aggregates.length ? ` AGG ${plan.aggregates.map(safeSql).join(', ')}` : ''}`;
    case 'Sort': return ` ORDER BY ${plan.orderBy.map((term) => safeSql(term.expression) + (term.direction ? ` ${term.direction}` : '')).join(', ')}`;
    case 'TopN': return ` ORDER BY ${plan.orderBy.map((term) => safeSql(term.expression) + (term.direction ? ` ${term.direction}` : '')).join(', ')} LIMIT ${safeSql(plan.limit)}`;
    case 'Limit': return ` ${safeSql(plan.limit)}${plan.offset ? ` OFFSET ${safeSql(plan.offset)}` : ''}`;
    case 'Union': return ` ${plan.operator}${plan.all ? ' ALL' : ''}`;
    case 'Window': return ` ${plan.functions.map(safeSql).join(', ')}`;
    case 'CteRef': return ` ${plan.name}`;
    case 'Values': return ` ${plan.rows.length} row(s)`;
    default: return '';
  }
}

/**
 * Render an ASCII plan tree with estimates, costs, and physical operator hints.
 * @param {PlanNode} plan
 * @returns {string}
 */
export function explainPlan(plan) {
  if (!(plan instanceof PlanNode)) throw new TypeError('explainPlan expects a plan node');
  const lines = [];
  const visit = (node, prefix, connector) => {
    const physical = node.physicalOperator ?? 'logical';
    lines.push(`${prefix}${connector}${node.type} [rows=${metric(node.estimatedRows, 2)}, selectivity=${metric(node.selectivity, 4)}, cost=${metric(node.cost, 2)}, physical=${physical}]${planDetail(node)}`);
    const children = planChildren(node);
    children.forEach((child, index) => {
      const last = index === children.length - 1;
      visit(child, `${prefix}${connector ? (connector.startsWith('└') ? '   ' : '│  ') : ''}`, last ? '└─ ' : '├─ ');
    });
  };
  visit(plan, '', '');
  return lines.join('\n');
}

export default QueryOptimizer;
