import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

import { AegisEngine } from '../../src/engine/aegis-engine.mjs';
import { HybridQuery } from '../../src/query/hybrid-query.mjs';
import { BM25Index } from '../../src/search/bm25-index.mjs';
import { HNSWIndex } from '../../src/vector/hnsw.mjs';

const FORMAT_VERSION = 1;
const NOTE_PREFIX = 'semantic-notes:note:';
const DEFAULT_DIMENSION = 256;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;

/** @typedef {{ id: string, title: string, content: string, tags: string[], revision: number, createdAt: number, updatedAt: number }} Note */

export class NotesServiceError extends Error {
  /** @param {string} code @param {string} message @param {number} [status=400] @param {object} [options] */
  constructor(code, message, status = 400, options = {}) {
    super(message, options);
    this.name = 'NotesServiceError';
    this.code = code;
    this.status = status;
  }
}

/** @param {unknown} value @param {string} name @returns {Record<string, any>} */
function object(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new NotesServiceError('INVALID_REQUEST', `${name} must be an object`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @param {boolean} [allowEmpty=false] @returns {string} */
function text(value, name, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && value.trim().length === 0)) {
    throw new NotesServiceError('INVALID_REQUEST', `${name} must be ${allowEmpty ? 'a string' : 'a non-empty string'}`);
  }
  return value;
}

/** @param {unknown} value @returns {string} */
function noteId(value) {
  const id = text(value, 'note ID');
  if (id.length > 256 || /[\u0000-\u001f\u007f]/u.test(id)) {
    throw new NotesServiceError('INVALID_ID', 'note ID must be at most 256 characters and contain no control characters');
  }
  return id;
}

/** @param {unknown} value @param {string} name @param {number} maximum @returns {string} */
function boundedText(value, name, maximum) {
  const result = text(value, name);
  if (result.length > maximum) {
    throw new NotesServiceError('INVALID_REQUEST', `${name} must be at most ${maximum} characters`);
  }
  return result;
}

/** @param {unknown} value @returns {string[]} */
function noteTags(value = []) {
  if (!Array.isArray(value) || value.length > 32) {
    throw new NotesServiceError('INVALID_TAGS', 'tags must be an array containing at most 32 tags');
  }
  const tags = value.map((tag) => boundedText(tag, 'tag', 64).trim());
  if (tags.some((tag) => tag.length === 0) || new Set(tags).size !== tags.length) {
    throw new NotesServiceError('INVALID_TAGS', 'tags must be non-empty and unique');
  }
  return tags;
}

