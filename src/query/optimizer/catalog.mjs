// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { EquiDepthHistogram } from './statistics.mjs';
import { DEFAULT_SCAN_ROWS, clamp, isObject, nameKey } from './shared.mjs';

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
