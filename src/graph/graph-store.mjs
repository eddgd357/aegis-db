// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';

import { crc32c } from '../storage/crc32.mjs';

const FORMAT_VERSION = 1;
const BINARY_MAGIC = Object.freeze([0x41, 0x47, 0x50, 0x47]);
const BINARY_HEADER_BYTES = 16;
const MAX_JSON_DEPTH = 200;
const textDecoder = new TextDecoder('utf-8', { fatal: true });

/** @typedef {string | number} VertexId */
/** @typedef {string | number} EdgeId */
/** @typedef {{ [key: string]: any }} JsonProperties */
/** @typedef {{ id: VertexId, labels: string[], properties: JsonProperties }} Vertex */
/** @typedef {{ id: EdgeId, source: VertexId, target: VertexId, from: VertexId,
 *   to: VertexId, label: string, properties: JsonProperties, directed: boolean }} Edge */
/** @typedef {{ type: string, [key: string]: any }} GraphOperation */

export class GraphStoreError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class DuplicateVertexError extends GraphStoreError {
  /** @param {VertexId} id */
  constructor(id) {
    super(`Vertex already exists: ${String(id)}`);
    this.id = id;
  }
}

export class DuplicateEdgeError extends GraphStoreError {
  /** @param {EdgeId} id */
  constructor(id) {
    super(`Edge already exists: ${String(id)}`);
    this.id = id;
  }
}

export class VertexNotFoundError extends GraphStoreError {
  /** @param {VertexId} id */
  constructor(id) {
    super(`Vertex does not exist: ${String(id)}`);
    this.id = id;
  }
}

export class EdgeNotFoundError extends GraphStoreError {
  /** @param {EdgeId} id */
  constructor(id) {
    super(`Edge does not exist: ${String(id)}`);
    this.id = id;
  }
}

export class GraphCorruptionError extends GraphStoreError {}

