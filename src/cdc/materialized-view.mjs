// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { DELETE, PUT, TX_COMMIT } from './cdc-log.mjs';

/** @typedef {string | number} ViewKey */
/** @typedef {Record<string, any>} ViewRow */
/**
 * @typedef {object} AggregateDefinition
 * @property {string} op
 * @property {string} [field]
 */
/**
 * @typedef {object} MaterializedViewDefinition
 * @property {((row: ViewRow, key: ViewKey) => boolean) | Record<string, any>} [filter]
 * @property {string[] | Record<string, string | ((row: ViewRow, key: ViewKey) => any)> |
 *   ((row: ViewRow, key: ViewKey) => ViewRow)} [project]
 * @property {string | string[] | ((row: ViewRow, key: ViewKey) => any)} [groupBy]
 * @property {Record<string, any>} [aggregates]
 * @property {Record<string, any>} [aggregations]
 */

export class MaterializedViewError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** @param {unknown} value @param {string} name */
function assertObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertLSN(value, name = 'lsn') {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** @param {unknown} value @returns {asserts value is ViewKey} */
function assertKey(value) {
  if (typeof value === 'string') return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError('key must be a string or a safe integer');
  }
}

/** @param {ViewKey} key @returns {string} */
function keyId(key) {
  return `${typeof key}:${String(key)}`;
}

/** @param {unknown} value @param {string} path @param {Set<object>} seen @returns {any} */
function cloneJson(value, path, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${path} must contain finite numbers`);
    return value === 0 ? 0 : value;
  }
  if (typeof value !== 'object') throw new TypeError(`${path} must be JSON-serializable`);
  if (seen.has(value)) throw new TypeError(`${path} must not contain cycles`);
  seen.add(value);
  let output;
  if (Array.isArray(value)) {
    output = value.map((entry, index) => cloneJson(entry, `${path}[${index}]`, seen));
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${path} must contain only plain objects and arrays`);
    }
    output = {};
    for (const [key, entry] of Object.entries(value)) {
      const cloned = cloneJson(entry, `${path}.${key}`, seen);
      if (key === '__proto__') {
        Object.defineProperty(output, key, {
          value: cloned, enumerable: true, configurable: true, writable: true,
        });
      } else {
        output[key] = cloned;
      }
    }
  }
  seen.delete(value);
  return output;
}

