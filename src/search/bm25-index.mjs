// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';

import { crc32c } from '../storage/crc32.mjs';
import { Analyzer } from './analyzer.mjs';

const MAGIC = Object.freeze([0x41, 0x47, 0x42, 0x4d]);
const FORMAT_VERSION = 1;
const HEADER_BYTES = 16;
const CHECKSUM_BYTES = 4;
const MAX_FUZZY_DISTANCE = 2;
const SAFE_HIGHLIGHT_TAGS = new Set(['b', 'code', 'em', 'i', 'mark', 'small', 'span', 'strong', 'sub', 'sup', 'u']);
const HTML_ESCAPES = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' });
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

/**
 * @typedef {string | number} DocumentId
 * @typedef {import('./analyzer.mjs').AnalyzedToken} AnalyzedToken
 * @typedef {{ id: DocumentId, text: string, metadata: any, tokens: AnalyzedToken[], length: number }} DocumentRecord
 * @typedef {{ type: string, term?: string, terms?: AnalyzedToken[], raw?: string, fuzzy?: number | null, left?: QueryNode, right?: QueryNode, child?: QueryNode }} QueryNode
 * @typedef {{ k1?: number, b?: number, defaultOperator?: 'AND' | 'OR', fuzzyMaxDistance?: number, maxFuzzyExpansions?: number, analyzer?: import('./analyzer.mjs').AnalyzerOptions }} BM25Options
 * @typedef {{ limit?: number, offset?: number, defaultOperator?: 'AND' | 'OR', fuzzy?: boolean | number, maxEditDistance?: number, fuzzyDistance?: number, maxFuzzyExpansions?: number, snippet?: boolean, snippetLength?: number, highlightTag?: string }} SearchOptions
 */

/** @param {unknown} value @param {string} name @returns {asserts value is string} */
function assertText(value, name) {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
}