/** @param {unknown} value @param {string} name @returns {asserts value is VertexId | EdgeId} */
function validateId(value, name) {
  if (typeof value === 'string') {
    if (value.length === 0) throw new RangeError(`${name} must not be empty`);
    return;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a non-empty string or a safe integer`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is object} */
function assertObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {unknown} value @param {string} path @param {Set<object>} seen @param {number} [depth=0] */
function validateJson(value, path, seen, depth = 0) {
  if (depth > MAX_JSON_DEPTH) throw new TypeError(`${path} exceeds maximum nesting depth of ${MAX_JSON_DEPTH}`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${path} must contain only finite numbers`);
    return;
  }
  if (typeof value !== 'object') throw new TypeError(`${path} must be JSON-serializable`);
  if (seen.has(value)) throw new TypeError(`${path} must not contain cycles`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) throw new TypeError(`${path} must not contain sparse arrays`);
      validateJson(value[index], `${path}[${index}]`, seen, depth + 1);
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${path} must contain only plain objects and arrays`);
    }
    for (const [key, child] of Object.entries(value)) {
      validateJson(child, `${path}.${key}`, seen, depth + 1);
    }
  }
  seen.delete(value);
}

/** @param {unknown} value @param {string} [name='properties'] @returns {JsonProperties} */
function cloneProperties(value, name = 'properties') {
  assertObject(value, name);
  validateJson(value, name, new Set());
  return JSON.parse(JSON.stringify(value));
}

/** @param {unknown} labels @returns {string[]} */
function normalizeLabels(labels) {
  if (labels === undefined || labels === null) return [];
  const values = typeof labels === 'string' ? [labels] : labels;
  if (!Array.isArray(values)) throw new TypeError('labels must be a string or an array of strings');
  const result = [];
  const seen = new Set();
  for (const label of values) {
    if (typeof label !== 'string' || label.length === 0) {
      throw new TypeError('each label must be a non-empty string');
    }
    if (!seen.has(label)) {
      seen.add(label);
      result.push(label);
    }
  }
  return result;
}

/** @param {unknown} label */
function validateEdgeLabel(label) {
  if (typeof label !== 'string' || label.length === 0) {
    throw new TypeError('edge label must be a non-empty string');
  }
}

/** @param {Vertex} vertex @returns {Vertex} */
function copyVertex(vertex) {
  return {
    id: vertex.id,
    labels: [...vertex.labels],
    properties: cloneProperties(vertex.properties),
  };
}

/** @param {Edge} edge @returns {Edge} */
function copyEdge(edge) {
  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    from: edge.source,
    to: edge.target,
    label: edge.label,
    properties: cloneProperties(edge.properties),
    directed: edge.directed,
  };
}

/** @param {Map<string, Set<VertexId | EdgeId>>} index @param {string} label @param {VertexId | EdgeId} id */
function indexAdd(index, label, id) {
  let ids = index.get(label);
  if (ids === undefined) {
    ids = new Set();
    index.set(label, ids);
  }
  ids.add(id);
}

/** @param {Map<string, Set<VertexId | EdgeId>>} index @param {string} label @param {VertexId | EdgeId} id */
function indexRemove(index, label, id) {
  const ids = index.get(label);
  if (ids === undefined) return;
  ids.delete(id);
  if (ids.size === 0) index.delete(label);
}

/** @param {Map<VertexId, Set<EdgeId>>} adjacency @param {VertexId} vertex @param {EdgeId} edge */
function adjacencyAdd(adjacency, vertex, edge) {
  let edges = adjacency.get(vertex);
  if (edges === undefined) {
    edges = new Set();
    adjacency.set(vertex, edges);
  }
  edges.add(edge);
}

export class GraphStore {
  constructor() {
    /** @type {Map<VertexId, Vertex>} */
    this.vertices = new Map();
    /** @type {Map<EdgeId, Edge>} */
    this.edges = new Map();
    /** @type {Map<VertexId, Set<EdgeId>>} */
    this.outAdjacency = new Map();
    /** @type {Map<VertexId, Set<EdgeId>>} */
    this.inAdjacency = new Map();
    /** @type {Map<string, Set<VertexId>>} */
    this.vertexLabelIndex = new Map();
    /** @type {Map<string, Set<EdgeId>>} */
    this.edgeLabelIndex = new Map();
    this._nextEdgeNumber = 1;
  }

  get vertexCount() { return this.vertices.size; }
  get edgeCount() { return this.edges.size; }
  get order() { return this.vertices.size; }
  get size() { return this.edges.size; }

  /**
   * @param {VertexId | { id: VertexId, labels?: string[] | string, properties?: JsonProperties }} id
   * @param {string[] | string | JsonProperties} [labels=[]]
   * @param {JsonProperties} [properties={}]
   * @returns {Vertex}
   */
  addVertex(id, labels = [], properties = {}) {
    if (id !== null && typeof id === 'object') {
      const vertex = id;
      id = vertex.id;
      labels = vertex.labels ?? [];
      properties = vertex.properties ?? {};
    } else if (labels !== null && typeof labels === 'object' && !Array.isArray(labels)) {
      properties = labels;
      labels = [];
    }
    validateId(id, 'vertex ID');
    if (this.vertices.has(id)) throw new DuplicateVertexError(id);
    const normalizedLabels = normalizeLabels(labels);
    const vertex = { id, labels: normalizedLabels, properties: cloneProperties(properties) };
    this.vertices.set(id, vertex);
    this.outAdjacency.set(id, new Set());
    this.inAdjacency.set(id, new Set());
    for (const label of normalizedLabels) indexAdd(this.vertexLabelIndex, label, id);
    return copyVertex(vertex);
  }

  createVertex(...args) { return this.addVertex(...args); }

  /** @param {VertexId} id */
  hasVertex(id) {
    validateId(id, 'vertex ID');
    return this.vertices.has(id);
  }

  /** @param {VertexId} id @returns {Vertex | null} */
  getVertex(id) {
    validateId(id, 'vertex ID');
    const vertex = this.vertices.get(id);
    return vertex === undefined ? null : copyVertex(vertex);
  }

  /** @param {VertexId} id @returns {Vertex} */
  _requireVertex(id) {
    const vertex = this.vertices.get(id);
    if (vertex === undefined) throw new VertexNotFoundError(id);
    return vertex;
  }

  /** @returns {VertexId[]} */
  vertexIds() { return [...this.vertices.keys()]; }

  /** @param {string} [label] @returns {Vertex[]} */
  getVertices(label) {
    const ids = label === undefined ? this.vertices.keys() : this.vertexLabelIndex.get(label) ?? [];
    return [...ids].map((id) => copyVertex(this.vertices.get(id)));
  }

  /** @param {string} label @returns {VertexId[]} */
  verticesByLabel(label) {
    validateEdgeLabel(label);
    return [...(this.vertexLabelIndex.get(label) ?? [])];
  }

  /**
   * @param {VertexId} id
   * @param {{ labels?: string[] | string, properties?: JsonProperties } | JsonProperties} updates
   * @param {{ merge?: boolean }} [options]
   */
  updateVertex(id, updates = {}, options = {}) {
    const vertex = this._requireVertex(id);
    assertObject(updates, 'vertex updates');
    assertObject(options, 'update options');
    const descriptor = Object.hasOwn(updates, 'labels') || Object.hasOwn(updates, 'properties');
    const properties = descriptor ? updates.properties ?? {} : updates;
    const labels = descriptor && updates.labels !== undefined ? normalizeLabels(updates.labels) : null;
    const merge = options.merge ?? true;
    if (typeof merge !== 'boolean') throw new TypeError('merge must be a boolean');
    const clonedProperties = cloneProperties(properties);
    if (labels !== null) {
      for (const label of vertex.labels) indexRemove(this.vertexLabelIndex, label, id);
      vertex.labels = labels;
      for (const label of labels) indexAdd(this.vertexLabelIndex, label, id);
    }
    vertex.properties = merge ? { ...vertex.properties, ...clonedProperties } : clonedProperties;
    return copyVertex(vertex);
  }

  /** @param {VertexId} id @param {JsonProperties} properties */
  setVertexProperties(id, properties) {
    return this.updateVertex(id, properties, { merge: false });
  }

  /**
   * @param {VertexId} id
   * @param {{ detach?: boolean, required?: boolean }} [options]
   */
  deleteVertex(id, options = {}) {
    validateId(id, 'vertex ID');
    assertObject(options, 'delete options');
    if (!this.vertices.has(id)) {
      if (options.required === true) throw new VertexNotFoundError(id);
      return false;
    }
    const incident = new Set([...this.outAdjacency.get(id), ...this.inAdjacency.get(id)]);
    if (incident.size > 0 && options.detach === false) {
      throw new GraphStoreError(`Vertex has incident edges: ${String(id)}`);
    }
    for (const edgeId of incident) this.deleteEdge(edgeId);
    const vertex = this.vertices.get(id);
    for (const label of vertex.labels) indexRemove(this.vertexLabelIndex, label, id);
    this.vertices.delete(id);
    this.outAdjacency.delete(id);
    this.inAdjacency.delete(id);
    return true;
  }

  removeVertex(...args) { return this.deleteVertex(...args); }

  /**
   * Adds an edge. The object form accepts source/from and target/to aliases.
   * @param {EdgeId | { id?: EdgeId, source?: VertexId, from?: VertexId,
   *   target?: VertexId, to?: VertexId, label: string, properties?: JsonProperties,
   *   directed?: boolean }} id
   * @param {VertexId} [source]
   * @param {VertexId} [target]
   * @param {string} [label]
   * @param {JsonProperties} [properties={}]
   * @param {{ directed?: boolean } | boolean} [options={}]
   * @returns {Edge}
   */
  addEdge(id, source, target, label, properties = {}, options = {}) {
    if (id !== null && typeof id === 'object') {
      const edge = id;
      id = edge.id ?? this._allocateEdgeId();
      source = edge.source ?? edge.from;
      target = edge.target ?? edge.to;
      label = edge.label ?? edge.type;
      properties = edge.properties ?? {};
      options = { directed: edge.directed ?? true };
    }
    validateId(id, 'edge ID');
    validateId(source, 'source vertex ID');
    validateId(target, 'target vertex ID');
    validateEdgeLabel(label);
    assertObject(properties, 'edge properties');
    if (typeof options === 'boolean') options = { directed: options };
    assertObject(options, 'edge options');
    const directed = options.directed ?? true;
    if (typeof directed !== 'boolean') throw new TypeError('directed must be a boolean');
    if (this.edges.has(id)) throw new DuplicateEdgeError(id);
    this._requireVertex(source);
    this._requireVertex(target);
    const edge = {
      id, source, target, from: source, to: target, label,
      properties: cloneProperties(properties), directed,
    };
    this.edges.set(id, edge);
    adjacencyAdd(this.outAdjacency, source, id);
    adjacencyAdd(this.inAdjacency, target, id);
    if (!directed) {
      adjacencyAdd(this.outAdjacency, target, id);
      adjacencyAdd(this.inAdjacency, source, id);
    }
    indexAdd(this.edgeLabelIndex, label, id);
    return copyEdge(edge);
  }

  createEdge(...args) { return this.addEdge(...args); }

  /** @param {VertexId} source @param {VertexId} target @param {string} label
   * @param {JsonProperties} [properties] @param {{ directed?: boolean } | boolean} [options] */
  connect(source, target, label, properties = {}, options = {}) {
    return this.addEdge(this._allocateEdgeId(), source, target, label, properties, options);
  }

  _allocateEdgeId() {
    while (true) {
      if (!Number.isSafeInteger(this._nextEdgeNumber) || this._nextEdgeNumber < 1
        || this._nextEdgeNumber >= Number.MAX_SAFE_INTEGER) {
        throw new RangeError('Automatic edge ID space is exhausted');
      }
      const id = `e${this._nextEdgeNumber}`;
      this._nextEdgeNumber += 1;
      if (!this.edges.has(id)) return id;
    }
  }

  /** @param {EdgeId} id */
  hasEdge(id) {
    validateId(id, 'edge ID');
    return this.edges.has(id);
  }

  /** @param {EdgeId} id @returns {Edge | null} */
  getEdge(id) {
    validateId(id, 'edge ID');
    const edge = this.edges.get(id);
    return edge === undefined ? null : copyEdge(edge);
  }

  /** @param {EdgeId} id @returns {Edge} */
  _requireEdge(id) {
    const edge = this.edges.get(id);
    if (edge === undefined) throw new EdgeNotFoundError(id);
    return edge;
  }

  /** @returns {EdgeId[]} */
  edgeIds() { return [...this.edges.keys()]; }

  /** @param {string} [label] @returns {Edge[]} */
  getEdges(label) {
    const ids = label === undefined ? this.edges.keys() : this.edgeLabelIndex.get(label) ?? [];
    return [...ids].map((id) => copyEdge(this.edges.get(id)));
  }

  /** @param {string} label @returns {EdgeId[]} */
  edgesByLabel(label) {
    validateEdgeLabel(label);
    return [...(this.edgeLabelIndex.get(label) ?? [])];
  }

  /** @param {EdgeId} id @param {{ properties?: JsonProperties, label?: string } | JsonProperties} updates
   * @param {{ merge?: boolean }} [options] */
  updateEdge(id, updates = {}, options = {}) {
    const edge = this._requireEdge(id);
    assertObject(updates, 'edge updates');
    assertObject(options, 'update options');
    const descriptor = Object.hasOwn(updates, 'properties') || Object.hasOwn(updates, 'label');
    const properties = descriptor ? updates.properties ?? {} : updates;
    const label = descriptor && updates.label !== undefined ? updates.label : null;
    if (label !== null) validateEdgeLabel(label);
    const merge = options.merge ?? true;
    if (typeof merge !== 'boolean') throw new TypeError('merge must be a boolean');
    const clonedProperties = cloneProperties(properties);
    if (label !== null) {
      indexRemove(this.edgeLabelIndex, edge.label, id);
      edge.label = label;
      indexAdd(this.edgeLabelIndex, edge.label, id);
    }
    edge.properties = merge ? { ...edge.properties, ...clonedProperties } : clonedProperties;
    return copyEdge(edge);
  }

  /** @param {EdgeId} id @param {JsonProperties} properties */
  setEdgeProperties(id, properties) {
    return this.updateEdge(id, properties, { merge: false });
  }

  /** @param {EdgeId} id @param {{ required?: boolean }} [options] */
  deleteEdge(id, options = {}) {
    validateId(id, 'edge ID');
    assertObject(options, 'delete options');
    const edge = this.edges.get(id);
    if (edge === undefined) {
      if (options.required === true) throw new EdgeNotFoundError(id);
      return false;
    }
    this.outAdjacency.get(edge.source)?.delete(id);
    this.inAdjacency.get(edge.target)?.delete(id);
    if (!edge.directed) {
      this.outAdjacency.get(edge.target)?.delete(id);
      this.inAdjacency.get(edge.source)?.delete(id);
    }
    indexRemove(this.edgeLabelIndex, edge.label, id);
    this.edges.delete(id);
    return true;
  }

  removeEdge(...args) { return this.deleteEdge(...args); }

  /** @param {VertexId} id @returns {Edge[]} */
  outEdges(id) {
    this._requireVertex(id);
    return [...this.outAdjacency.get(id)].map((edgeId) => copyEdge(this.edges.get(edgeId)));
  }

  getOutEdges(id) { return this.outEdges(id); }

  /** @param {VertexId} id @returns {Edge[]} */
  inEdges(id) {
    this._requireVertex(id);
    return [...this.inAdjacency.get(id)].map((edgeId) => copyEdge(this.edges.get(edgeId)));
  }

  getInEdges(id) { return this.inEdges(id); }

  /** @param {VertexId} id @returns {Edge[]} */
  incidentEdges(id) {
    this._requireVertex(id);
    return [...new Set([...this.outAdjacency.get(id), ...this.inAdjacency.get(id)])]
      .map((edgeId) => copyEdge(this.edges.get(edgeId)));
  }

  /** @param {VertexId} id @param {'out' | 'in' | 'both'} [direction='out'] @returns {VertexId[]} */
  neighbors(id, direction = 'out') {
    this._requireVertex(id);
    if (!['out', 'in', 'both'].includes(direction)) throw new RangeError('direction must be out, in, or both');
    const edgeIds = direction === 'out'
      ? this.outAdjacency.get(id)
      : direction === 'in'
        ? this.inAdjacency.get(id)
        : new Set([...this.outAdjacency.get(id), ...this.inAdjacency.get(id)]);
    const result = new Set();
    for (const edgeId of edgeIds) {
      const edge = this.edges.get(edgeId);
      result.add(edge.source === id ? edge.target : edge.source);
    }
    return [...result];
  }

  outNeighbors(id) { return this.neighbors(id, 'out'); }
  inNeighbors(id) { return this.neighbors(id, 'in'); }

  /**
   * Applies every operation synchronously or restores the exact prior graph.
   * @param {GraphOperation[]} operations
   * @returns {any[]}
   */
  batch(operations) {
    if (!Array.isArray(operations)) throw new TypeError('batch operations must be an array');
    const snapshot = this.toJSON();
    const results = [];
    try {
      for (const operation of operations) {
        assertObject(operation, 'batch operation');
        const type = String(operation.type ?? '').replace(/[-_]/gu, '').toLowerCase();
        switch (type) {
          case 'addvertex':
          case 'createvertex':
            results.push(this.addVertex(operation.vertex ?? {
              id: operation.id, labels: operation.labels, properties: operation.properties,
            }));
            break;
          case 'updatevertex':
            results.push(this.updateVertex(operation.id, operation.updates ?? {
              labels: operation.labels, properties: operation.properties,
            }, operation.options));
            break;
          case 'deletevertex':
          case 'removevertex':
            results.push(this.deleteVertex(operation.id, operation));
            break;
          case 'addedge':
          case 'createedge':
            results.push(this.addEdge(operation.edge ?? {
              id: operation.id ?? this._allocateEdgeId(),
              source: operation.source ?? operation.from,
              target: operation.target ?? operation.to,
              label: operation.label ?? operation.relationshipType,
              properties: operation.properties,
              directed: operation.directed ?? true,
            }));
            break;
          case 'updateedge':
            results.push(this.updateEdge(operation.id, operation.updates ?? {
              label: operation.label, properties: operation.properties,
            }, operation.options));
            break;
          case 'deleteedge':
          case 'removeedge':
            results.push(this.deleteEdge(operation.id, operation));
            break;
          default:
            throw new TypeError(`Unknown graph operation: ${String(operation.type)}`);
        }
      }
      return results;
    } catch (error) {
      this._restore(snapshot);
      throw error;
    }
  }

  applyBatch(operations) { return this.batch(operations); }
  writeBatch(operations) { return this.batch(operations); }
  mutate(operations) { return this.batch(operations); }

  /** @template T @param {(graph: GraphStore) => T} callback @returns {T} */
  transaction(callback) {
    if (typeof callback !== 'function') throw new TypeError('transaction callback must be a function');
    const snapshot = this.toJSON();
    try {
      return callback(this);
    } catch (error) {
      this._restore(snapshot);
      throw error;
    }
  }

  atomic(callback) { return this.transaction(callback); }

  /** @param {ReturnType<GraphStore['toJSON']>} snapshot */
  _restore(snapshot) {
    const restored = GraphStore.fromJSON(snapshot);
    this.vertices = restored.vertices;
    this.edges = restored.edges;
    this.outAdjacency = restored.outAdjacency;
    this.inAdjacency = restored.inAdjacency;
    this.vertexLabelIndex = restored.vertexLabelIndex;
    this.edgeLabelIndex = restored.edgeLabelIndex;
    this._nextEdgeNumber = restored._nextEdgeNumber;
  }

  clear() {
    this.vertices.clear();
    this.edges.clear();
    this.outAdjacency.clear();
    this.inAdjacency.clear();
    this.vertexLabelIndex.clear();
    this.edgeLabelIndex.clear();
    this._nextEdgeNumber = 1;
  }

  toJSON() {
    return {
      version: FORMAT_VERSION,
      nextEdgeNumber: this._nextEdgeNumber,
      vertices: [...this.vertices.values()].map(copyVertex),
      edges: [...this.edges.values()].map(copyEdge),
    };
  }

  /** @param {number} [space=0] */
  serializeJSON(space = 0) {
    if (!Number.isSafeInteger(space) || space < 0 || space > 10) {
      throw new RangeError('JSON indentation must be an integer from 0 to 10');
    }
    return JSON.stringify(this.toJSON(), null, space);
  }

  toJSONString(space = 0) { return this.serializeJSON(space); }

  /** @returns {Buffer} */
  toBinary() {
    const payload = Buffer.from(this.serializeJSON(), 'utf8');
    const result = Buffer.alloc(BINARY_HEADER_BYTES + payload.length);
    Buffer.from(BINARY_MAGIC).copy(result, 0);
    result.writeUInt32LE(FORMAT_VERSION, 4);
    result.writeUInt32LE(payload.length, 8);
    result.writeUInt32LE(crc32c(payload), 12);
    payload.copy(result, BINARY_HEADER_BYTES);
    return result;
  }

  serializeBinary() { return this.toBinary(); }

  /** @param {{ format?: 'json' | 'binary', space?: number } | 'json' | 'binary'} [options] */
  serialize(options = {}) {
    if (typeof options === 'string') options = { format: options };
    const format = options.format ?? 'binary';
    if (format === 'json') return this.serializeJSON(options.space ?? 0);
    if (format === 'binary') return this.toBinary();
    throw new RangeError('format must be json or binary');
  }

  /** @param {string | object | GraphStore} input @returns {GraphStore} */
  static fromJSON(input) {
    try {
      const data = input instanceof GraphStore ? input.toJSON()
        : typeof input === 'string' ? JSON.parse(input) : input;
      assertObject(data, 'graph snapshot');
      if (data.version !== FORMAT_VERSION || !Array.isArray(data.vertices) || !Array.isArray(data.edges)) {
        throw new GraphCorruptionError('Unsupported or incomplete graph snapshot');
      }
      const graph = new GraphStore();
      for (const vertex of data.vertices) graph.addVertex(vertex);
      for (const edge of data.edges) graph.addEdge(edge);
      const next = data.nextEdgeNumber ?? 1;
      if (!Number.isSafeInteger(next) || next < 1) throw new RangeError('Invalid next edge number');
      graph._nextEdgeNumber = next;
      while (graph.edges.has(`e${graph._nextEdgeNumber}`)) {
        if (graph._nextEdgeNumber >= Number.MAX_SAFE_INTEGER) {
          throw new RangeError('Automatic edge ID space is exhausted');
        }
        graph._nextEdgeNumber += 1;
      }
      return graph;
    } catch (error) {
      if (error instanceof GraphCorruptionError) throw error;
      throw new GraphCorruptionError('Invalid graph snapshot', { cause: error });
    }
  }

  /** @param {Uint8Array} bytes @returns {GraphStore} */
  static fromBinary(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('binary graph must be a Uint8Array');
    if (bytes.length < BINARY_HEADER_BYTES
      || !BINARY_MAGIC.every((byte, index) => bytes[index] === byte)) {
      throw new GraphCorruptionError('Invalid graph binary header');
    }
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buffer.readUInt32LE(4) !== FORMAT_VERSION) {
      throw new GraphCorruptionError('Unsupported graph binary version');
    }
    const length = buffer.readUInt32LE(8);
    if (length !== bytes.length - BINARY_HEADER_BYTES) {
      throw new GraphCorruptionError('Graph binary length mismatch');
    }
    const payload = buffer.subarray(BINARY_HEADER_BYTES);
    if (buffer.readUInt32LE(12) !== crc32c(payload)) {
      throw new GraphCorruptionError('Graph binary checksum mismatch');
    }
    try {
      return GraphStore.fromJSON(textDecoder.decode(payload));
    } catch (error) {
      if (error instanceof GraphCorruptionError) throw error;
      throw new GraphCorruptionError('Invalid graph binary payload', { cause: error });
    }
  }

  /** @param {string | object | Uint8Array} input */
  static deserialize(input) {
    return input instanceof Uint8Array ? GraphStore.fromBinary(input) : GraphStore.fromJSON(input);
  }

  clone() { return GraphStore.fromJSON(this); }

  /**
   * @param {string} path
   * @param {{ format?: 'json' | 'binary', space?: number, sync?: boolean, data?: Uint8Array | string }} [options]
   */
  async save(path, options = {}) {
    if (typeof path !== 'string' || path.length === 0) throw new TypeError('path must be a non-empty string');
    assertObject(options, 'save options');
    const format = options.format ?? (extname(path).toLowerCase() === '.json' ? 'json' : 'binary');
    if (format !== 'json' && format !== 'binary') throw new RangeError('format must be json or binary');
    const data = options.data ?? (format === 'json' ? `${this.serializeJSON(options.space ?? 2)}\n` : this.toBinary());
    const destination = resolve(path);
    await fs.mkdir(dirname(destination), { recursive: true });
    const temporary = joinSafeTemporary(destination);
    let handle;
    try {
      handle = await fs.open(temporary, 'wx');
      await handle.writeFile(data);
      if (options.sync !== false) await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, destination);
      if (options.sync !== false) {
        let directory;
        try {
          directory = await fs.open(dirname(destination), 'r');
          await directory.sync();
        } catch (error) {
          if (error?.code !== 'EPERM' && error?.code !== 'EINVAL' && error?.code !== 'EISDIR') throw error;
        } finally {
          await directory?.close();
        }
      }
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return destination;
  }

  saveJSON(path, options = {}) { return this.save(path, { ...options, format: 'json' }); }
  saveBinary(path, options = {}) { return this.save(path, { ...options, format: 'binary' }); }

  /** @param {string} path @returns {Promise<GraphStore>} */
  static async load(path) {
    if (typeof path !== 'string' || path.length === 0) throw new TypeError('path must be a non-empty string');
    const data = await fs.readFile(path);
    const binary = BINARY_MAGIC.every((byte, index) => data[index] === byte);
    if (binary) return GraphStore.fromBinary(data);
    try {
      return GraphStore.fromJSON(data.toString('utf8'));
    } catch (error) {
      if (error instanceof GraphCorruptionError) throw error;
      throw new GraphCorruptionError('Invalid persisted graph', { cause: error });
    }
  }

  static open(path) { return GraphStore.load(path); }
  static fromFile(path) { return GraphStore.load(path); }

  stats() {
    return {
      vertices: this.vertices.size,
      edges: this.edges.size,
      vertexLabels: this.vertexLabelIndex.size,
      edgeLabels: this.edgeLabelIndex.size,
      directedEdges: [...this.edges.values()].filter((edge) => edge.directed).length,
      undirectedEdges: [...this.edges.values()].filter((edge) => !edge.directed).length,
    };
  }
}

/** @param {string} destination */
function joinSafeTemporary(destination) {
  return `${destination}.${process.pid}.${randomUUID()}.tmp`;
}

export default GraphStore;