/** @param {unknown} value @returns {string} */
function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => (
    `${JSON.stringify(key)}:${stableJson(value[key])}`
  )).join(',')}}`;
}

/** @param {unknown} type @returns {'PUT' | 'DELETE' | 'TX_COMMIT'} */
function eventType(type) {
  const normalized = String(type).toUpperCase().replaceAll('-', '_');
  if (normalized === 'COMMIT' || normalized === 'TXCOMMIT') return TX_COMMIT;
  if (normalized !== PUT && normalized !== DELETE && normalized !== TX_COMMIT) {
    throw new RangeError(`Unknown CDC event type: ${type}`);
  }
  return normalized;
}

const COMPARISON_OPERATORS = new Set([
  'eq', '$eq', '=', 'ne', '$ne', '!=', 'gt', '$gt', '>', 'gte', '$gte', '>=',
  'lt', '$lt', '<', 'lte', '$lte', '<=', 'in', '$in', 'nin', '$nin',
]);

/** @param {any} actual @param {string} operator @param {any} expected @returns {boolean} */
function compare(actual, operator, expected) {
  switch (operator) {
    case 'eq': case '$eq': case '=': return actual === expected;
    case 'ne': case '$ne': case '!=': return actual !== expected;
    case 'gt': case '$gt': case '>': return actual > expected;
    case 'gte': case '$gte': case '>=': return actual >= expected;
    case 'lt': case '$lt': case '<': return actual < expected;
    case 'lte': case '$lte': case '<=': return actual <= expected;
    case 'in': case '$in': return expected.includes(actual);
    case 'nin': case '$nin': return !expected.includes(actual);
    default: throw new RangeError(`Unknown filter operator: ${operator}`);
  }
}

/**
 * @param {MaterializedViewDefinition['filter']} filter
 * @returns {(row: ViewRow, key: ViewKey) => boolean}
 */
function compileFilter(filter) {
  if (filter === undefined || filter === null) return () => true;
  if (typeof filter === 'function') return (row, key) => filter(row, key) === true;
  assertObject(filter, 'filter');

  /** @param {any} predicate @returns {(row: ViewRow, key: ViewKey) => boolean} */
  const compile = (predicate) => {
    assertObject(predicate, 'filter predicate');
    const predicates = [];
    for (const [field, condition] of Object.entries(predicate)) {
      if (field === '$and' || field === 'and') {
        if (!Array.isArray(condition)) throw new TypeError(`${field} must be an array`);
        const children = condition.map(compile);
        predicates.push((row, key) => children.every((child) => child(row, key)));
        continue;
      }
      if (field === '$or' || field === 'or') {
        if (!Array.isArray(condition)) throw new TypeError(`${field} must be an array`);
        const children = condition.map(compile);
        predicates.push((row, key) => children.some((child) => child(row, key)));
        continue;
      }
      if (field === '$not' || field === 'not') {
        const child = compile(condition);
        predicates.push((row, key) => !child(row, key));
        continue;
      }
      if (condition !== null && typeof condition === 'object' && !Array.isArray(condition)
        && Object.keys(condition).every((operator) => COMPARISON_OPERATORS.has(operator))) {
        for (const [operator, expected] of Object.entries(condition)) {
          if (['in', '$in', 'nin', '$nin'].includes(operator) && !Array.isArray(expected)) {
            throw new TypeError(`${operator} filter value must be an array`);
          }
          predicates.push((row) => compare(row[field], operator, expected));
        }
      } else {
        predicates.push((row) => row[field] === condition);
      }
    }
    return (row, key) => predicates.every((predicate) => predicate(row, key));
  };
  return compile(filter);
}

/**
 * @param {MaterializedViewDefinition['project']} project
 * @returns {(row: ViewRow, key: ViewKey) => ViewRow}
 */
function compileProjection(project) {
  if (project === undefined || project === null) {
    return (row) => cloneJson(row, 'row');
  }
  if (typeof project === 'function') {
    return (row, key) => {
      const projected = project(cloneJson(row, 'row'), key);
      assertObject(projected, 'projection result');
      return cloneJson(projected, 'projection result');
    };
  }
  if (Array.isArray(project)) {
    const fields = [...new Set(project)];
    if (fields.some((field) => typeof field !== 'string' || field.length === 0)) {
      throw new TypeError('project fields must be non-empty strings');
    }
    return (row) => {
      const output = {};
      for (const field of fields) {
        if (!Object.hasOwn(row, field)) continue;
        const value = cloneJson(row[field], `row.${field}`);
        if (field === '__proto__') {
          Object.defineProperty(output, field, {
            value, enumerable: true, configurable: true, writable: true,
          });
        } else {
          output[field] = value;
        }
      }
      return output;
    };
  }
  assertObject(project, 'project');
  const mappings = Object.entries(project);
  if (mappings.some(([, source]) => typeof source !== 'string' && typeof source !== 'function')) {
    throw new TypeError('projection mappings must contain source fields or functions');
  }
  return (row, key) => {
    const output = {};
    for (const [target, source] of mappings) {
      const value = typeof source === 'function' ? source(cloneJson(row, 'row'), key) : row[source];
      if (value === undefined) continue;
      const cloned = cloneJson(value, `projection.${target}`);
      if (target === '__proto__') {
        Object.defineProperty(output, target, {
          value: cloned, enumerable: true, configurable: true, writable: true,
        });
      } else {
        output[target] = cloned;
      }
    }
    return output;
  };
}

/** @param {string} operation @param {any} field @returns {AggregateDefinition} */
function aggregate(operation, field) {
  const op = String(operation).toLowerCase();
  if (!['count', 'sum', 'min', 'max', 'avg'].includes(op)) {
    throw new RangeError(`Unknown aggregate: ${operation}`);
  }
  const normalizedField = field === '*' ? undefined : field;
  if (op !== 'count' && (typeof normalizedField !== 'string' || normalizedField.length === 0)) {
    throw new TypeError(`${op} requires a source field`);
  }
  if (normalizedField !== undefined && typeof normalizedField !== 'string') {
    throw new TypeError('aggregate field must be a string');
  }
  return { op, ...(normalizedField === undefined ? {} : { field: normalizedField }) };
}

/** @param {Record<string, any> | undefined} definitions @returns {Map<string, AggregateDefinition>} */
function normalizeAggregates(definitions) {
  if (definitions === undefined) return new Map([['count', aggregate('count')]]);
  assertObject(definitions, 'aggregates');
  const output = new Map();
  for (const [name, definition] of Object.entries(definitions)) {
    if (name.length === 0) throw new TypeError('aggregate names must not be empty');
    if (typeof definition === 'string') {
      output.set(name, aggregate(definition));
    } else if (Array.isArray(definition)) {
      if (definition.length < 1 || definition.length > 2) {
        throw new TypeError(`aggregate ${name} must be [operation, field]`);
      }
      output.set(name, aggregate(definition[0], definition[1]));
    } else if (definition !== null && typeof definition === 'object') {
      const shorthand = ['count', 'sum', 'min', 'max', 'avg'].find((op) => Object.hasOwn(definition, op));
      const operation = definition.op ?? definition.type ?? definition.aggregate ?? shorthand;
      const field = definition.field ?? definition.column
        ?? (shorthand === undefined ? undefined : definition[shorthand]);
      output.set(name, aggregate(operation, field));
    } else {
      throw new TypeError(`Invalid aggregate definition: ${name}`);
    }
  }
  return output;
}

/** @param {ViewKey} left @param {ViewKey} right @returns {number} */
function compareKeys(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left !== typeof right) return typeof left === 'number' ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** @param {string | number | boolean} value @returns {string} */
function scalarId(value) {
  return `${typeof value}:${String(value)}`;
}

/** @param {string | number | boolean} left @param {string | number | boolean} right */
function compareAggregateValues(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  const leftId = scalarId(left);
  const rightId = scalarId(right);
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

export class MaterializedView {
  /** @param {MaterializedViewDefinition} [definition] */
  constructor(definition = {}) {
    assertObject(definition, 'materialized view definition');
    this.definition = { ...definition };
    this._filter = compileFilter(definition.filter);
    this._filterNeedsIsolation = typeof definition.filter === 'function';
    this._project = compileProjection(definition.project);
    this.groupBy = Array.isArray(definition.groupBy)
      ? [...definition.groupBy]
      : definition.groupBy ?? null;
    if (this.groupBy !== null && typeof this.groupBy !== 'string'
      && typeof this.groupBy !== 'function' && !Array.isArray(this.groupBy)) {
      throw new TypeError('groupBy must be a field, field array, or function');
    }
    if (Array.isArray(this.groupBy) && (this.groupBy.length === 0
      || this.groupBy.some((field) => typeof field !== 'string' || field.length === 0))) {
      throw new TypeError('groupBy fields must be non-empty strings');
    }
    this.aggregates = normalizeAggregates(definition.aggregates ?? definition.aggregations);
    if (this.groupBy === null && (definition.aggregates !== undefined || definition.aggregations !== undefined)) {
      throw new TypeError('aggregates require groupBy');
    }

    /** @type {Map<string, { key: ViewKey, lsn: number, value: ViewRow | null,
     *   projected: ViewRow | null, groupId: string | null, group: any }>} */
    this._versions = new Map();
    /** @type {Map<string, { key: ViewKey, lsn: number, value: ViewRow | null,
     *   projected: ViewRow | null, groupId: string | null, group: any }>} */
    this._rows = new Map();
    /** @type {Map<string, any>} */
    this._groups = new Map();
    this._commitLsns = new Set();
    this._lastLSN = 0;
    this._metrics = {
      applied: 0,
      duplicates: 0,
      outOfOrder: 0,
      inserts: 0,
      updates: 0,
      deletes: 0,
      filtered: 0,
    };
  }

  get lastLSN() { return this._lastLSN; }
  get size() { return this.groupBy === null ? this._rows.size : this._groups.size; }
  get rowCount() { return this._rows.size; }
  get groupCount() { return this._groups.size; }
  get metrics() { return { ...this._metrics }; }

  /**
   * @param {ViewRow} row
   * @param {ViewKey} key
   * @param {number} lsn
   */
  _makeContribution(row, key, lsn) {
    if (!this._filter(row, key)) {
      this._metrics.filtered += 1;
      return {
        key,
        lsn,
        value: this._filterNeedsIsolation ? cloneJson(row, 'row') : row,
        projected: null,
        groupId: null,
        group: null,
      };
    }
    const projected = this._project(row, key);
    let groupId = null;
    let group = null;
    if (this.groupBy !== null) {
      group = this._groupDescriptor(projected, key);
      groupId = group.id;
      this._validateAggregateValues(projected);
    }
    return {
      key,
      lsn,
      value: this._filterNeedsIsolation ? cloneJson(row, 'row') : row,
      projected,
      groupId,
      group,
    };
  }

  /** @param {ViewRow} row @param {ViewKey} key */
  _groupDescriptor(row, key) {
    if (typeof this.groupBy === 'function') {
      const value = this.groupBy(cloneJson(row, 'row'), key) ?? null;
      const cloned = cloneJson(value, 'group key');
      return { id: stableJson(cloned), fields: null, values: cloned };
    }
    const fields = typeof this.groupBy === 'string' ? [this.groupBy] : this.groupBy;
    const values = fields.map((field) => row[field] === undefined ? null : row[field]);
    return { id: stableJson(values), fields, values };
  }

  /** @param {ViewRow} row */
  _validateAggregateValues(row) {
    for (const definition of this.aggregates.values()) {
      if (definition.field === undefined) continue;
      const value = row[definition.field];
      if (value === null || value === undefined) continue;
      if ((definition.op === 'sum' || definition.op === 'avg')
        && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw new TypeError(`${definition.op} field ${definition.field} must contain finite numbers or null`);
      }
      if ((definition.op === 'min' || definition.op === 'max')
        && !['number', 'string', 'boolean'].includes(typeof value)) {
        throw new TypeError(`${definition.op} field ${definition.field} must contain scalar values or null`);
      }
    }
  }

  /** @param {any} definition */
  _newAggregateState(definition) {
    return {
      op: definition.op,
      field: definition.field,
      n: 0,
      sum: 0,
      min: null,
      max: null,
      values: definition.op === 'min' || definition.op === 'max' ? [] : null,
    };
  }

  /** @param {any} state @param {string | number | boolean} value */
  _extremeIndex(state, value) {
    let low = 0;
    let high = state.values.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareAggregateValues(state.values[middle].value, value) < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  /** @param {any} state @param {string | number | boolean} value */
  _extremeAdd(state, value) {
    const index = this._extremeIndex(state, value);
    const bucket = state.values[index];
    if (bucket !== undefined && compareAggregateValues(bucket.value, value) === 0) {
      bucket.count += 1;
    } else {
      state.values.splice(index, 0, { value, count: 1 });
    }
    state.min = state.values[0].value;
    state.max = state.values.at(-1).value;
  }

  /** @param {any} state @param {string | number | boolean} value */
  _extremeRemove(state, value) {
    const index = this._extremeIndex(state, value);
    const bucket = state.values[index];
    if (bucket === undefined || compareAggregateValues(bucket.value, value) !== 0) {
      throw new MaterializedViewError('Materialized view aggregate state is inconsistent');
    }
    bucket.count -= 1;
    if (bucket.count === 0) state.values.splice(index, 1);
    state.min = state.values[0]?.value ?? null;
    state.max = state.values.at(-1)?.value ?? null;
  }

  /** @param {any} contribution */
  _addToGroup(contribution) {
    if (contribution.groupId === null) return;
    let group = this._groups.get(contribution.groupId);
    if (group === undefined) {
      const states = new Map();
      for (const [name, definition] of this.aggregates) {
        states.set(name, this._newAggregateState(definition));
      }
      group = {
        id: contribution.groupId,
        descriptor: contribution.group,
        members: new Map(),
        states,
      };
      this._groups.set(contribution.groupId, group);
    }
    const id = keyId(contribution.key);
    group.members.set(id, contribution.projected);
    for (const state of group.states.values()) this._aggregateAdd(state, contribution.projected);
  }

  /** @param {any} state @param {ViewRow} row */
  _aggregateAdd(state, row) {
    const value = state.field === undefined ? undefined : row[state.field];
    if (state.op === 'count') {
      if (state.field === undefined || (value !== null && value !== undefined)) state.n += 1;
      return;
    }
    if (value === null || value === undefined) return;
    if (state.op === 'sum' || state.op === 'avg') {
      state.sum += value;
      state.n += 1;
    } else {
      this._extremeAdd(state, value);
      state.n += 1;
    }
  }

  /** @param {any} contribution */
  _removeFromGroup(contribution) {
    if (contribution.groupId === null) return;
    const group = this._groups.get(contribution.groupId);
    if (group === undefined) throw new MaterializedViewError('Materialized view group state is inconsistent');
    const id = keyId(contribution.key);
    if (!group.members.delete(id)) {
      throw new MaterializedViewError('Materialized view group member state is inconsistent');
    }
    for (const state of group.states.values()) this._aggregateRemove(state, contribution.projected);
    if (group.members.size === 0) this._groups.delete(contribution.groupId);
  }

  /** @param {any} state @param {ViewRow} row */
  _aggregateRemove(state, row) {
    const value = state.field === undefined ? undefined : row[state.field];
    if (state.op === 'count') {
      if (state.field === undefined || (value !== null && value !== undefined)) state.n -= 1;
      return;
    }
    if (value === null || value === undefined) return;
    if (state.op === 'sum' || state.op === 'avg') {
      state.sum -= value;
      if (Object.is(state.sum, -0)) state.sum = 0;
      state.n -= 1;
      if (state.n === 0) state.sum = 0;
      return;
    }
    this._extremeRemove(state, value);
    state.n -= 1;
  }

  /**
   * Applies one event. Versions are tracked per key, so delayed events and exact
   * duplicates cannot undo newer state. A newer PUT replaces only its old group's
   * contribution and never rescans the source table.
   * @param {Record<string, any>} event
   * @returns {boolean} Whether the event advanced the view.
   */
  apply(event) {
    assertObject(event, 'CDC event');
    const type = eventType(event.type ?? event.op);
    const lsn = event.lsn ?? event.sequence ?? this._lastLSN + 1;
    assertLSN(lsn);
    if (type === TX_COMMIT) {
      if (this._commitLsns.has(lsn)) {
        this._metrics.duplicates += 1;
        return false;
      }
      this._commitLsns.add(lsn);
      this._lastLSN = Math.max(this._lastLSN, lsn);
      this._metrics.applied += 1;
      return true;
    }

    assertKey(event.key);
    const key = event.key;
    const id = keyId(key);
    const previous = this._versions.get(id);
    if (previous !== undefined && lsn <= previous.lsn) {
      if (lsn === previous.lsn) this._metrics.duplicates += 1;
      else this._metrics.outOfOrder += 1;
      return false;
    }

    let contribution;
    if (type === PUT) {
      assertObject(event.value, 'PUT value');
      const value = cloneJson(event.value, 'event.value');
      contribution = this._makeContribution(value, key, lsn);
    } else {
      contribution = { key, lsn, value: null, projected: null, groupId: null, group: null };
    }

    const wasPresent = previous?.value !== null && previous?.value !== undefined;
    if (wasPresent) {
      this._removeFromGroup(previous);
      this._rows.delete(id);
    }
    this._versions.set(id, contribution);
    if (type === PUT) {
      if (contribution.projected !== null) {
        this._rows.set(id, contribution);
        this._addToGroup(contribution);
      }
      this._metrics[wasPresent ? 'updates' : 'inserts'] += 1;
    } else {
      this._metrics.deletes += 1;
    }
    this._lastLSN = Math.max(this._lastLSN, lsn);
    this._metrics.applied += 1;
    return true;
  }

  applyEvent(event) { return this.apply(event); }

  /** @param {Iterable<Record<string, any>>} events @returns {number} */
  applyMany(events) {
    if (events === null || events === undefined || typeof events[Symbol.iterator] !== 'function') {
      throw new TypeError('events must be iterable');
    }
    let applied = 0;
    for (const event of events) {
      if (this.apply(event)) applied += 1;
    }
    return applied;
  }

  applyBatch(events) { return this.applyMany(events); }

  /** @param {ViewKey} key @param {ViewRow} value @param {number} [lsn] */
  put(key, value, lsn) {
    return this.apply({ type: PUT, key, value, ...(lsn === undefined ? {} : { lsn }) });
  }

  insert(key, value, lsn) { return this.put(key, value, lsn); }
  update(key, value, lsn) { return this.put(key, value, lsn); }

  /** @param {ViewKey} key @param {number} [lsn] */
  delete(key, lsn) {
    return this.apply({ type: DELETE, key, ...(lsn === undefined ? {} : { lsn }) });
  }

  /** @param {ViewKey} key @returns {ViewRow | null} */
  get(key) {
    assertKey(key);
    if (this.groupBy !== null) throw new MaterializedViewError('Use rows() to query a grouped view');
    const contribution = this._rows.get(keyId(key));
    return contribution === undefined ? null : cloneJson(contribution.projected, 'row');
  }

  /** @param {ViewKey} key @returns {ViewRow | null} */
  getSource(key) {
    assertKey(key);
    const contribution = this._versions.get(keyId(key));
    return contribution?.value === null || contribution?.value === undefined
      ? null
      : cloneJson(contribution.value, 'row');
  }

  has(key) {
    assertKey(key);
    return this._rows.has(keyId(key));
  }

  /** @returns {Array<{ key: ViewKey, value: ViewRow }>} */
  entries() {
    if (this.groupBy !== null) throw new MaterializedViewError('Grouped views do not have source-key entries');
    return [...this._rows.values()]
      .sort((left, right) => compareKeys(left.key, right.key))
      .map((contribution) => ({
        key: contribution.key,
        value: cloneJson(contribution.projected, 'row'),
      }));
  }

  /** @param {any} group */
  _groupOutput(group) {
    const output = {};
    const { fields, values } = group.descriptor;
    if (fields === null) {
      if (values !== null && typeof values === 'object' && !Array.isArray(values)) {
        Object.assign(output, cloneJson(values, 'group key'));
      } else {
        output.key = cloneJson(values, 'group key');
      }
    } else {
      for (let index = 0; index < fields.length; index += 1) {
        output[fields[index]] = cloneJson(values[index], 'group key');
      }
    }
    for (const [name, state] of group.states) {
      if (state.op === 'count') output[name] = state.n;
      else if (state.op === 'sum') output[name] = state.sum;
      else if (state.op === 'avg') output[name] = state.n === 0 ? null : state.sum / state.n;
      else output[name] = state.op === 'min' ? state.min : state.max;
    }
    return output;
  }

  /** @returns {ViewRow[]} */
  rows() {
    if (this.groupBy === null) return this.entries().map((entry) => entry.value);
    return [...this._groups.values()]
      .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
      .map((group) => this._groupOutput(group));
  }

  get state() { return this.rows(); }
  getState() { return this.rows(); }
  query() { return this.rows(); }
  toJSON() { return this.rows(); }

  clear() {
    this._versions.clear();
    this._rows.clear();
    this._groups.clear();
    this._commitLsns.clear();
    this._lastLSN = 0;
    for (const name of Object.keys(this._metrics)) this._metrics[name] = 0;
  }

  /**
   * Builds a view by applying events in LSN order. Ties retain their input order.
   * @param {Iterable<Record<string, any>>} events
   * @param {MaterializedViewDefinition} [definition]
   */
  static recompute(events, definition = {}) {
    if (events === null || events === undefined || typeof events[Symbol.iterator] !== 'function') {
      throw new TypeError('events must be iterable');
    }
    const ordered = Array.from(events, (event, index) => ({ event, index })).sort((left, right) => {
      const leftLsn = left.event.lsn ?? left.event.sequence;
      const rightLsn = right.event.lsn ?? right.event.sequence;
      if (leftLsn === undefined || rightLsn === undefined) return left.index - right.index;
      return leftLsn - rightLsn || left.index - right.index;
    });
    const view = new MaterializedView(definition);
    view.applyMany(ordered.map(({ event }) => event));
    return view;
  }
}

export const IncrementalMaterializedView = MaterializedView;

/** @param {Iterable<Record<string, any>>} events @param {MaterializedViewDefinition} [definition] */
export function recomputeMaterializedView(events, definition = {}) {
  return MaterializedView.recompute(events, definition).rows();
}

export default MaterializedView;