/** @param {unknown} value @param {string} name @returns {object} */
function objectOption(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function nonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function fuzzyDistance(value, name) {
  nonNegativeInteger(value, name);
  if (value > MAX_FUZZY_DISTANCE) throw new RangeError(`${name} must be between 0 and ${MAX_FUZZY_DISTANCE}`);
  return value;
}

/** @param {string} value @returns {string} */
function escapeHtml(value) {
  return value.replaceAll(/[&<>"']/gu, (character) => HTML_ESCAPES[character]);
}

/** @param {string} text @param {number} start @param {number} end @returns {number} */
function codePointLength(text, start = 0, end = text.length) {
  let length = 0;
  for (let index = start; index < end; length += 1) {
    index += text.codePointAt(index) > 0xffff ? 2 : 1;
  }
  return length;
}

/** @param {string} text @param {number} position @returns {number} */
function offsetAtCodePoint(text, position) {
  if (position <= 0) return 0;
  let offset = 0;
  for (let index = 0; index < position && offset < text.length; index += 1) {
    offset += text.codePointAt(offset) > 0xffff ? 2 : 1;
  }
  return offset;
}

/** @param {unknown} value @returns {asserts value is DocumentId} */
function validateDocumentId(value) {
  if (typeof value === 'string') {
    if (value.length === 0) throw new RangeError('document ID must not be empty');
    return;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError('document ID must be a non-empty string or a safe integer');
  }
}

/** @param {DocumentId} left @param {DocumentId} right @returns {number} */
function compareIds(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  const a = String(left);
  const b = String(right);
  if (a < b) return -1;
  if (a > b) return 1;
  return typeof left === 'number' ? -1 : 1;
}

/** @typedef {{ id: DocumentId, score: number, document: DocumentRecord }} RankedDocument */

/** @param {RankedDocument} left @param {RankedDocument} right @returns {number} */
function compareRanked(left, right) {
  return right.score - left.score || compareIds(left.id, right.id);
}

/** @param {RankedDocument[]} heap @param {RankedDocument} value */
function pushWorstRanked(heap, value) {
  let index = heap.length;
  heap.push(value);
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (compareRanked(heap[parent], value) >= 0) break;
    heap[index] = heap[parent];
    index = parent;
  }
  heap[index] = value;
}

/** @param {RankedDocument[]} heap @param {RankedDocument} value */
function replaceWorstRanked(heap, value) {
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    const child = right < heap.length && compareRanked(heap[right], heap[left]) > 0 ? right : left;
    if (compareRanked(heap[child], value) <= 0) break;
    heap[index] = heap[child];
    index = child;
  }
  heap[index] = value;
}

/**
 * Computes the Levenshtein edit distance over Unicode code points. When a
 * maximum is supplied, values greater than it may be returned as maximum + 1.
 *
 * @param {string} left
 * @param {string} right
 * @param {number} [maxDistance=Number.POSITIVE_INFINITY]
 * @returns {number}
 */
export function levenshtein(left, right, maxDistance = Number.POSITIVE_INFINITY) {
  assertText(left, 'left string');
  assertText(right, 'right string');
  if (maxDistance !== Number.POSITIVE_INFINITY) nonNegativeInteger(maxDistance, 'maximum edit distance');
  if (left === right) return 0;
  let a = Array.from(left);
  let b = Array.from(right);
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  if (a.length > b.length) [a, b] = [b, a];
  if (b.length - a.length > maxDistance) return maxDistance + 1;

  let prefix = 0;
  while (prefix < a.length && a[prefix] === b[prefix]) prefix += 1;
  a = a.slice(prefix);
  b = b.slice(prefix);
  let suffix = 0;
  while (suffix < a.length && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  a = a.slice(0, a.length - suffix);
  b = b.slice(0, b.length - suffix);
  if (a.length === 0) return b.length;
  if (b.length - a.length > maxDistance) return maxDistance + 1;

  const band = Math.min(maxDistance, b.length);
  let previous = new Array(a.length + 1).fill(Infinity);
  let current = new Array(a.length + 1).fill(Infinity);
  for (let index = 0; index <= Math.min(a.length, band); index += 1) previous[index] = index;
  for (let row = 1; row <= b.length; row += 1) {
    const from = Math.max(0, row - band);
    const to = Math.min(a.length, row + band);
    if (from > to) return maxDistance + 1;
    if (from === 0) current[0] = row;
    else current[from - 1] = Infinity;
    let minimum = from === 0 ? row : Infinity;
    for (let column = Math.max(1, from); column <= to; column += 1) {
      const substitution = previous[column - 1] + (a[column - 1] === b[row - 1] ? 0 : 1);
      current[column] = Math.min(previous[column] + 1, current[column - 1] + 1, substitution);
      minimum = Math.min(minimum, current[column]);
    }
    if (minimum > maxDistance) return maxDistance + 1;
    [previous, current] = [current, previous];
  }
  return previous[a.length];
}

export const editDistance = levenshtein;

/** @param {string} query @returns {Array<{ type: string, value: string }>} */
function lexQuery(query) {
  assertText(query, 'query');
  const tokens = [];
  let index = 0;
  while (index < query.length) {
    const character = query[index];
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }
    if (character === '(' || character === ')') {
      tokens.push({ type: character, value: character });
      index += 1;
      continue;
    }
    if (character === '"') {
      let value = '';
      let closed = false;
      index += 1;
      while (index < query.length) {
        if (query[index] === '"') {
          closed = true;
          index += 1;
          break;
        }
        if (query[index] === '\\' && index + 1 < query.length && (query[index + 1] === '"' || query[index + 1] === '\\')) {
          value += query[index + 1];
          index += 2;
        } else {
          value += query[index];
          index += 1;
        }
      }
      if (!closed) throw new SyntaxError('unterminated phrase query');
      tokens.push({ type: 'phrase', value });
      continue;
    }
    let value = '';
    while (index < query.length && !/[\s()"]/u.test(query[index])) {
      value += query[index];
      index += 1;
    }
    const operator = value.toUpperCase();
    tokens.push({
      type: operator === 'AND' || operator === 'OR' || operator === 'NOT' ? operator : 'term',
      value,
    });
  }
  return tokens;
}

const MAX_QUERY_DEPTH = 200;

/** @param {unknown} root */
function assertQueryDepth(root) {
  const pending = [{ value: root, depth: 1, exiting: false }];
  const active = new WeakSet();
  const seen = new WeakSet();
  while (pending.length > 0) {
    const { value, depth, exiting } = pending.pop();
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    if (exiting) {
      active.delete(value);
      seen.add(value);
      continue;
    }
    if (active.has(value)) throw new SyntaxError('search query AST must not contain cycles');
    if (depth > MAX_QUERY_DEPTH) throw new SyntaxError(`search query exceeds maximum nesting depth of ${MAX_QUERY_DEPTH}`);
    active.add(value);
    pending.push({ value, depth, exiting: true });
    if (Array.isArray(value)) {
      for (const child of value) pending.push({ value: child, depth: depth + 1, exiting: false });
    } else {
      if (value.type === 'term' || value.type === 'phrase' || value.type === 'empty') continue;
      if (value.child !== undefined) pending.push({ value: value.child, depth: depth + 1, exiting: false });
      if (value.left !== undefined) pending.push({ value: value.left, depth: depth + 1, exiting: false });
      if (value.right !== undefined) pending.push({ value: value.right, depth: depth + 1, exiting: false });
    }
  }
}

class QueryParser {
  /** @param {string} query @param {Analyzer} analyzer @param {'AND' | 'OR'} defaultOperator @param {number} defaultFuzzyDistance */
  constructor(query, analyzer, defaultOperator, defaultFuzzyDistance) {
    this.tokens = lexQuery(query);
    this.index = 0;
    this.analyzer = analyzer;
    this.defaultOperator = defaultOperator;
    this.defaultFuzzyDistance = defaultFuzzyDistance;
    this.depth = 0;
  }

  /** @returns {{ type: string, value: string } | undefined} */
  peek() {
    return this.tokens[this.index];
  }

  /** @param {string} type @returns {boolean} */
  consume(type) {
    if (this.peek()?.type !== type) return false;
    this.index += 1;
    return true;
  }

  /** @returns {QueryNode} */
  parse() {
    if (this.tokens.length === 0) return { type: 'empty' };
    const node = this.parseOr();
    if (this.index !== this.tokens.length) throw new SyntaxError(`unexpected query token: ${this.peek().value}`);
    assertQueryDepth(node);
    return node;
  }

  /** @returns {QueryNode} */
  parseOr() {
    let node = this.parseAnd();
    while (this.consume('OR')) node = this.combine(node, 'or', this.parseAnd());
    return node;
  }

  /** @returns {QueryNode} */
  parseAnd() {
    let node = this.parseUnary();
    while (this.index < this.tokens.length) {
      if (this.consume('AND')) {
        node = this.combine(node, 'and', this.parseUnary());
      } else if (this.startsUnary(this.peek())) {
        node = this.combine(node, this.defaultOperator === 'OR' ? 'or' : 'and', this.parseUnary());
      } else {
        break;
      }
    }
    return node;
  }

  /** @param {{ type: string } | undefined} token @returns {boolean} */
  startsUnary(token) {
    return token !== undefined && (token.type === 'term' || token.type === 'phrase' || token.type === 'NOT' || token.type === '(');
  }

  /** @returns {QueryNode} */
  parseUnary() {
    this.depth += 1;
    if (this.depth > MAX_QUERY_DEPTH) throw new SyntaxError(`search query exceeds maximum nesting depth of ${MAX_QUERY_DEPTH}`);
    try {
      if (this.consume('NOT')) return { type: 'not', child: this.parseUnary() };
      if (this.consume('(')) {
        const node = this.parseOr();
        if (!this.consume(')')) throw new SyntaxError('unclosed query parenthesis');
        return node;
      }
      const token = this.peek();
      if (token === undefined) throw new SyntaxError('query ends with an operator');
      if (token.type === ')') throw new SyntaxError('unexpected closing parenthesis');
      if (token.type === 'AND' || token.type === 'OR') throw new SyntaxError(`unexpected ${token.type} operator`);
      this.index += 1;
      if (token.type === 'phrase') {
        const terms = this.analyzer.analyze(token.value);
        return terms.length === 0 ? { type: 'empty' } : { type: 'phrase', terms, raw: token.value };
      }
      const fuzzyMatch = /^(.*)~(\d*)$/su.exec(token.value);
      const raw = fuzzyMatch === null ? token.value : fuzzyMatch[1];
      let fuzzy = null;
      if (fuzzyMatch !== null) fuzzy = fuzzyMatch[2] === '' ? this.defaultFuzzyDistance : fuzzyDistance(Number(fuzzyMatch[2]), 'fuzzy edit distance');
      const terms = this.analyzer.analyze(raw);
      if (terms.length === 0) return { type: 'empty' };
      if (terms.length === 1) return { type: 'term', term: terms[0].term, raw, fuzzy };
      let node = { type: 'term', term: terms[0].term, raw, fuzzy };
      for (let index = 1; index < terms.length; index += 1) {
        node = this.combine(node, 'and', { type: 'term', term: terms[index].term, raw, fuzzy });
      }
      return node;
    } finally {
      this.depth -= 1;
    }
  }

  /** @param {QueryNode} left @param {'and' | 'or'} type @param {QueryNode} right @returns {QueryNode} */
  combine(left, type, right) {
    if (left.type === 'empty') return right;
    if (right.type === 'empty') return left;
    return { type, left, right };
  }
}

/** @param {Uint8Array} bytes @param {number} expectedLength */
function assertSerializedLength(bytes, expectedLength) {
  if (bytes.length !== expectedLength) throw new RangeError('BM25 index length mismatch');
}

export class BM25Index {
  /** @param {BM25Options & import('./analyzer.mjs').AnalyzerOptions} [options={}] */
  constructor(options = {}) {
    objectOption(options, 'BM25 options');
    this.k1 = options.k1 ?? 1.2;
    this.b = options.b ?? 0.75;
    if (typeof this.k1 !== 'number' || !Number.isFinite(this.k1) || this.k1 < 0) {
      throw new RangeError('k1 must be a non-negative finite number');
    }
    if (typeof this.b !== 'number' || !Number.isFinite(this.b) || this.b < 0 || this.b > 1) {
      throw new RangeError('b must be a finite number between 0 and 1');
    }
    this.defaultOperator = (options.defaultOperator ?? 'AND').toUpperCase();
    if (this.defaultOperator !== 'AND' && this.defaultOperator !== 'OR') {
      throw new RangeError('defaultOperator must be AND or OR');
    }
    this.fuzzyMaxDistance = options.fuzzyMaxDistance ?? MAX_FUZZY_DISTANCE;
    this.maxFuzzyExpansions = options.maxFuzzyExpansions ?? 64;
    fuzzyDistance(this.fuzzyMaxDistance, 'fuzzyMaxDistance');
    if (!Number.isSafeInteger(this.maxFuzzyExpansions) || this.maxFuzzyExpansions < 1) {
      throw new RangeError('maxFuzzyExpansions must be a positive safe integer');
    }
    const analyzerOptions = options.analyzer ?? options;
    this.analyzer = options.analyzer instanceof Analyzer ? options.analyzer : new Analyzer(analyzerOptions);

    /** @type {Map<string, Map<DocumentId, number[]>>} */
    this.postings = new Map();
    /** @type {Map<DocumentId, DocumentRecord>} */
    this.documents = new Map();
    /** @type {Set<DocumentId>} */
    this.tombstones = new Set();
    this._totalLength = 0;
  }

  /** @returns {number} */
  get size() {
    return this.documents.size;
  }

  /** @returns {number} */
  get documentCount() {
    return this.documents.size;
  }

  /** @returns {number} */
  get averageDocumentLength() {
    return this.documents.size === 0 ? 0 : this._totalLength / this.documents.size;
  }

  /** @returns {number} */
  get avgDocumentLength() {
    return this.averageDocumentLength;
  }

  /** @param {DocumentId | { id: DocumentId, text?: string, content?: string, metadata?: any }} id @param {string} [text] @param {any} [metadata=null] @returns {DocumentId} */
  addDocument(id, text, metadata = null) {
    if (id !== null && typeof id === 'object') {
      const document = id;
      id = document.id;
      metadata = document.metadata ?? metadata;
      text = document.text ?? document.content;
    }
    validateDocumentId(id);
    assertText(text, 'document text');
    if (this.documents.has(id)) this._remove(id, false);
    const tokens = this.analyzer.analyze(text);
    const document = {
      id,
      text,
      metadata,
      tokens,
      length: tokens.length,
    };
    this.documents.set(id, document);
    this.tombstones.delete(id);
    this._totalLength += tokens.length;

    for (const token of tokens) {
      let posting = this.postings.get(token.term);
      if (posting === undefined) {
        posting = new Map();
        this.postings.set(token.term, posting);
      }
      let positions = posting.get(id);
      if (positions === undefined) {
        positions = [];
        posting.set(id, positions);
      }
      positions.push(token.position);
    }
    return id;
  }

  /** @param {DocumentId | { id: DocumentId, text?: string, content?: string, metadata?: any }} id @param {string} [text] @param {any} [metadata=null] @returns {DocumentId} */
  add(id, text, metadata = null) {
    return this.addDocument(id, text, metadata);
  }

  /** @param {DocumentId | { id: DocumentId, text?: string, content?: string, metadata?: any }} id @param {string} [text] @param {any} [metadata=null] @returns {DocumentId} */
  updateDocument(id, text, metadata = null) {
    return this.addDocument(id, text, metadata);
  }

  /** @param {DocumentId | { id: DocumentId, text?: string, content?: string, metadata?: any }} id @param {string} [text] @param {any} [metadata=null] @returns {DocumentId} */
  update(id, text, metadata = null) {
    return this.addDocument(id, text, metadata);
  }

  /** @param {DocumentId} id @param {boolean} tombstone @returns {boolean} */
  _remove(id, tombstone) {
    const document = this.documents.get(id);
    if (document === undefined) {
      if (tombstone) this.tombstones.add(id);
      return false;
    }
    const terms = new Set(document.tokens.map((token) => token.term));
    for (const term of terms) {
      const posting = this.postings.get(term);
      posting.delete(id);
      if (posting.size === 0) this.postings.delete(term);
    }
    this.documents.delete(id);
    this._totalLength -= document.length;
    if (tombstone) this.tombstones.add(id);
    else this.tombstones.delete(id);
    return true;
  }

  /** @param {DocumentId} id @returns {boolean} */
  deleteDocument(id) {
    validateDocumentId(id);
    return this._remove(id, true);
  }

  /** @param {DocumentId} id @returns {boolean} */
  delete(id) {
    return this.deleteDocument(id);
  }

  /** @param {DocumentId} id @returns {boolean} */
  remove(id) {
    return this.deleteDocument(id);
  }

  /** @param {DocumentId} id @returns {boolean} */
  hasDocument(id) {
    validateDocumentId(id);
    return this.documents.has(id);
  }

  /** @param {DocumentId} id @returns {{ id: DocumentId, text: string, metadata: any } | undefined} */
  getDocument(id) {
    validateDocumentId(id);
    const document = this.documents.get(id);
    return document === undefined ? undefined : { id: document.id, text: document.text, metadata: document.metadata };
  }

  /** @param {DocumentId} id @returns {{ id: DocumentId, text: string, metadata: any } | undefined} */
  get(id) {
    return this.getDocument(id);
  }

  /** @returns {{ documents: number, terms: number, postings: number, totalLength: number, averageDocumentLength: number, tombstones: number }} */
  stats() {
    let postings = 0;
    for (const posting of this.postings.values()) postings += posting.size;
    return {
      documents: this.documents.size,
      terms: this.postings.size,
      postings,
      totalLength: this._totalLength,
      averageDocumentLength: this.averageDocumentLength,
      tombstones: this.tombstones.size,
    };
  }

  /** @param {number} df @param {number} frequency @param {number} length @returns {number} */
  _score(df, frequency, length) {
    const documents = this.documents.size;
    const idf = Math.log(1 + (documents - df + 0.5) / (df + 0.5));
    const normalization = 1 - this.b + this.b * (length / (this.averageDocumentLength || 1));
    return idf * ((frequency * (this.k1 + 1)) / (frequency + this.k1 * normalization));
  }

  /** @param {QueryNode} node @param {SearchOptions} options @returns {Map<DocumentId, number>} */
  _evaluate(node, options) {
    switch (node.type) {
      case 'empty': return new Map();
      case 'term': return this._evaluateTerm(node, options);
      case 'phrase': return this._evaluatePhrase(node);
      case 'not': {
        const excluded = this._evaluate(node.child, options);
        const result = new Map();
        for (const id of this.documents.keys()) if (!excluded.has(id)) result.set(id, 0);
        return result;
      }
      case 'and': {
        const left = this._evaluate(node.left, options);
        const right = this._evaluate(node.right, options);
        const result = new Map();
        const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
        for (const [id, score] of smaller) {
          if (larger.has(id)) result.set(id, score + larger.get(id));
        }
        return result;
      }
      case 'or': {
        const result = this._evaluate(node.left, options);
        const right = this._evaluate(node.right, options);
        for (const [id, score] of right) result.set(id, (result.get(id) ?? 0) + score);
        return result;
      }
      default: throw new RangeError(`unknown query node type: ${node.type}`);
    }
  }

  /** @param {QueryNode} node @param {SearchOptions} options @returns {Map<DocumentId, number>} */
  _evaluateTerm(node, options) {
    const fuzzy = this._fuzzyDistance(node.fuzzy, options);
    const terms = fuzzy === null
      ? [{ term: node.term, distance: 0 }]
      : this._expandTerm(node.term, fuzzy, options.maxFuzzyExpansions ?? this.maxFuzzyExpansions);
    const result = new Map();
    const documentCount = this.documents.size;
    const averageLength = documentCount === 0 ? 0 : this._totalLength / documentCount;
    for (const { term, distance } of terms) {
      const posting = this.postings.get(term);
      if (posting === undefined) continue;
      const weight = 1 / (1 + distance);
      const idf = Math.log(1 + (documentCount - posting.size + 0.5) / (posting.size + 0.5));
      for (const [id, positions] of posting) {
        const document = this.documents.get(id);
        const normalization = 1 - this.b + this.b * (document.length / (averageLength || 1));
        const score = idf * ((positions.length * (this.k1 + 1))
          / (positions.length + this.k1 * normalization)) * weight;
        result.set(id, Math.max(result.get(id) ?? 0, score));
      }
    }
    return result;
  }

  /** @param {QueryNode} node @returns {Map<DocumentId, number>} */
  _evaluatePhrase(node) {
    const terms = node.terms;
    const first = this.postings.get(terms[0].term);
    if (first === undefined) return new Map();
    const basePosition = terms[0].position;
    const candidates = new Set(first.keys());
    for (let index = 1; index < terms.length; index += 1) {
      const posting = this.postings.get(terms[index].term);
      if (posting === undefined) return new Map();
      for (const id of candidates) if (!posting.has(id)) candidates.delete(id);
    }

    const occurrences = new Map();
    for (const id of candidates) {
      const firstPositions = first.get(id);
      const cursors = new Array(terms.length).fill(0);
      let count = 0;
      for (const position of firstPositions) {
        let matches = true;
        for (let index = 1; index < terms.length; index += 1) {
          const positions = this.postings.get(terms[index].term).get(id);
          const expected = position + terms[index].position - basePosition;
          let cursor = cursors[index];
          while (cursor < positions.length && positions[cursor] < expected) cursor += 1;
          cursors[index] = cursor;
          if (positions[cursor] !== expected) {
            matches = false;
            break;
          }
        }
        if (matches) count += 1;
      }
      if (count > 0) occurrences.set(id, count);
    }
    for (const [id, frequency] of occurrences) {
      occurrences.set(id, this._score(occurrences.size, frequency, this.documents.get(id).length));
    }
    return occurrences;
  }

  /** @param {number | null | undefined} explicit @param {SearchOptions} options @returns {number | null} */
  _fuzzyDistance(explicit, options) {
    if (explicit !== null && explicit !== undefined) return fuzzyDistance(explicit, 'fuzzy edit distance');
    const enabled = options.fuzzy ?? false;
    if (enabled === false) return null;
    if (typeof enabled !== 'boolean' && typeof enabled !== 'number') throw new TypeError('fuzzy must be a boolean or an edit distance');
    const distance = typeof enabled === 'number'
      ? enabled
      : options.maxEditDistance ?? options.fuzzyDistance ?? this.fuzzyMaxDistance;
    return fuzzyDistance(distance, 'fuzzy edit distance');
  }

  /** @param {string} term @param {number} distance @param {number} limit @returns {Array<{ term: string, distance: number }>} */
  _expandTerm(term, distance, limit) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('maxFuzzyExpansions must be a positive safe integer');
    const matches = [];
    for (const candidate of this.postings.keys()) {
      const candidateDistance = levenshtein(term, candidate, distance);
      if (candidateDistance > distance) continue;
      const match = { term: candidate, distance: candidateDistance };
      let insertion = matches.length;
      for (let index = 0; index < matches.length; index += 1) {
        const other = matches[index];
        if (candidateDistance < other.distance || (candidateDistance === other.distance && candidate < other.term)) {
          insertion = index;
          break;
        }
      }
      if (insertion < limit) matches.splice(insertion, 0, match);
      if (matches.length > limit) matches.pop();
    }
    return matches;
  }

  /** @param {QueryNode} node @param {SearchOptions} options @param {Set<string>} terms */
  _collectHighlightTerms(node, options, terms) {
    if (node.type === 'not' || node.type === 'empty') return;
    if (node.type === 'and' || node.type === 'or') {
      this._collectHighlightTerms(node.left, options, terms);
      this._collectHighlightTerms(node.right, options, terms);
      return;
    }
    if (node.type === 'phrase') {
      for (const token of node.terms) terms.add(token.term);
      return;
    }
    const fuzzy = this._fuzzyDistance(node.fuzzy, options);
    if (fuzzy === null) terms.add(node.term);
    else for (const match of this._expandTerm(node.term, fuzzy, options.maxFuzzyExpansions ?? this.maxFuzzyExpansions)) terms.add(match.term);
  }

  /** @param {QueryNode} node @param {AnalyzedToken[]} tokens @returns {number | null} */
  _findPhraseAnchor(node, tokens) {
    if (node.type === 'and' || node.type === 'or') {
      return this._findPhraseAnchor(node.left, tokens) ?? this._findPhraseAnchor(node.right, tokens);
    }
    if (node.type !== 'phrase') return null;
    const byPosition = new Map(tokens.map((token) => [token.position, token]));
    const basePosition = node.terms[0].position;
    for (const token of tokens) {
      if (token.term !== node.terms[0].term) continue;
      let matches = true;
      for (let index = 1; index < node.terms.length; index += 1) {
        const expected = token.position + node.terms[index].position - basePosition;
        if (byPosition.get(expected)?.term !== node.terms[index].term) {
          matches = false;
          break;
        }
      }
      if (matches) return token.start;
    }
    return null;
  }

  /** @param {string} text @param {Set<string>} terms @param {SearchOptions} options @param {number | null} [anchor=null] @returns {string} */
  _snippet(text, terms, options, anchor = null) {
    const maximum = options.snippetLength ?? 180;
    if (!Number.isSafeInteger(maximum) || maximum < 1) throw new RangeError('snippetLength must be a positive safe integer');
    const tag = options.highlightTag ?? 'mark';
    if (typeof tag !== 'string' || !SAFE_HIGHLIGHT_TAGS.has(tag)) {
      throw new RangeError(`highlightTag must be one of: ${[...SAFE_HIGHLIGHT_TAGS].join(', ')}`);
    }
    const tokens = this.analyzer.analyze(text).filter((token) => terms.has(token.term));
    const totalLength = codePointLength(text);
    let startPosition = 0;
    if (totalLength > maximum) {
      const matchOffset = anchor ?? tokens[0]?.start ?? 0;
      startPosition = Math.max(0, codePointLength(text, 0, matchOffset) - Math.floor(maximum / 3));
    }
    let endPosition = Math.min(totalLength, startPosition + maximum);
    startPosition = Math.max(0, endPosition - maximum);
    endPosition = Math.min(totalLength, startPosition + maximum);
    const start = offsetAtCodePoint(text, startPosition);
    const end = offsetAtCodePoint(text, endPosition);

    let snippet = start > 0 ? '…' : '';
    let cursor = start;
    for (const token of tokens) {
      const matchStart = Math.max(start, token.start);
      const matchEnd = Math.min(end, token.end);
      if (matchStart >= matchEnd || matchStart < cursor) continue;
      snippet += escapeHtml(text.slice(cursor, matchStart));
      snippet += `<${tag}>${escapeHtml(text.slice(matchStart, matchEnd))}</${tag}>`;
      cursor = matchEnd;
    }
    snippet += escapeHtml(text.slice(cursor, end));
    if (end < text.length) snippet += '…';
    return snippet;
  }

  /**
   * @param {string} query
   * @param {SearchOptions | number} [options={}]
   * @returns {Array<{ id: DocumentId, score: number, text: string, metadata: any, snippet?: string }>}
   */
  search(query, options = {}) {
    if (typeof options === 'number') options = { limit: options };
    objectOption(options, 'search options');
    const defaultOperator = (options.defaultOperator ?? this.defaultOperator).toUpperCase();
    if (defaultOperator !== 'AND' && defaultOperator !== 'OR') throw new RangeError('defaultOperator must be AND or OR');
    const ast = new QueryParser(query, this.analyzer, defaultOperator, this.fuzzyMaxDistance).parse();
    return this._searchAst(ast, options);
  }

  /** @param {string} phrase @param {SearchOptions | number} [options={}] @returns {ReturnType<BM25Index['search']>} */
  searchPhrase(phrase, options = {}) {
    assertText(phrase, 'phrase');
    const terms = this.analyzer.analyze(phrase);
    const ast = terms.length === 0 ? { type: 'empty' } : { type: 'phrase', terms, raw: phrase };
    return this._searchAst(ast, options);
  }

  /** @param {QueryNode} ast @param {SearchOptions | number} [options={}] @returns {ReturnType<BM25Index['search']>} */
  _searchAst(ast, options = {}) {
    if (typeof options === 'number') options = { limit: options };
    objectOption(options, 'search options');
    const defaultOperator = (options.defaultOperator ?? this.defaultOperator).toUpperCase();
    if (defaultOperator !== 'AND' && defaultOperator !== 'OR') throw new RangeError('defaultOperator must be AND or OR');
    assertQueryDepth(ast);
    const matches = this._evaluate(ast, options);
    const limit = options.limit ?? 10;
    if (limit !== Number.POSITIVE_INFINITY) nonNegativeInteger(limit, 'search limit');
    const offset = nonNegativeInteger(options.offset ?? 0, 'search offset');
    const retained = limit === Number.POSITIVE_INFINITY ? limit : offset + limit;
    /** @type {RankedDocument[]} */
    let ranked;
    if (Number.isSafeInteger(retained)) {
      ranked = [];
      let idType = null;
      let boundedOrder = true;
      for (const [id, score] of matches) {
        if (idType === null) idType = typeof id;
        else if (typeof id !== idType) {
          boundedOrder = false;
          break;
        }
        if (ranked.length < retained) {
          pushWorstRanked(ranked, { id, score, document: this.documents.get(id) });
          continue;
        }
        if (ranked.length === 0) continue;
        const worst = ranked[0];
        const order = score - worst.score || compareIds(worst.id, id);
        if (order > 0) replaceWorstRanked(ranked, { id, score, document: this.documents.get(id) });
      }
      if (!boundedOrder) ranked = [...matches].map(([id, score]) => ({ id, score, document: this.documents.get(id) }));
    } else {
      ranked = [...matches].map(([id, score]) => ({ id, score, document: this.documents.get(id) }));
    }
    ranked.sort(compareRanked);

    const highlightTerms = new Set();
    this._collectHighlightTerms(ast, options, highlightTerms);
    return ranked.slice(offset, limit === Number.POSITIVE_INFINITY ? undefined : offset + limit).map(({ id, score, document }) => {
      const result = { id, score, text: document.text, metadata: document.metadata };
      if (options.snippet !== false) {
        const anchor = this._findPhraseAnchor(ast, document.tokens);
        result.snippet = this._snippet(document.text, highlightTerms, options, anchor);
      }
      return result;
    });
  }

  /** @param {string} text @param {string} query @param {SearchOptions} [options={}] @returns {string} */
  highlight(text, query, options = {}) {
    assertText(text, 'text');
    objectOption(options, 'highlight options');
    const defaultOperator = (options.defaultOperator ?? this.defaultOperator).toUpperCase();
    if (defaultOperator !== 'AND' && defaultOperator !== 'OR') throw new RangeError('defaultOperator must be AND or OR');
    const ast = new QueryParser(query, this.analyzer, defaultOperator, this.fuzzyMaxDistance).parse();
    const terms = new Set();
    this._collectHighlightTerms(ast, options, terms);
    const anchor = this._findPhraseAnchor(ast, this.analyzer.analyze(text));
    return this._snippet(text, terms, { ...options, snippetLength: options.snippetLength ?? Math.max(1, text.length) }, anchor);
  }

  /** @param {DocumentId} id @param {string} query @param {SearchOptions} [options={}] @returns {string | undefined} */
  getSnippet(id, query, options = {}) {
    const document = this.getDocument(id);
    return document === undefined ? undefined : this.highlight(document.text, query, options);
  }

  /** @returns {{ version: number, options: object, documents: object[], tombstones: DocumentId[] }} */
  toJSON() {
    return {
      version: FORMAT_VERSION,
      options: {
        k1: this.k1,
        b: this.b,
        defaultOperator: this.defaultOperator,
        fuzzyMaxDistance: this.fuzzyMaxDistance,
        maxFuzzyExpansions: this.maxFuzzyExpansions,
        analyzer: this.analyzer.toJSON(),
      },
      documents: [...this.documents.values()].map((document) => ({
        id: document.id,
        text: document.text,
        metadata: document.metadata,
      })),
      tombstones: [...this.tombstones],
    };
  }

  /** @returns {Uint8Array} */
  serialize() {
    const payload = textEncoder.encode(JSON.stringify(this.toJSON()));
    const bytes = new Uint8Array(HEADER_BYTES + payload.length + CHECKSUM_BYTES);
    bytes.set(MAGIC, 0);
    bytes[4] = FORMAT_VERSION;
    const view = new DataView(bytes.buffer);
    view.setUint32(8, payload.length, false);
    bytes.set(payload, HEADER_BYTES);
    view.setUint32(bytes.length - CHECKSUM_BYTES, crc32c(bytes.subarray(0, -CHECKSUM_BYTES)), false);
    return bytes;
  }

  /** @returns {Uint8Array} */
  toBuffer() {
    return this.serialize();
  }

  /** @param {Uint8Array} bytes @returns {BM25Index} */
  static deserialize(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('serialized BM25 index must be a Uint8Array or Buffer');
    if (bytes.length < HEADER_BYTES + CHECKSUM_BYTES) throw new RangeError('truncated BM25 index header');
    for (let index = 0; index < MAGIC.length; index += 1) {
      if (bytes[index] !== MAGIC[index]) throw new RangeError('invalid BM25 index magic');
    }
    if (bytes[4] !== FORMAT_VERSION) throw new RangeError(`unsupported BM25 index version: ${bytes[4]}`);
    if (bytes[5] !== 0 || bytes[6] !== 0 || bytes[7] !== 0 || bytes[12] !== 0 || bytes[13] !== 0 || bytes[14] !== 0 || bytes[15] !== 0) {
      throw new RangeError('invalid BM25 index flags');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const payloadLength = view.getUint32(8, false);
    assertSerializedLength(bytes, HEADER_BYTES + payloadLength + CHECKSUM_BYTES);
    const checksumOffset = bytes.length - CHECKSUM_BYTES;
    const expected = view.getUint32(checksumOffset, false);
    const actual = crc32c(bytes.subarray(0, checksumOffset));
    if (actual !== expected) throw new RangeError(`BM25 index checksum mismatch: expected ${expected}, got ${actual}`);
    let data;
    try {
      data = JSON.parse(textDecoder.decode(bytes.subarray(HEADER_BYTES, checksumOffset)));
    } catch (error) {
      throw new RangeError(`invalid BM25 index payload: ${error.message}`, { cause: error });
    }
    if (data === null || typeof data !== 'object' || data.version !== FORMAT_VERSION || !Array.isArray(data.documents) || !Array.isArray(data.tombstones)) {
      throw new RangeError('invalid BM25 index payload structure');
    }
    const index = new BM25Index(data.options);
    for (const document of data.documents) {
      if (document === null || typeof document !== 'object') throw new RangeError('invalid serialized document');
      index.addDocument(document.id, document.text, document.metadata);
    }
    for (const id of data.tombstones) {
      validateDocumentId(id);
      if (index.documents.has(id)) throw new RangeError('active document cannot also be a tombstone');
      index.tombstones.add(id);
    }
    return index;
  }

  /** @param {Uint8Array} bytes @returns {BM25Index} */
  static fromBuffer(bytes) {
    return BM25Index.deserialize(bytes);
  }

  /** @param {string} path @param {{ data?: Uint8Array }} [options] @returns {Promise<void>} */
  async save(path, options = {}) {
    assertText(path, 'index path');
    if (path.length === 0) throw new RangeError('index path must not be empty');
    const data = options.data ?? this.serialize();
    const temporary = `${path}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await fs.open(temporary, 'wx');
      await handle.writeFile(data);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, path);
      let directory;
      try {
        directory = await fs.open(dirname(path), 'r');
        await directory.sync();
      } catch (error) {
        if (error?.code !== 'EPERM' && error?.code !== 'EINVAL' && error?.code !== 'EISDIR') throw error;
      } finally {
        await directory?.close();
      }
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** @param {string} path @returns {Promise<BM25Index>} */
  static async load(path) {
    assertText(path, 'index path');
    if (path.length === 0) throw new RangeError('index path must not be empty');
    return BM25Index.deserialize(await fs.readFile(path));
  }
}

export default BM25Index;
