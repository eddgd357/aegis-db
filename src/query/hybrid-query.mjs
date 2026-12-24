// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { performance } from 'node:perf_hooks';

/** @typedef {string | number} DocumentId */
/** @typedef {{ id: DocumentId, score?: number, distance?: number, similarity?: number, metadata?: any, text?: string, snippet?: string }} RankedInput */
/** @typedef {{ text: number, vector: number }} FusionWeights */
/** @typedef {{ name: string, inputCount: number, outputCount: number, candidateCount: number, prunedCount: number, pruningRatio: number, latencyMs: number }} QueryStage */

/** @param {unknown} value @param {string} name @returns {Record<string, any>} */
function objectOption(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return /** @type {Record<string, any>} */ (value);
}

/** @param {unknown} value @param {string} name @returns {asserts value is DocumentId} */
function validateId(value, name = 'document ID') {
  if (typeof value === 'string') {
    if (value.length === 0) throw new RangeError(`${name} must not be empty`);
    return;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a non-empty string or a safe integer`);
  }
}

/**
 * Numbers sort numerically before strings; strings use code-unit order.
 * @param {DocumentId} left @param {DocumentId} right @returns {number}
 */
export function compareDocumentIds(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left !== typeof right) return typeof left === 'number' ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** @param {unknown} value @param {string} name @returns {number} */
function finiteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @param {boolean} [positive=false] @returns {number} */
function countOption(value, name, positive = false) {
  if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0)) {
    throw new RangeError(`${name} must be a ${positive ? 'positive' : 'non-negative'} safe integer`);
  }
  return /** @type {number} */ (value);
}

/** @param {unknown} value @param {string} name @returns {number} */
function candidateCount(value, name) {
  if (value === Number.POSITIVE_INFINITY) return value;
  return countOption(value, name);
}

/** @param {unknown} value @param {string} name @returns {number} */
function weightOption(value, name) {
  const weight = finiteNumber(value, name);
  if (weight < 0) throw new RangeError(`${name} must be non-negative`);
  return weight;
}

/**
 * @param {Record<string, any>} [options={}]
 * @param {FusionWeights} [defaults={ text: 1, vector: 1 }]
 * @returns {FusionWeights}
 */
function fusionWeights(options = {}, defaults = { text: 1, vector: 1 }) {
  const weights = options.weights === undefined ? {} : objectOption(options.weights, 'weights');
  const text = weightOption(
    options.textWeight ?? options.bm25Weight ?? weights.text ?? weights.bm25 ?? defaults.text,
    'text weight',
  );
  const vector = weightOption(
    options.vectorWeight ?? weights.vector ?? defaults.vector,
    'vector weight',
  );
  if (text === 0 && vector === 0) throw new RangeError('at least one fusion weight must be positive');
  return { text, vector };
}

/** @param {unknown} entry @param {string} source @returns {RankedInput} */
function rankedEntry(entry, source) {
  if (typeof entry === 'string' || typeof entry === 'number') {
    validateId(entry);
    return { id: entry, score: 0 };
  }
  const value = objectOption(entry, `${source} result`);
  validateId(value.id, `${source} result ID`);
  return value;
}

/** @param {RankedInput[]} results @param {string} source @returns {RankedInput[]} */
function uniqueResults(results, source) {
  const seen = new Set();
  return results.map((entry) => {
    const normalized = rankedEntry(entry, source);
    if (seen.has(normalized.id)) throw new RangeError(`${source} results contain duplicate ID: ${String(normalized.id)}`);
    seen.add(normalized.id);
    return normalized;
  });
}

/** @param {RankedInput} entry @returns {number} */
function textOrderingScore(entry) {
  return finiteNumber(entry.score ?? 0, `BM25 score for ${String(entry.id)}`);
}

/** @param {RankedInput} entry @returns {number} */
function vectorOrderingScore(entry) {
  if (entry.distance !== undefined) return -finiteNumber(entry.distance, `vector distance for ${String(entry.id)}`);
  return finiteNumber(entry.similarity ?? entry.score ?? 0, `vector similarity for ${String(entry.id)}`);
}

/** @param {RankedInput} entry @returns {number} */
function vectorSimilarity(entry) {
  if (entry.similarity !== undefined) return finiteNumber(entry.similarity, `vector similarity for ${String(entry.id)}`);
  if (entry.score !== undefined) return finiteNumber(entry.score, `vector score for ${String(entry.id)}`);
  return vectorOrderingScore(entry);
}

/**
 * Fuses two complete ranked lists using one-based Reciprocal Rank Fusion ranks.
 * Source scores determine ranks; equal scores and equal fused scores use IDs.
 *
 * @param {RankedInput[]} [textResults=[]]
 * @param {RankedInput[]} [vectorResults=[]]
 * @param {{ rrfK?: number, rankConstant?: number, weights?: { text?: number, bm25?: number, vector?: number },
 *   textWeight?: number, bm25Weight?: number, vectorWeight?: number, limit?: number }} [options={}]
 */
export function reciprocalRankFusion(textResults = [], vectorResults = [], options = {}) {
  if (!Array.isArray(textResults) || !Array.isArray(vectorResults)) {
    throw new TypeError('RRF inputs must be arrays');
  }
  objectOption(options, 'RRF options');
  const rrfK = finiteNumber(options.rrfK ?? options.rankConstant ?? 60, 'rrfK');
  if (rrfK < 0) throw new RangeError('rrfK must be non-negative');
  const weights = fusionWeights(options);
  const limit = options.limit === undefined ? Number.POSITIVE_INFINITY : candidateCount(options.limit, 'fusion limit');
  const text = uniqueResults(textResults, 'BM25').sort((left, right) => (
    textOrderingScore(right) - textOrderingScore(left) || compareDocumentIds(left.id, right.id)
  ));
  const vector = uniqueResults(vectorResults, 'vector').sort((left, right) => (
    vectorOrderingScore(right) - vectorOrderingScore(left) || compareDocumentIds(left.id, right.id)
  ));

  /** @type {Map<DocumentId, any>} */
  const fused = new Map();
  const add = (entry, source, rank) => {
    const weight = weights[source];
    const contribution = weight / (rrfK + rank);
    let result = fused.get(entry.id);
    if (result === undefined) {
      result = {
        id: entry.id,
        score: 0,
        rrfScore: 0,
        textScore: null,
        bm25Score: null,
        vectorScore: null,
        vectorDistance: null,
        textRank: null,
        bm25Rank: null,
        vectorRank: null,
        contributions: { text: 0, bm25: 0, vector: 0 },
        metadata: undefined,
      };
      fused.set(entry.id, result);
    }
    result.score += contribution;
    result.rrfScore = result.score;
    result.contributions[source] = contribution;
    if (source === 'text') {
      result.contributions.bm25 = contribution;
      result.textScore = textOrderingScore(entry);
      result.bm25Score = result.textScore;
      result.textRank = rank;
      result.bm25Rank = rank;
      result.metadata = entry.metadata;
      if (entry.text !== undefined) result.text = entry.text;
      if (entry.snippet !== undefined) result.snippet = entry.snippet;
    } else {
      result.vectorScore = vectorSimilarity(entry);
      result.vectorDistance = entry.distance ?? null;
      result.vectorRank = rank;
      if (result.metadata === undefined) result.metadata = entry.metadata;
    }
  };
  for (let index = 0; index < text.length; index += 1) add(text[index], 'text', index + 1);
  for (let index = 0; index < vector.length; index += 1) add(vector[index], 'vector', index + 1);
  return [...fused.values()]
    .sort((left, right) => right.score - left.score || compareDocumentIds(left.id, right.id))
    .slice(0, limit);
}

export const rrf = reciprocalRankFusion;

/** @param {any} graph @returns {any} */
function graphStore(graph) {
  return graph?.graph !== undefined && typeof graph.getVertex !== 'function' ? graph.graph : graph;
}

/**
 * Deterministic breadth-first expansion. Each vertex is returned once at its
 * shortest hop distance; the origin is excluded unless includeStart is true.
 *
 * @param {any} graph
 * @param {DocumentId} start
 * @param {{ hops?: number, maxHops?: number, k?: number, direction?: 'out'|'in'|'both',
 *   edgeLabels?: string[]|string, labels?: string[]|string, includeStart?: boolean }} [options={}]
 * @returns {Array<{ id: DocumentId, hops: number, distance: number }>}
 */
export function expandGraph(graph, start, options = {}) {
  graph = graphStore(graph);
  objectOption(options, 'graph expansion options');
  validateId(start, 'graph start vertex ID');
  const maxHops = countOption(options.hops ?? options.maxHops ?? options.k ?? 1, 'graph hops');
  const direction = String(options.direction ?? 'out').toLowerCase();
  if (!['out', 'in', 'both'].includes(direction)) throw new RangeError('graph direction must be out, in, or both');
  const includeStart = options.includeStart ?? false;
  if (typeof includeStart !== 'boolean') throw new TypeError('includeStart must be a boolean');
  const labelInput = options.edgeLabels ?? options.labels;
  const labels = labelInput === undefined ? null : new Set(typeof labelInput === 'string' ? [labelInput] : labelInput);
  if (labels !== null && (!Array.isArray(labelInput) && typeof labelInput !== 'string'
    || [...labels].some((label) => typeof label !== 'string' || label.length === 0))) {
    throw new TypeError('edgeLabels must be a non-empty string or an array of non-empty strings');
  }
  if (graph === null || graph === undefined) return [];
  if (typeof graph !== 'object') throw new TypeError('graph must be a GraphStore');
  if (typeof graph.getVertex === 'function' && graph.getVertex(start) === null) return [];
  if (typeof graph.getVertex !== 'function' && typeof graph.hasVertex === 'function' && !graph.hasVertex(start)) return [];

  const distances = new Map([[start, 0]]);
  let frontier = [start];
  for (let depth = 0; depth < maxHops && frontier.length > 0; depth += 1) {
    const next = new Set();
    for (const current of frontier) {
      const method = direction === 'out' ? 'outEdges' : direction === 'in' ? 'inEdges' : 'incidentEdges';
      if (typeof graph[method] !== 'function') throw new TypeError(`graph must implement ${method}()`);
      for (const edge of graph[method](current)) {
        if (labels !== null && !labels.has(edge.label ?? edge.type)) continue;
        let neighbor;
        if (direction === 'out') {
          if (edge.source === current) neighbor = edge.target;
          else if (edge.directed === false && edge.target === current) neighbor = edge.source;
          else continue;
        } else if (direction === 'in') {
          if (edge.target === current) neighbor = edge.source;
          else if (edge.directed === false && edge.source === current) neighbor = edge.target;
          else continue;
        } else if (edge.source === current) neighbor = edge.target;
        else if (edge.target === current) neighbor = edge.source;
        else continue;
        if (!distances.has(neighbor)) next.add(neighbor);
      }
    }
    const ordered = [...next].sort(compareDocumentIds);
    for (const id of ordered) distances.set(id, depth + 1);
    frontier = ordered;
  }
  return [...distances]
    .filter(([id]) => includeStart || id !== start)
    .map(([id, hops]) => ({ id, hops, distance: hops }))
    .sort((left, right) => left.hops - right.hops || compareDocumentIds(left.id, right.id));
}

export const graphExpansion = expandGraph;

/** @param {any} value @returns {{ id: DocumentId, distance?: number }} */
function geoResult(value) {
  const distances = [];
  const seen = new Set();
  let current = value;
  while (current !== null && typeof current === 'object' && Object.hasOwn(current, 'value')
    && (Object.hasOwn(current, 'distance') || Object.hasOwn(current, 'bbox'))) {
    if (seen.has(current)) throw new TypeError('geo result wrappers must not contain cycles');
    seen.add(current);
    distances.push(current.distance);
    current = current.value;
  }
  let result;
  if (typeof current === 'string' || typeof current === 'number') {
    validateId(current, 'geo result ID');
    result = { id: current };
  } else {
    const entry = objectOption(current, 'geo result');
    validateId(entry.id, 'geo result ID');
    result = { id: entry.id };
  }
  for (let index = distances.length - 1; index >= 0; index -= 1) {
    if (typeof distances[index] === 'number') result.distance = distances[index];
  }
  return result;
}

/** @param {DocumentId} id @param {Map<DocumentId, number>} distances @returns {number|undefined} */
function geoDistance(id, distances) {
  return distances.get(id);
}

/** @param {Set<DocumentId>|null} left @param {Set<DocumentId>} right @returns {Set<DocumentId>} */
function intersectIds(left, right) {
  if (left === null) return new Set(right);
  const result = new Set();
  for (const id of left) if (right.has(id)) result.add(id);
  return result;
}

/** @param {any} request @param {string} name @returns {any} */
function optionalSpec(request, name) {
  if (request === null || request === undefined || request === false) return null;
  return request;
}

/** @param {number} distance @param {string|undefined} metric @returns {number} */
function hnswSimilarity(distance, metric) {
  if (metric === 'cosine') return 1 - distance;
  if (metric === 'dot-product') return -distance;
  return 1 / (1 + distance);
}

export class HybridQuery {
  /**
   * @param {{ bm25?: any, bm25Index?: any, textIndex?: any, vector?: any, hnsw?: any,
   *   vectorIndex?: any, geo?: any, rtree?: any, geoIndex?: any, graph?: any, graphStore?: any,
   *   rrfK?: number, weights?: object, textWeight?: number, vectorWeight?: number,
   *   candidateLimit?: number, limit?: number, clock?: () => number }} engines
   * @param {any} [vectorEngine] @param {Record<string, any>} [options]
   */
  constructor(engines, vectorEngine = undefined, options = {}) {
    if (engines !== null && typeof engines === 'object' && typeof engines.search === 'function'
      && vectorEngine !== null && typeof vectorEngine === 'object' && typeof vectorEngine.search === 'function') {
      engines = { ...options, bm25: engines, vector: vectorEngine };
    } else if (vectorEngine !== undefined) {
      throw new TypeError('positional construction requires BM25 and HNSW indexes');
    }
    engines = objectOption(engines, 'hybrid query engines');
    this.bm25 = engines.bm25 ?? engines.bm25Index ?? engines.textIndex ?? null;
    this.vector = engines.vector ?? engines.hnsw ?? engines.vectorIndex ?? null;
    this.geo = engines.geo ?? engines.rtree ?? engines.geoIndex ?? null;
    this.graph = graphStore(engines.graph ?? engines.graphStore ?? null);
    for (const [name, engine] of [['BM25', this.bm25], ['vector', this.vector]]) {
      if (engine !== null && (typeof engine !== 'object' || typeof engine.search !== 'function')) {
        throw new TypeError(`${name} index must implement search()`);
      }
    }
    this.rrfK = finiteNumber(engines.rrfK ?? 60, 'rrfK');
    if (this.rrfK < 0) throw new RangeError('rrfK must be non-negative');
    this.weights = fusionWeights(engines);
    this.candidateLimit = candidateCount(engines.candidateLimit ?? 100, 'candidateLimit');
    this.limit = candidateCount(engines.limit ?? 10, 'limit');
    this.clock = engines.clock ?? (() => performance.now());
    if (typeof this.clock !== 'function') throw new TypeError('clock must be a function');
  }

  /** @param {any} request @param {any} [vector] @param {Record<string, any>} [options={}] @returns {Record<string, any>} */
  _request(request, vector = undefined, options = {}) {
    if (typeof request === 'string') request = { ...options, text: request, vector };
    else if (Array.isArray(request) || ArrayBuffer.isView(request)) request = { ...options, vector: request };
    else {
      if (vector !== undefined) throw new TypeError('vector must be supplied with a text query');
      request = objectOption(request, 'hybrid query request');
    }
    const text = optionalSpec(request.text ?? request.textQuery ?? request.query ?? request.bm25Query, 'text');
    const embedding = optionalSpec(request.vector ?? request.vectorQuery ?? request.embedding, 'vector');
    const limit = candidateCount(request.limit ?? request.k ?? this.limit, 'limit');
    const requestedCandidates = request.candidateLimit ?? request.candidates
      ?? (this.candidateLimit === Number.POSITIVE_INFINITY || limit <= this.candidateLimit
        ? this.candidateLimit : limit);
    const candidateLimit = candidateCount(requestedCandidates, 'candidateLimit');
    const rrfK = finiteNumber(request.rrfK ?? request.rankConstant ?? this.rrfK, 'rrfK');
    if (rrfK < 0) throw new RangeError('rrfK must be non-negative');
    const weights = fusionWeights(request, this.weights);
    const geo = request.geo === null || request.geo === undefined ? null : objectOption(request.geo, 'geo filter');
    const graph = request.graph === null || request.graph === undefined ? null : request.graph;
    const filterMode = String(request.filterMode ?? geo?.filterMode ?? geo?.strategy
      ?? (request.postFilter === true || geo?.postFilter === true ? 'post' : 'pre')).toLowerCase();
    if (!['pre', 'post'].includes(filterMode)) throw new RangeError('filterMode must be pre or post');
    const predicate = request.predicate ?? request.where ?? (typeof request.filter === 'function' ? request.filter : null);
    if (predicate !== null && typeof predicate !== 'function') throw new TypeError('predicate must be a function');
    if (geo?.predicate !== undefined && typeof geo.predicate !== 'function') throw new TypeError('geo predicate must be a function');
    return {
      original: request, text, vector: embedding, limit, candidateLimit, rrfK, weights,
      geo, graph, filterMode, predicate, geoPredicate: geo?.predicate ?? null,
    };
  }

  /** @param {Record<string, any>} geo @returns {{ ids: Set<DocumentId>, distances: Map<DocumentId, number>, inputCount: number }} */
  _geoCandidates(geo) {
    const inputCount = this.geo?.size ?? 0;
    if (this.geo === null) return { ids: new Set(), distances: new Map(), inputCount };
    const kind = String(geo.type ?? geo.mode ?? geo.kind
      ?? (geo.bbox !== undefined || geo.box !== undefined ? 'bbox' : geo.radius !== undefined || geo.radiusMeters !== undefined ? 'radius' : 'knn')).toLowerCase();
    let values;
    if (kind === 'bbox' || kind === 'box') {
      const box = geo.bbox ?? geo.box ?? geo;
      if (typeof this.geo.search !== 'function') throw new TypeError('geo index must implement search()');
      values = this.geo.search(box);
    } else if (kind === 'radius') {
      if (typeof this.geo.radiusSearch !== 'function') throw new TypeError('geo index must implement radiusSearch()');
      values = this.geo.radiusSearch(geo.center ?? geo.point, geo.radius ?? geo.radiusMeters, { withDistances: true });
    } else if (kind === 'knn' || kind === 'nearest') {
      if (typeof this.geo.knn !== 'function') throw new TypeError('geo index must implement knn()');
      values = this.geo.knn(geo.center ?? geo.point, countOption(geo.k ?? geo.limit ?? 1, 'geo k'), { withDistances: true });
    } else throw new RangeError(`unsupported geo filter: ${kind}`);

    const ids = new Set();
    const distances = new Map();
    for (const value of values) {
      const result = geoResult(value);
      ids.add(result.id);
      if (result.distance !== undefined) {
        distances.set(result.id, Math.min(geoDistance(result.id, distances) ?? Number.POSITIVE_INFINITY, result.distance));
      }
    }
    return { ids, distances, inputCount };
  }

  /** @param {any} graphOption @returns {{ options: Record<string, any>, start: DocumentId|null }} */
  _graphRequest(graphOption) {
    if (graphOption === null) return { options: {}, start: null };
    if (typeof graphOption === 'string' || typeof graphOption === 'number') return { options: {}, start: graphOption };
    const options = objectOption(graphOption, 'graph filter');
    return { options, start: options.start ?? options.startVertex ?? options.source ?? options.vertex ?? null };
  }

  /**
   * @param {any} request @param {any} [vector] @param {Record<string, any>} [options={}]
   * @returns {{ results: any[], explain: object, trace: object }}
   */
  query(request, vector = undefined, options = {}) {
    const settings = this._request(request, vector, options);
    const stages = [];
    let totalLatencyMs = 0;
    const stage = (name, inputCount, outputCount, started) => {
      const latencyMs = Math.max(0, finiteNumber(this.clock(), 'clock value') - started);
      totalLatencyMs += latencyMs;
      const prunedCount = Math.max(0, inputCount - outputCount);
      const trace = {
        name, inputCount, outputCount, candidateCount: outputCount, prunedCount,
        pruningRatio: inputCount === 0 ? 0 : prunedCount / inputCount,
        latencyMs,
      };
      stages.push(trace);
      return trace;
    };
    const started = () => finiteNumber(this.clock(), 'clock value');
    const now = started();

    let geoCandidates = null;
    if (settings.geo !== null) {
      const begin = started();
      geoCandidates = this._geoCandidates(settings.geo);
      stage('geo-filter', geoCandidates.inputCount, geoCandidates.ids.size, begin);
    }

    let graphCandidates = null;
    let graphDistances = new Map();
    const graphRequest = this._graphRequest(settings.graph);
    if (graphRequest.start !== null) {
      validateId(graphRequest.start, 'graph start vertex ID');
      const begin = started();
      const expanded = expandGraph(this.graph, graphRequest.start, graphRequest.options);
      graphCandidates = new Set(expanded.map((entry) => entry.id));
      graphDistances = new Map(expanded.map((entry) => [entry.id, entry.hops]));
      const inputCount = this.graph?.vertexCount ?? this.graph?.getVertices?.().length ?? 0;
      stage('graph-expansion', inputCount, graphCandidates.size, begin);
    }

    let eligible = null;
    if (geoCandidates !== null) eligible = intersectIds(eligible, geoCandidates.ids);
    if (graphCandidates !== null) eligible = intersectIds(eligible, graphCandidates);
    const pre = settings.filterMode === 'pre';
    const predicates = [settings.predicate, settings.geoPredicate].filter((predicate) => predicate !== null);
    const accepts = (metadata, id, result = undefined) => (
      (eligible === null || eligible.has(id)) && predicates.every((predicate) => predicate(metadata, id, result) === true)
    );

    const textSpec = settings.text;
    const textQuery = textSpec !== null && typeof textSpec === 'object' && !Array.isArray(textSpec)
      ? textSpec.query ?? textSpec.text : textSpec;
    const textOptions = textSpec !== null && typeof textSpec === 'object' && !Array.isArray(textSpec)
      ? textSpec.options ?? textSpec : {};
    let textResults = [];
    if (textQuery !== null && textQuery !== undefined && settings.weights.text > 0) {
      if (typeof textQuery !== 'string') throw new TypeError('text query must be a string');
      const begin = started();
      const filterBeforeRetrieval = pre && (eligible !== null || predicates.length > 0);
      if (this.bm25 !== null && eligible?.size !== 0 && settings.candidateLimit !== 0) {
        textResults = this.bm25.search(textQuery, {
          ...textOptions,
          limit: filterBeforeRetrieval ? Number.POSITIVE_INFINITY : settings.candidateLimit,
          offset: 0,
        });
        if (filterBeforeRetrieval) {
          textResults = textResults.filter((entry) => accepts(entry.metadata, entry.id)).slice(0, settings.candidateLimit);
        }
      }
      stage('bm25-search', this.bm25?.size ?? 0, textResults.length, begin);
    }

    const vectorSpec = settings.vector;
    const vectorQuery = vectorSpec !== null && typeof vectorSpec === 'object' && !Array.isArray(vectorSpec)
      && !ArrayBuffer.isView(vectorSpec) ? vectorSpec.query ?? vectorSpec.vector ?? vectorSpec.embedding : vectorSpec;
    const vectorOptions = vectorSpec !== null && typeof vectorSpec === 'object' && !Array.isArray(vectorSpec)
      && !ArrayBuffer.isView(vectorSpec) ? vectorSpec.options ?? vectorSpec : {};
    let vectorResults = [];
    if (vectorQuery !== null && vectorQuery !== undefined && settings.weights.vector > 0) {
      const begin = started();
      if (this.vector !== null && eligible?.size !== 0 && settings.candidateLimit !== 0) {
        const suppliedFilter = vectorOptions.filter;
        if (suppliedFilter !== undefined && typeof suppliedFilter !== 'function') throw new TypeError('vector filter must be a function');
        const filterBeforeRetrieval = pre && (eligible !== null || predicates.length > 0);
        const filter = filterBeforeRetrieval || suppliedFilter !== undefined ? (metadata, id) => (
          (suppliedFilter === undefined || suppliedFilter(metadata, id) === true)
          && (!filterBeforeRetrieval || accepts(metadata, id))
        ) : undefined;
        const k = settings.candidateLimit === Number.POSITIVE_INFINITY
          ? this.vector.size : settings.candidateLimit;
        vectorResults = this.vector.search(vectorQuery, {
          ...vectorOptions,
          k,
          filter,
        });
        vectorResults = vectorResults.map((entry) => ({
          ...entry,
          similarity: hnswSimilarity(entry.distance, this.vector.metric),
        }));
      }
      stage('vector-search', this.vector?.size ?? 0, vectorResults.length, begin);
    }

    const fusionBegin = started();
    let fused = reciprocalRankFusion(textResults, vectorResults, {
      rrfK: settings.rrfK,
      weights: settings.weights,
    });
    stage('reciprocal-rank-fusion', textResults.length + vectorResults.length, fused.length, fusionBegin);

    fused = fused.map((entry) => {
      const enriched = { ...entry };
      if (geoCandidates?.distances.has(entry.id)) enriched.geoDistance = geoCandidates.distances.get(entry.id);
      if (graphDistances.has(entry.id)) {
        enriched.hops = graphDistances.get(entry.id);
        enriched.graphDistance = enriched.hops;
      }
      return enriched;
    });

    if (!pre && (eligible !== null || predicates.length > 0)) {
      const begin = started();
      const inputCount = fused.length;
      fused = fused.filter((entry) => accepts(entry.metadata, entry.id, entry));
      stage('post-filter', inputCount, fused.length, begin);
    }

    const limitBegin = started();
    const results = fused.slice(0, settings.limit);
    stage('limit', fused.length, results.length, limitBegin);
    const initialCandidates = textResults.length + vectorResults.length;
    const explain = {
      filterMode: settings.filterMode,
      rrfK: settings.rrfK,
      weights: { ...settings.weights },
      candidateLimit: settings.candidateLimit,
      candidateCounts: {
        bm25: textResults.length,
        text: textResults.length,
        vector: vectorResults.length,
        geo: geoCandidates?.ids.size ?? null,
        graph: graphCandidates?.size ?? null,
        fused: fused.length,
        returned: results.length,
      },
      pruningRatio: initialCandidates === 0 ? 0 : Math.max(0, initialCandidates - results.length) / initialCandidates,
      stages,
      totalLatencyMs,
    };
    const totalBeginOffset = finiteNumber(this.clock(), 'clock value') - now;
    explain.wallLatencyMs = Math.max(totalLatencyMs, totalBeginOffset);
    return { results, explain, trace: explain };
  }

  /** @param {any} request @param {any} [vector] @param {Record<string, any>} [options={}] @returns {any[]} */
  search(request, vector = undefined, options = {}) {
    return this.query(request, vector, options).results;
  }

  execute(request, vector = undefined, options = {}) { return this.query(request, vector, options); }

  explain(request, vector = undefined, options = {}) { return this.query(request, vector, options).explain; }

  /**
   * Runs a hybrid query constrained to vertices reachable from start. Accepts
   * recommend(start, request) or recommend({ graph: { start, ... }, ... }).
   */
  recommend(start, request = {}) {
    if (arguments.length === 1 && start !== null && typeof start === 'object' && !Array.isArray(start)) {
      return this.query(start);
    }
    objectOption(request, 'recommendation request');
    const graph = request.graph !== null && typeof request.graph === 'object' ? request.graph : {};
    return this.query({ ...request, graph: { ...graph, start } });
  }
}

/** @param {Record<string, any>} engines @returns {HybridQuery} */
export function createHybridQuery(engines) {
  return new HybridQuery(engines);
}

export default HybridQuery;