/** @param {unknown} value @param {string} name @returns {number} */
function timestamp(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new NotesServiceError('INVALID_CLOCK', `${name} must be a non-negative safe integer`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @param {number} [maximum=Number.MAX_SAFE_INTEGER] @returns {number} */
function nonNegativeInteger(value, name, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new NotesServiceError('INVALID_LIMIT', `${name} must be between 0 and ${maximum}`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new NotesServiceError('INVALID_REQUEST', `${name} must be a positive safe integer`);
  }
  return value;
}

/** @param {Note} note @returns {Note} */
function copyNote(note) {
  return { ...note, tags: [...note.tags] };
}

/** @param {Note} note @returns {string} */
function searchableText(note) {
  return `${note.title}\n${note.title}\n${note.content}\n${note.tags.join(' ')}`;
}

/** @param {string} value @returns {number} */
function hashFeature(value) {
  let hash = 0x811c9dc5;
  for (const character of value) {
    const point = character.codePointAt(0);
    hash ^= point;
    hash = Math.imul(hash, 0x01000193);
    hash ^= point >>> 16;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Creates a deterministic, unit-normalized vector from Unicode character n-grams.
 * Feature hashing keeps the implementation local and independent of trained models.
 *
 * @param {string} value
 * @param {{ dimension?: number, dimensions?: number, ngramMin?: number, ngramMax?: number }} [options]
 * @returns {Float32Array}
 */
export function embedText(value, options = {}) {
  text(value, 'embedding input', true);
  object(options, 'embedding options');
  const dimension = options.dimension ?? options.dimensions ?? DEFAULT_DIMENSION;
  positiveInteger(dimension, 'embedding dimension');
  if (dimension > 4096) throw new NotesServiceError('INVALID_REQUEST', 'embedding dimension cannot exceed 4096');
  const ngramMin = options.ngramMin ?? 2;
  const ngramMax = options.ngramMax ?? 4;
  positiveInteger(ngramMin, 'ngramMin');
  positiveInteger(ngramMax, 'ngramMax');
  if (ngramMin > ngramMax || ngramMax > 16) {
    throw new NotesServiceError('INVALID_REQUEST', 'ngram sizes must satisfy 1 <= ngramMin <= ngramMax <= 16');
  }
  const normalized = value.normalize('NFKC').toLowerCase().replaceAll(/\s+/gu, ' ').trim();
  if (normalized.length === 0) return new Float32Array(dimension);
  const characters = Array.from(` ${normalized} `);
  /** @type {Map<number, number>} */
  const features = new Map();
  for (let size = ngramMin; size <= ngramMax; size += 1) {
    for (let start = 0; start + size <= characters.length; start += 1) {
      const gram = characters.slice(start, start + size).join('');
      const hash = hashFeature(`${size}:${gram}`);
      const index = hash % dimension;
      features.set(index, (features.get(index) ?? 0) + ((hash & 0x80000000) === 0 ? 1 : -1));
    }
  }
  const vector = new Float32Array(dimension);
  let squared = 0;
  for (const [index, count] of features) {
    if (count === 0) continue;
    const weight = Math.sign(count) * (1 + Math.log(Math.abs(count)));
    vector[index] = weight;
    squared += weight * weight;
  }
  if (squared > 0) {
    const magnitude = Math.sqrt(squared);
    for (let index = 0; index < vector.length; index += 1) vector[index] /= magnitude;
  }
  return vector;
}

/** @param {Buffer | null} raw @returns {Note | null} */
function decodeNote(raw) {
  if (raw === null) return null;
  try {
    const record = JSON.parse(raw.toString('utf8'));
    if (record?.version !== FORMAT_VERSION || record.note === null || typeof record.note !== 'object') {
      throw new Error('invalid note envelope');
    }
    const note = record.note;
    const normalized = {
      id: noteId(note.id),
      title: boundedText(note.title, 'note title', 256),
      content: text(note.content, 'note content', true),
      tags: noteTags(note.tags),
      revision: positiveInteger(note.revision, 'note revision'),
      createdAt: timestamp(note.createdAt, 'createdAt'),
      updatedAt: timestamp(note.updatedAt, 'updatedAt'),
    };
    if (note.content.length > 262144 || note.updatedAt < note.createdAt) throw new Error('invalid note fields');
    return normalized;
  } catch (error) {
    throw new NotesServiceError('CORRUPT_NOTE', 'Stored note data is invalid', 500, { cause: error });
  }
}

/** @param {Note} note @returns {string} */
function encodeNote(note) {
  return JSON.stringify({ version: FORMAT_VERSION, note });
}

/** @param {string} id @returns {string} */
function noteKey(id) {
  return `${NOTE_PREFIX}${encodeURIComponent(id)}`;
}

/** @template T @param {Promise<T>} result @returns {Promise<void>} */
function settled(result) {
  return result.then(() => undefined, () => undefined);
}

export class NotesService {
  /** @param {string | object} directory @param {object} [options] */
  constructor(directory, options = {}) {
    if (directory !== null && typeof directory === 'object') {
      options = directory;
      directory = options.directory ?? options.dataDir ?? options.path;
    }
    if (typeof directory !== 'string' || directory.length === 0) {
      throw new TypeError('NotesService directory must be a non-empty string');
    }
    object(options, 'NotesService options');
    this.directory = resolve(directory);
    this.options = { ...options };
    this.now = options.now ?? Date.now;
    if (typeof this.now !== 'function') {
      throw new NotesServiceError('INVALID_CLOCK', 'now must be a function');
    }
    this.dimension = options.dimension ?? options.dimensions ?? DEFAULT_DIMENSION;
    this.ngramMin = options.ngramMin ?? 2;
    this.ngramMax = options.ngramMax ?? 4;
    embedText('configuration check', this.options);
    this.candidateLimit = options.candidateLimit ?? 100;
    this.limit = options.limit ?? DEFAULT_LIMIT;
    this.rrfK = options.rrfK ?? 60;
    this.engine = null;
    this.bm25 = null;
    this.vectors = null;
    this.hybrid = null;
    /** @type {Map<string, Note>} */
    this._notes = new Map();
    this._closed = true;
    this._closePromise = null;
    this._tail = Promise.resolve();
  }

  /** @param {string | object} directory @param {object} [options] @returns {Promise<NotesService>} */
  static async open(directory, options = {}) {
    return new NotesService(directory, options).open();
  }

  get closed() { return this._closed; }

  async open() {
    if (!this._closed || this.engine !== null) throw new Error('NotesService is already open');
    const syncOnWrite = this.options.syncOnWrite ?? true;
    if (typeof syncOnWrite !== 'boolean') {
      throw new NotesServiceError('INVALID_REQUEST', 'syncOnWrite must be a boolean');
    }
    this.engine = await AegisEngine.open(this.directory, {
      search: false,
      vectors: false,
      graph: false,
      rtree: false,
      syncOnWrite,
      lsm: {
        backgroundFlush: false,
        backgroundCompaction: false,
        ...this.options.lsm,
      },
      tsdb: { ...this.options.tsdb },
    });
    try {
      this.bm25 = new BM25Index({ defaultOperator: 'OR', ...this.options.bm25 });
      this.vectors = new HNSWIndex({
        dimension: this.dimension,
        metric: 'cosine',
        seed: 0,
        ...this.options.hnsw,
      });
      this.engine.search = this.bm25;
      this.engine.bm25 = this.bm25;
      this.engine.vectors = this.vectors;
      this.engine.vector = this.vectors;
      this.engine.hnsw = this.vectors;
      this.hybrid = new HybridQuery({
        bm25: this.bm25,
        vector: this.vectors,
        candidateLimit: this.candidateLimit,
        limit: this.limit,
        rrfK: this.rrfK,
        ...this.options.hybrid,
      });
      for await (const [, raw] of this.engine.store.scan(undefined, undefined, { prefix: NOTE_PREFIX })) {
        const note = decodeNote(raw);
        this._index(note);
      }
      this._closed = false;
      return this;
    } catch (error) {
      await this.engine.close().catch(() => undefined);
      this.engine = null;
      this.bm25 = null;
      this.vectors = null;
      this.hybrid = null;
      this._notes.clear();
      throw error;
    }
  }

  _requireOpen() {
    if (this._closed || this.engine === null) {
      throw new NotesServiceError('SERVICE_CLOSED', 'NotesService is closed', 503);
    }
  }

  /** @template T @param {() => Promise<T>} operation @returns {Promise<T>} */
  _enqueue(operation) {
    const result = this._tail.then(operation);
    this._tail = settled(result);
    return result;
  }

  /** @param {Note} note @returns {Note} */
  _index(note) {
    const stored = copyNote(note);
    const indexedText = searchableText(stored);
    const embedding = embedText(indexedText, this.options);
    this.bm25.updateDocument(stored.id, indexedText, { noteId: stored.id });
    this.vectors.upsert(stored.id, embedding, { noteId: stored.id });
    this._notes.set(stored.id, stored);
    return stored;
  }

  /** @param {string} id @returns {Promise<Note | null>} */
  async getNote(id) {
    this._requireOpen();
    noteId(id);
    await this._tail;
    const note = this._notes.get(id);
    return note === undefined ? null : copyNote(note);
  }

  /** @param {string} id @returns {Promise<Note>} */
  async requireNote(id) {
    const note = await this.getNote(id);
    if (note === null) throw new NotesServiceError('NOTE_NOT_FOUND', `Note not found: ${id}`, 404);
    return note;
  }

  /** @param {{ limit?: number, offset?: number }} [options] @returns {Promise<Note[]>} */
  async listNotes(options = {}) {
    this._requireOpen();
    object(options, 'list options');
    const limit = nonNegativeInteger(options.limit ?? MAX_LIMIT, 'limit', MAX_LIMIT);
    const offset = nonNegativeInteger(options.offset ?? 0, 'offset');
    await this._tail;
    return [...this._notes.values()]
      .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
      .slice(offset, offset + limit)
      .map(copyNote);
  }

  /** @param {{ id?: string, title: string, content?: string, body?: string, tags?: string[] }} input @returns {Promise<Note>} */
  async createNote(input) {
    this._requireOpen();
    object(input, 'note');
    const id = input.id === undefined ? randomUUID() : noteId(input.id);
    const title = boundedText(input.title, 'note title', 256);
    const content = text(input.content ?? input.body ?? '', 'note content', true);
    if (content.length > 262144) {
      throw new NotesServiceError('INVALID_REQUEST', 'note content must be at most 262144 characters');
    }
    const tags = noteTags(input.tags);
    return this._enqueue(async () => {
      if (this._notes.has(id)) throw new NotesServiceError('NOTE_EXISTS', `Note already exists: ${id}`, 409);
      const now = timestamp(this.now(), 'createdAt');
      const note = {
        id, title, content, tags, revision: 1, createdAt: now, updatedAt: now,
      };
      await this.engine.store.put(noteKey(id), encodeNote(note));
      return copyNote(this._index(note));
    });
  }

  /** @param {string} id @param {{ title?: string, content?: string, body?: string, tags?: string[] }} changes @returns {Promise<Note>} */
  async updateNote(id, changes) {
    this._requireOpen();
    noteId(id);
    object(changes, 'note changes');
    if (changes.title === undefined && changes.content === undefined && changes.body === undefined && changes.tags === undefined) {
      throw new NotesServiceError('INVALID_REQUEST', 'note changes must include title, content, body, or tags');
    }
    const title = changes.title === undefined ? undefined : boundedText(changes.title, 'note title', 256);
    const contentValue = changes.content !== undefined ? changes.content : changes.body;
    const content = contentValue === undefined ? undefined : text(contentValue, 'note content', true);
    if (content !== undefined && content.length > 262144) {
      throw new NotesServiceError('INVALID_REQUEST', 'note content must be at most 262144 characters');
    }
    const tags = changes.tags === undefined ? undefined : noteTags(changes.tags);
    return this._enqueue(async () => {
      const previous = this._notes.get(id);
      if (previous === undefined) throw new NotesServiceError('NOTE_NOT_FOUND', `Note not found: ${id}`, 404);
      const note = {
        ...previous,
        title: title ?? previous.title,
        content: content ?? previous.content,
        tags: tags ?? previous.tags,
        revision: previous.revision + 1,
        updatedAt: timestamp(this.now(), 'updatedAt'),
      };
      await this.engine.store.put(noteKey(id), encodeNote(note));
      return copyNote(this._index(note));
    });
  }

  /** @param {string} id @returns {Promise<boolean>} */
  deleteNote(id) {
    this._requireOpen();
    noteId(id);
    return this._enqueue(async () => {
      if (!this._notes.has(id)) return false;
      await this.engine.store.delete(noteKey(id));
      this.bm25.deleteDocument(id);
      this.vectors.delete(id);
      this._notes.delete(id);
      return true;
    });
  }

  /**
   * @param {string} query
   * @param {{ mode?: 'hybrid' | 'keyword' | 'text' | 'bm25' | 'vector' | 'semantic', limit?: number,
   *   candidateLimit?: number, rrfK?: number, weights?: { text?: number, vector?: number } }} [options]
   */
  async searchNotes(query, options = {}) {
    this._requireOpen();
    boundedText(query, 'search query', 8192);
    object(options, 'search options');
    const requestedMode = String(options.mode ?? 'hybrid').toLowerCase();
    const mode = requestedMode === 'text' || requestedMode === 'bm25' ? 'keyword'
      : requestedMode === 'semantic' ? 'vector' : requestedMode;
    if (!['hybrid', 'keyword', 'vector'].includes(mode)) {
      throw new NotesServiceError('INVALID_REQUEST', 'mode must be hybrid, keyword, or vector');
    }
    const limit = nonNegativeInteger(options.limit ?? this.limit, 'limit', MAX_LIMIT);
    const candidateLimit = options.candidateLimit ?? this.candidateLimit;
    const rrfK = options.rrfK ?? this.rrfK;
    await this._tail;
    const result = this.hybrid.query({
      text: mode === 'vector' ? null : query,
      vector: mode === 'keyword' ? null : embedText(query, this.options),
      limit,
      candidateLimit,
      rrfK,
      ...(options.weights === undefined ? {} : { weights: options.weights }),
    });
    return {
      query,
      mode,
      results: result.results.map((entry) => ({
        ...entry,
        note: copyNote(this._notes.get(entry.id)),
      })),
      explain: result.explain,
    };
  }

  search(...args) { return this.searchNotes(...args); }

  async stats() {
    this._requireOpen();
    await this._tail;
    return {
      notes: this._notes.size,
      dimension: this.dimension,
      ngramMin: this.ngramMin,
      ngramMax: this.ngramMax,
      bm25: this.bm25.stats(),
      vectors: this.vectors.stats(),
      closed: this._closed,
    };
  }

  async flush() {
    this._requireOpen();
    return this._enqueue(async () => {
      const result = await this.engine.flush();
      await Promise.all([
        this.bm25.save(this.engine.paths.search),
        this.vectors.save(this.engine.paths.vectors),
      ]);
      return result;
    });
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    if (this._closed || this.engine === null) return;
    this._closed = true;
    this._closePromise = (async () => {
      await this._tail;
      await this.engine.close();
    })();
    return this._closePromise;
  }
}

export default NotesService;
