// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

import { BPlusTree } from '../btree/btree.mjs';
import { CDCLog } from '../cdc/cdc-log.mjs';
import {
  ColumnFileReader,
  ColumnFileWriter,
} from '../columnar/column-file.mjs';
import { GraphStore } from '../graph/graph-store.mjs';
import { RTree } from '../geo/rtree.mjs';
import { RPCServer } from '../rpc/rpc-server.mjs';
import { BM25Index } from '../search/bm25-index.mjs';
import { EnvelopeCrypto } from '../security/envelope-crypto.mjs';
import { AuthenticationError, RBAC } from '../security/rbac.mjs';
import { HTTPServer } from '../server/http-server.mjs';
import { RESPServer } from '../server/resp-server.mjs';
import { LSMStore } from '../storage/lsm-store.mjs';
import { WriteBatch } from '../storage/mvcc.mjs';
import { TSDB } from '../tsdb/tsdb.mjs';
import { HNSWIndex } from '../vector/hnsw.mjs';

const FORMAT_VERSION = 1;
const SERVER_PROTOCOLS = Object.freeze(['http', 'resp', 'rpc']);
const CDC_OUTBOX_PREFIX = '\0__aegis_cdc_outbox__:';
const CDC_OUTBOX_VERSION = 1;
const CDC_TRANSACTION_WRITE = Symbol('cdcTransactionWrite');

/** @param {unknown} value @param {string} name @returns {object} */
function objectOption(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {string} */
function pathOption(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

/** @param {string} path @returns {Promise<boolean>} */
async function fileExists(path) {
  try {
    await fs.stat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

/** @param {string} path @param {string | Uint8Array} contents */
async function atomicWrite(path, contents) {
  await fs.mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await fs.open(temporary, 'wx');
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, path);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** @param {string} directory @param {string} prefix @returns {Promise<string[]>} */
async function listFiles(directory, prefix = '') {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = `${prefix}${entry.name}`;
    if (entry.isDirectory()) files.push(...await listFiles(join(directory, entry.name), `${path}/`));
    else files.push(path);
  }
  return files.sort();
}

/** @param {string | Uint8Array} value @returns {Buffer} */
function bytes(value) {
  return typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);
}

/**
 * Keeps UTF-8 data readable in CDC while preserving arbitrary binary input.
 * @param {string | Uint8Array} value
 * @returns {{ value: string, encoding: 'utf8' | 'base64' }}
 */
function cdcData(value) {
  const input = bytes(value);
  const text = input.toString('utf8');
  return Buffer.from(text, 'utf8').equals(input)
    ? { value: text, encoding: 'utf8' }
    : { value: input.toString('base64'), encoding: 'base64' };
}

/** @param {Uint8Array} prefix @returns {Buffer | undefined} */
function prefixSuccessor(prefix) {
  const result = Buffer.from(prefix);
  for (let index = result.length - 1; index >= 0; index -= 1) {
    if (result[index] < 0xff) {
      result[index] += 1;
      return result.subarray(0, index + 1);
    }
  }
  return undefined;
}

/** @param {unknown} error @param {Error[]} errors */
function captureError(error, errors) {
  errors.push(error instanceof Error ? error : new Error(String(error)));
}

/** @param {Error[]} errors */
function throwFirstError(errors) {
  if (errors.length > 0) throw errors[0];
}

/**
 * Owns column readers and writers associated with an engine. Relative paths are
 * rooted at the engine's columns directory; absolute paths remain supported.
 */
export class ColumnFileManager {
  /** @param {string} directory */
  constructor(directory) {
    this.directory = resolve(directory);
    this.readers = new Set();
    this.writers = new Set();
    this.files = new Set();
    this.closed = false;
  }

  _requireOpen() {
    if (this.closed) throw new Error('ColumnFileManager is closed');
  }

  /** @param {string} path @returns {string} */
  resolve(path) {
    pathOption(path, 'column file path');
    return resolve(this.directory, path);
  }

  /** @param {string} path @returns {Promise<ColumnFileReader>} */
  async open(path) {
    this._requireOpen();
    const filePath = this.resolve(path);
    const reader = await ColumnFileReader.open(filePath);
    const close = reader.close.bind(reader);
    reader.close = async () => {
      try {
        return await close();
      } finally {
        this.readers.delete(reader);
      }
    };
    this.readers.add(reader);
    this.files.add(filePath);
    return reader;
  }

  /** @param {string} path @param {any} schema @param {object} [options] */
  async createWriter(path, schema, options = {}) {
    this._requireOpen();
    const filePath = this.resolve(path);
    await fs.mkdir(dirname(filePath), { recursive: true });
    const writer = new ColumnFileWriter(filePath, schema, options);
    const finish = writer.finish.bind(writer);
    writer.finish = async () => {
      try {
        return await finish();
      } finally {
        this.writers.delete(writer);
      }
    };
    this.writers.add(writer);
    this.files.add(filePath);
    return writer;
  }

  /** @param {string} path @param {any} schema @param {Iterable<object>} rows @param {object} [options] */
  async write(path, schema, rows, options = {}) {
    const writer = await this.createWriter(path, schema, options);
    try {
      writer.addRows(rows);
      return await writer.finish();
    } finally {
      this.writers.delete(writer);
    }
  }

  async finish() {
    const errors = [];
    for (const writer of [...this.writers]) {
      try {
        await writer.finish();
      } catch (error) {
        captureError(error, errors);
      } finally {
        this.writers.delete(writer);
      }
    }
    throwFirstError(errors);
  }

  stats() {
    return {
      directory: this.directory,
      closed: this.closed,
      readers: this.readers.size,
      writers: this.writers.size,
      files: [...this.files].sort(),
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const errors = [];
    try {
      await this.finish();
    } catch (error) {
      captureError(error, errors);
    }
    for (const reader of [...this.readers]) {
      try {
        await reader.close();
      } catch (error) {
        captureError(error, errors);
      }
    }
    this.readers.clear();
    throwFirstError(errors);
  }
}

/**
 * Unified owner for AegisDB components and network facades.
 *
 * Open with `await AegisEngine.open(directory, options)`. B+Tree, CDC, RBAC,
 * and envelope encryption are opt-in; every other component is available by
 * default. Close or checkpoint persists the auxiliary index snapshots.
 */
export class AegisEngine extends EventEmitter {
  /** @param {string} directory @param {object} [options] */
  constructor(directory, options = {}) {
    super();
    this.directory = resolve(pathOption(directory, 'AegisEngine directory'));
    this.options = { ...objectOption(options, 'AegisEngine options') };
    this.state = 'new';
    this._openPromise = null;
    this._closePromise = null;
    this._checkpointTail = Promise.resolve();
    this._unpatchStore = null;
    this._cdcOriginalWriteBatch = null;
    this._cdcDrainTail = Promise.resolve();
    this._cdcPendingOutbox = 0;
    this._cdcDrainErrors = 0;
    this._lastCDCError = null;
    this._cdcInMemoryOutbox = [];
    this._cdcOutboxNeedsScan = true;
    this._cdcDeliveredIds = null;
    this._onCDCError = this.options.onCDCError ?? null;
    if (this._onCDCError !== null && typeof this._onCDCError !== 'function') {
      throw new TypeError('onCDCError must be a function');
    }

    this.store = null;
    this.lsm = null;
    this.btree = null;
    this.tsdb = null;
    this.search = null;
    this.bm25 = null;
    this.graph = null;
    this.vectors = null;
    this.vector = null;
    this.hnsw = null;
    this.geo = null;
    this.rtree = null;
    this.columns = null;
    this.columnar = null;
    this.cdc = null;
    this.rbac = null;
    this.crypto = null;
    this.envelope = null;
    this.http = null;
    this.resp = null;
    this.rpc = null;
    this.servers = { http: null, resp: null, rpc: null };
  }

  get closed() { return this.state === 'closed'; }
  get opening() { return this.state === 'opening'; }
  get closing() { return this.state === 'closing'; }

  /** @param {string | object} directory @param {object} [options] @returns {Promise<AegisEngine>} */
  static async open(directory, options = {}) {
    if (directory !== null && typeof directory === 'object') {
      options = directory;
      directory = options.directory ?? options.dir ?? options.path;
    }
    const engine = new AegisEngine(directory, options);
    return engine.open();
  }

  async open() {
    if (this.state === 'open') return this;
    if (this._openPromise !== null) return this._openPromise;
    if (this.state !== 'new') throw new Error(`Cannot open AegisEngine while ${this.state}`);
    this.state = 'opening';
    this._openPromise = (async () => {
      try {
        await fs.mkdir(this.directory, { recursive: true });
        await this._openComponents();
        this.state = 'open';
        return this;
      } catch (error) {
        await this._cleanupFailedOpen().catch(() => undefined);
        this.state = 'closed';
        throw error;
      }
    })();
    return this._openPromise;
  }

  _requireOpen() {
    if (this.state !== 'open') throw new Error(`AegisEngine is ${this.state}`);
  }

  /** @param {string} name @param {object} [fallback] @returns {object} */
  _componentOptions(name, fallback = {}) {
    const value = this.options[name];
    return value !== null && typeof value === 'object' ? value : fallback;
  }

  async _openComponents() {
    const paths = this.paths = {
      lsm: join(this.directory, 'lsm'),
      tsdb: join(this.directory, 'tsdb'),
      btree: join(this.directory, 'btree.agb'),
      search: join(this.directory, 'search.agbm'),
      graph: join(this.directory, 'graph.agpg'),
      vectors: join(this.directory, 'vectors.aghw'),
      rtree: join(this.directory, 'rtree.json'),
      cdc: join(this.directory, 'cdc'),
      columns: join(this.directory, 'columns'),
    };
    const suppliedStore = this.options.store ?? (typeof this.options.lsm?.get === 'function' ? this.options.lsm : null);
    this.store = suppliedStore ?? await LSMStore.open(paths.lsm, {
      ...this._componentOptions('lsm'),
      ...(this.options.syncOnWrite === undefined ? {} : { syncOnWrite: this.options.syncOnWrite }),
    });
    this.lsm = this.store;

    if (this.options.btree) {
      this.btree = typeof this.options.btree?.get === 'function'
        ? this.options.btree
        : await BPlusTree.open(paths.btree, this._componentOptions('btree'));
    }

    this.tsdb = typeof this.options.tsdb?.ingest === 'function'
      ? this.options.tsdb
      : await TSDB.open(paths.tsdb, {
        ...this._componentOptions('tsdb'),
        ...(this.options.syncOnWrite === undefined ? {} : { syncOnWrite: this.options.syncOnWrite }),
      });

    if (this.options.search !== false && this.options.bm25 !== false) {
      const supplied = typeof this.options.search?.search === 'function'
        ? this.options.search
        : typeof this.options.bm25?.search === 'function' ? this.options.bm25 : null;
      this.search = supplied ?? (await fileExists(paths.search)
        ? await BM25Index.load(paths.search)
        : new BM25Index(this._componentOptions('search', this._componentOptions('bm25'))));
      this.bm25 = this.search;
    }

    if (this.options.graph !== false) {
      this.graph = typeof this.options.graph?.addVertex === 'function'
        ? this.options.graph
        : await fileExists(paths.graph) ? await GraphStore.load(paths.graph) : new GraphStore();
    }

    if (this.options.vectors !== false && this.options.vector !== false && this.options.hnsw !== false) {
      const supplied = typeof this.options.vectors?.add === 'function'
        ? this.options.vectors
        : typeof this.options.vector?.add === 'function' ? this.options.vector
          : typeof this.options.hnsw?.add === 'function' ? this.options.hnsw : null;
      const vectorOptions = this._componentOptions('vectors',
        this._componentOptions('vector', this._componentOptions('hnsw', { dimension: 3 })));
      this.vectors = supplied ?? (await fileExists(paths.vectors)
        ? await HNSWIndex.load(paths.vectors)
        : new HNSWIndex(vectorOptions));
      this.vector = this.vectors;
      this.hnsw = this.vectors;
    }

    if (this.options.rtree !== false && this.options.geo !== false) {
      this.rtree = typeof this.options.rtree?.insert === 'function'
        ? this.options.rtree
        : new RTree(this._componentOptions('rtree', this._componentOptions('geo')));
      this.geo = this.rtree;
      if (await fileExists(paths.rtree)) {
        const snapshot = JSON.parse(await fs.readFile(paths.rtree, 'utf8'));
        if (snapshot?.version !== FORMAT_VERSION || !Array.isArray(snapshot.entries)) {
          throw new RangeError('Invalid RTree snapshot');
        }
        this.rtree.load(snapshot.entries);
      }
    }

    this.columns = new ColumnFileManager(paths.columns);
    this.columnar = this.columns;
    await fs.mkdir(paths.columns, { recursive: true });

    if (this.options.cdc) {
      if (typeof this.options.cdc?.append === 'function') {
        this.cdc = this.options.cdc;
      } else {
        const cdcOptions = this.options.cdc === true ? {} : this.options.cdc;
        this.cdc = await CDCLog.open({
          directory: paths.cdc,
          syncOnWrite: this.options.syncOnWrite ?? false,
          ...cdcOptions,
        });
      }
      this._installCDCMirror();
      await this._drainCDCOutbox();
    }

    if (this.options.rbac) {
      this.rbac = typeof this.options.rbac?.assertTokenAuthorized === 'function'
        ? this.options.rbac
        : new RBAC(this.options.rbac === true ? {} : this.options.rbac);
    }
    if (this.options.crypto || this.options.envelope) {
      const configured = this.options.crypto ?? this.options.envelope;
      this.crypto = typeof configured?.encrypt === 'function'
        ? configured
        : new EnvelopeCrypto(configured === true ? {} : configured);
      this.envelope = this.crypto;
    }
  }

  _installCDCMirror() {
    const store = this.store;
    if (typeof store?._scanInternal !== 'function' || typeof store?.getEntry !== 'function') {
      throw new TypeError('CDC requires a store with internal scan and getEntry support');
    }
    const original = store.writeBatch;
    const originalTransactionWrite = store._writeTransactionBatch;
    const originalCommit = store.commitTransaction;
    this._cdcOriginalWriteBatch = original;
    if (typeof originalTransactionWrite === 'function') {
      store._writeTransactionBatch = (operations, options = {}) => originalTransactionWrite.call(
        store, operations, { ...options, [CDC_TRANSACTION_WRITE]: true },
      );
    }
    store.commitTransaction = async (...args) => {
      if (typeof originalCommit === 'function') await originalCommit.apply(store, args);
      await this._drainCDCOutbox();
    };
    store.writeBatch = async (operations, options = {}) => {
      const batch = operations instanceof WriteBatch ? operations : new WriteBatch(operations);
      const final = batch.finalOperations();
      const prefix = Buffer.from(CDC_OUTBOX_PREFIX);
      if (final.some((operation) => operation.key.subarray(0, prefix.length).equals(prefix))) {
        throw new RangeError('The CDC outbox key prefix is reserved for internal use');
      }
      let sequence;
      if (final.length > 0 && this.cdc !== null) {
        const atomic = new WriteBatch(final);
        const batchId = randomUUID();
        const stagedEntries = [];
        for (let index = 0; index < final.length; index += 1) {
          const operation = final[index];
          const key = cdcData(operation.key);
          const outboxId = `${batchId}:${index}`;
          const outboxKey = `${CDC_OUTBOX_PREFIX}${outboxId}`;
          const metadata = {
            source: 'lsm',
            batchIndex: index,
            batchSize: final.length,
            keyEncoding: key.encoding,
          };
          const event = {
            type: operation.type === 'put' ? 'PUT' : 'DELETE',
            key: key.value,
            metadata,
            ...(typeof options.transactionId === 'string' || Number.isSafeInteger(options.transactionId)
              ? { transactionId: options.transactionId }
              : {}),
          };
          if (operation.type === 'put') {
            const value = cdcData(operation.value);
            metadata.valueEncoding = value.encoding;
            event.value = value.value;
          }
          atomic.put(outboxKey, JSON.stringify({
            version: CDC_OUTBOX_VERSION,
            id: outboxId,
            event,
          }));
          stagedEntries.push({ key: Buffer.from(outboxKey), id: outboxId, event });
        }
        sequence = await original.call(store, atomic, options);
        for (const entry of stagedEntries) {
          this._cdcInMemoryOutbox.push({ ...entry, sequence });
        }
      } else {
        sequence = await original.call(store, operations, options);
      }
      if (options[CDC_TRANSACTION_WRITE] !== true) await this._drainCDCOutbox();
      return sequence;
    };
    this._unpatchStore = () => {
      if (store.writeBatch !== original) store.writeBatch = original;
      if (typeof originalTransactionWrite === 'function') {
        store._writeTransactionBatch = originalTransactionWrite;
      }
      if (originalCommit === undefined) delete store.commitTransaction;
      else store.commitTransaction = originalCommit;
      this._unpatchStore = null;
      this._cdcOriginalWriteBatch = null;
    };
  }

  /** @param {unknown} error @param {object} context */
  _reportCDCError(error, context) {
    const normalized = error instanceof Error ? error : new Error(String(error));
    this._cdcDrainErrors += 1;
    this._lastCDCError = normalized.message;
    if (this._onCDCError !== null) {
      try {
        const result = this._onCDCError(normalized, { ...context });
        if (result !== null && typeof result?.then === 'function') {
          Promise.resolve(result).catch(() => undefined);
        }
      } catch {
      }
    }
  }

  async _readCDCOutbox() {
    const entries = [];
    const start = Buffer.from(CDC_OUTBOX_PREFIX);
    const end = prefixSuccessor(start);
    const readEntry = typeof this.store._getEntryInternal === 'function'
      ? (key) => this.store._getEntryInternal(key)
      : (key) => this.store.getEntry(key);
    for await (const [key] of this.store._scanInternal(start, end)) {
      const stored = await readEntry(key);
      if (stored === null || stored.type === 'delete') continue;
      const envelope = JSON.parse(stored.value.toString('utf8'));
      if (envelope?.version !== CDC_OUTBOX_VERSION || typeof envelope.id !== 'string'
        || envelope.id.length === 0 || envelope.event === null || typeof envelope.event !== 'object') {
        throw new Error('Invalid CDC outbox envelope');
      }
      entries.push({
        key: Buffer.from(key),
        id: envelope.id,
        event: envelope.event,
        sequence: stored.seq,
      });
    }
    entries.sort((left, right) => left.sequence - right.sequence
      || (left.event.metadata?.batchIndex ?? 0) - (right.event.metadata?.batchIndex ?? 0)
      || left.key.compare(right.key));
    return entries;
  }

  /** @param {object} event */
  async _appendCDCEvent(event) {
    const options = {
      metadata: event.metadata,
      ...(event.transactionId === undefined ? {} : { transactionId: event.transactionId }),
    };
    if (event.type === 'PUT' && typeof this.cdc.put === 'function') {
      return this.cdc.put(event.key, event.value, options);
    }
    if (event.type === 'DELETE' && typeof this.cdc.delete === 'function') {
      return this.cdc.delete(event.key, options);
    }
    return this.cdc.append(event);
  }

  async _drainCDCOutboxNow() {
    const result = { drained: 0, duplicates: 0, pending: this._cdcPendingOutbox };
    if (this.cdc === null || this._cdcOriginalWriteBatch === null || this.store === null) {
      result.pending = 0;
      return result;
    }
    try {
      const scannedFromDisk = this._cdcOutboxNeedsScan;
      const entries = scannedFromDisk
        ? await this._readCDCOutbox()
        : this._cdcInMemoryOutbox.splice(0);
      if (scannedFromDisk) {
        this._cdcInMemoryOutbox.length = 0;
      }
      this._cdcPendingOutbox = entries.length;
      result.pending = entries.length;
      if (entries.length === 0) {
        this._cdcOutboxNeedsScan = false;
        return result;
      }
      const hasO1Index = typeof this.cdc.hasOutboxId === 'function';
      /** @type {Set<string> | null} */
      let deliveredIds = null;
      if (!hasO1Index && typeof this.cdc.read === 'function') {
        if (!this._cdcDeliveredIds) {
          this._cdcDeliveredIds = new Set();
          for (const event of this.cdc.read({ fromLsn: 0 })) {
            if (typeof event.metadata?.outboxId === 'string') this._cdcDeliveredIds.add(event.metadata.outboxId);
          }
        }
        deliveredIds = this._cdcDeliveredIds;
      }
      const keysToDelete = [];
      let failed = false;
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        const duplicate = hasO1Index
          ? this.cdc.hasOutboxId(entry.id)
          : (deliveredIds !== null && deliveredIds.has(entry.id));
        if (!duplicate) {
          const event = {
            ...entry.event,
            metadata: {
              ...entry.event.metadata,
              sequence: entry.sequence,
              outboxId: entry.id,
            },
          };
          try {
            const appended = await this._appendCDCEvent(event);
            if (deliveredIds !== null) deliveredIds.add(entry.id);
            this.emit('cdc', appended);
            this.emit('change', appended);
            result.drained += 1;
          } catch (error) {
            failed = true;
            this._cdcOutboxNeedsScan = true;
            this._reportCDCError(error, {
              phase: 'append', outboxId: entry.id, sequence: entry.sequence, event,
            });
            break;
          }
        } else {
          result.duplicates += 1;
        }
        keysToDelete.push(entry.key);
      }
      if (keysToDelete.length > 0) {
        try {
          await this._cdcOriginalWriteBatch.call(
            this.store,
            keysToDelete.map((key) => ({ type: 'delete', key })),
          );
          this._cdcPendingOutbox = Math.max(0, this._cdcPendingOutbox - keysToDelete.length);
        } catch (error) {
          failed = true;
          this._cdcOutboxNeedsScan = true;
          this._reportCDCError(error, {
            phase: 'delete',
            outboxId: entries[0].id,
            sequence: entries[0].sequence,
            count: keysToDelete.length,
          });
        }
      }
      if (!failed) {
        this._cdcOutboxNeedsScan = false;
      }
    } catch (error) {
      this._cdcOutboxNeedsScan = true;
      this._reportCDCError(error, { phase: 'scan' });
    }
    result.pending = this._cdcPendingOutbox;
    return result;
  }

  _drainCDCOutbox() {
    const operation = this._cdcDrainTail.then(
      () => this._drainCDCOutboxNow(),
      () => this._drainCDCOutboxNow(),
    );
    this._cdcDrainTail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async drainCDCOutbox() {
    this._requireOpen();
    if (this.cdc === null) return { drained: 0, duplicates: 0, pending: 0 };
    return this._drainCDCOutbox();
  }

  drainCDC() { return this.drainCDCOutbox(); }

  async _cleanupFailedOpen() {
    this._unpatchStore?.();
    const resources = [this.columns, this.cdc, this.tsdb, this.btree, this.store];
    for (const resource of resources) {
      if (resource && typeof resource.close === 'function') {
        await resource.close().catch(() => undefined);
      }
    }
  }

  /** @param {object | string} [options] @param {string} [permission] @param {string} [key] */
  _session(options, permission, key) {
    if (this.rbac === null) return null;
    const token = typeof options === 'string' ? options : options?.token ?? options?.authToken;
    if (typeof token !== 'string' || token.length === 0) throw new AuthenticationError('A session token is required');
    return this.rbac.verifySession(token);
  }

  /** @param {object | string} [options] @param {string} permission @param {string | Uint8Array} [key] */
  _authorize(options, permission, key) {
    if (this.rbac === null) return;
    const session = this._session(options);
    const resource = key === undefined ? undefined : bytes(key).toString('utf8');
    this.rbac.assertAuthorized(session.sub, permission, resource);
  }

  /** @param {string} token @param {string} permission @param {string} [key] */
  authorize(token, permission, key) {
    if (this.rbac === null) return true;
    return this.rbac.authorizeToken(token, permission, key);
  }

  /** @param {string | Uint8Array} key @param {object | string} [options] */
  async get(key, options = {}) {
    this._requireOpen();
    this._authorize(options, 'kv:read', key);
    return this.store.get(key);
  }

  /** @param {string | Uint8Array} key @param {string | Uint8Array} value @param {object | string} [options] */
  async put(key, value, options = {}) {
    this._requireOpen();
    this._authorize(options, 'kv:write', key);
    return this.store.put(key, value);
  }

  /** @param {string | Uint8Array} key @param {object | string} [options] */
  async delete(key, options = {}) {
    this._requireOpen();
    this._authorize(options, 'kv:write', key);
    return this.store.delete(key);
  }

  /** @param {WriteBatch | object[]} operations @param {object | string} [options] */
  async writeBatch(operations, options = {}) {
    this._requireOpen();
    const batch = operations instanceof WriteBatch ? operations : new WriteBatch(operations);
    for (const operation of batch.finalOperations()) this._authorize(options, 'kv:write', operation.key);
    return this.store.writeBatch(operations, options);
  }

  /** @param {string | Uint8Array} [startKey] @param {string | Uint8Array} [endKey] @param {object} [options] */
  async *scan(startKey, endKey, options = {}) {
    this._requireOpen();
    for await (const [key, value] of this.store.scan(startKey, endKey, options)) {
      this._authorize(options, 'kv:read', key);
      yield [key, value];
    }
  }

  /** @param {string} metric @param {object} labels @param {number} timestamp @param {number} value @param {object | string} [options] */
  async ingest(metric, labels, timestamp, value, options = {}) {
    this._requireOpen();
    this._authorize(options, 'tsdb:ingest');
    return this.tsdb.ingest(metric, labels, timestamp, value);
  }

  /** @param {(listener: object) => void} listener @returns {() => void} */
  onCDC(listener) {
    if (typeof listener !== 'function') throw new TypeError('CDC listener must be a function');
    this.on('cdc', listener);
    return () => this.off('cdc', listener);
  }

  /** @param {string} protocol @param {object | number} [options] @param {string} [host] */
  async startServer(protocol, options = {}, host) {
    this._requireOpen();
    const name = String(protocol).toLowerCase();
    if (!SERVER_PROTOCOLS.includes(name)) throw new RangeError(`Unknown server protocol: ${protocol}`);
    if (typeof options === 'number') options = { port: options, host };
    options = {
      ...this._componentOptions(name),
      ...objectOption(options, `${name} server options`),
      ...(this.rbac === null ? {} : { rbac: this.rbac }),
    };
    if (this.servers[name] !== null) return this.servers[name];
    let server;
    if (name === 'http') server = new HTTPServer(this.store, { ...options, tsdb: this.tsdb });
    else if (name === 'resp') server = new RESPServer(this.store, options);
    else server = new RPCServer(this.store, options);
    try {
      await server.listen(options.port ?? (name === 'http' ? 8080 : name === 'resp' ? 6379 : 0), options.host ?? '127.0.0.1');
    } catch (error) {
      await server.close().catch(() => undefined);
      throw error;
    }
    this.servers[name] = server;
    this[name] = server;
    return server;
  }

  startHTTP(options = {}, host) { return this.startServer('http', options, host); }
  startHttp(options = {}, host) { return this.startHTTP(options, host); }
  startHTTPServer(options = {}, host) { return this.startHTTP(options, host); }
  startRESP(options = {}, host) { return this.startServer('resp', options, host); }
  startResp(options = {}, host) { return this.startRESP(options, host); }
  startRESPServer(options = {}, host) { return this.startRESP(options, host); }
  startRPC(options = {}, host) { return this.startServer('rpc', options, host); }
  startRpc(options = {}, host) { return this.startRPC(options, host); }
  startRPCServer(options = {}, host) { return this.startRPC(options, host); }

  /** @param {string} protocol */
  async stopServer(protocol) {
    const name = String(protocol).toLowerCase();
    if (!SERVER_PROTOCOLS.includes(name)) throw new RangeError(`Unknown server protocol: ${protocol}`);
    const server = this.servers[name];
    if (server === null) return;
    try {
      await server.close();
    } finally {
      this.servers[name] = null;
      this[name] = null;
    }
  }

  stopHTTP() { return this.stopServer('http'); }
  stopHttp() { return this.stopHTTP(); }
  stopHTTPServer() { return this.stopHTTP(); }
  stopRESP() { return this.stopServer('resp'); }
  stopResp() { return this.stopRESP(); }
  stopRESPServer() { return this.stopRESP(); }
  stopRPC() { return this.stopServer('rpc'); }
  stopRpc() { return this.stopRPC(); }
  stopRPCServer() { return this.stopRPC(); }

  /** @param {object} [configurations] */
  async startServers(configurations = {}) {
    objectOption(configurations, 'server configurations');
    try {
      for (const protocol of SERVER_PROTOCOLS) {
        if (configurations[protocol] !== undefined && configurations[protocol] !== false) {
          await this.startServer(protocol, configurations[protocol] === true ? {} : configurations[protocol]);
        }
      }
      return this;
    } catch (error) {
      await this.stopServers().catch(() => undefined);
      throw error;
    }
  }

  async stopServers() {
    const errors = [];
    for (const protocol of SERVER_PROTOCOLS) {
      try {
        await this.stopServer(protocol);
      } catch (error) {
        captureError(error, errors);
      }
    }
    throwFirstError(errors);
  }

  async flush() {
    this._requireOpen();
    const result = { lsm: await this.store.flush(), tsdb: await this.tsdb.flush(), btree: null };
    if (this.btree !== null) result.btree = await this.btree.flush();
    return result;
  }

  async compact(options = {}) {
    this._requireOpen();
    return { lsm: await this.store.compact(options), tsdb: await this.tsdb.compact() };
  }

  /** @param {string} path @returns {Promise<ColumnFileReader>} */
  openColumnFile(path) {
    this._requireOpen();
    return this.columns.open(path);
  }

  /** @param {string} path @param {any} schema @param {Iterable<object>} rows @param {object} [options] */
  writeColumnFile(path, schema, rows, options = {}) {
    this._requireOpen();
    return this.columns.write(path, schema, rows, options);
  }

  /** @param {string} path @param {any} schema @param {object} [options] */
  createColumnWriter(path, schema, options = {}) {
    this._requireOpen();
    return this.columns.createWriter(path, schema, options);
  }

  /** @param {string} destination */
  async _saveAuxiliary(destination) {
    const search = this.search?.serialize?.();
    const graph = this.graph?.toBinary?.();
    const vectors = this.vectors?.serialize?.();
    const rtree = this.rtree === null ? null : `${JSON.stringify({
      version: FORMAT_VERSION,
      entries: this.rtree.entries().map((entry) => ({ bbox: entry.bbox, value: entry.value })),
    }, null, 2)}\n`;
    await fs.mkdir(destination, { recursive: true });
    if (this.search !== null) {
      await this.search.save(join(destination, 'search.agbm'), search === undefined ? {} : { data: search });
    }
    if (this.graph !== null) {
      await this.graph.save(join(destination, 'graph.agpg'), graph === undefined ? {} : { data: graph });
    }
    if (this.vectors !== null) {
      await this.vectors.save(join(destination, 'vectors.aghw'), vectors === undefined ? {} : { data: vectors });
    }
    if (rtree !== null) await atomicWrite(join(destination, 'rtree.json'), rtree);
  }

  /** @param {string} source @param {string} destination */
  async _copyIfExists(source, destination) {
    if (await fileExists(source)) {
      await fs.mkdir(dirname(destination), { recursive: true });
      await fs.cp(source, destination, { recursive: true, force: true });
    }
  }

  /** @param {string} destination @param {number} sequence */
  async _checkpointCDC(destination, sequence) {
    if (this.cdc === null) return;
    const events = this.cdc.read({ fromLsn: 0 });
    const included = events.filter((event) => !Number.isSafeInteger(event.metadata?.sequence)
      || event.metadata.sequence <= sequence);
    const copy = new CDCLog({ directory: join(destination, 'cdc'), syncOnWrite: true });
    try {
      for (const event of included) copy.append(event);
      const watermark = included.length === events.length
        ? this.cdc.lastLSN
        : included.at(-1)?.lsn ?? 0;
      if (copy.lastLSN < watermark) {
        copy._lastLSN = watermark;
        copy._writeState();
      }
      for (const { group, offset } of this.cdc.consumerGroups()) {
        copy.resetConsumer(group, Math.min(offset, copy.lastLSN));
      }
    } finally {
      copy.close();
    }
  }

  /** @param {string} destination */
  checkpoint(destination) {
    this._requireOpen();
    pathOption(destination, 'checkpoint destination');
    const target = resolve(destination);
    if (target === this.directory) throw new TypeError('Checkpoint destination must differ from the engine directory');
    const operation = this._checkpointTail.then(async () => {
      this._requireOpen();
      if (await fileExists(target)) {
        if ((await fs.readdir(target)).length > 0) throw new Error('Checkpoint destination must be empty');
      }
      await fs.mkdir(dirname(target), { recursive: true });
      const staging = join(dirname(target), `.${basename(target)}.${randomUUID()}.checkpoint-tmp`);
      await fs.mkdir(staging);
      try {
        const lsm = await this.store.checkpoint(join(staging, 'lsm'));
        const sequence = lsm.sequence;
        if (typeof this.tsdb._enqueue === 'function' && typeof this.tsdb._flush === 'function') {
          await this.tsdb._enqueue(async () => {
            await this.tsdb._flush();
            await this.tsdb._wal.sync();
            await fs.cp(this.tsdb.directory, join(staging, 'tsdb'), { recursive: true });
          });
        } else {
          await this.tsdb.flush();
          await fs.cp(this.tsdb.directory, join(staging, 'tsdb'), { recursive: true });
        }
        if (this.btree !== null) {
          if (typeof this.btree.checkpoint === 'function') {
            await this.btree.checkpoint(join(staging, 'btree.agb'));
          } else {
            await this.btree.flush();
            await fs.copyFile(this.btree.path, join(staging, 'btree.agb'));
          }
        }
        await this._saveAuxiliary(staging);
        await this.columns.finish();
        if (await fileExists(this.columns.directory)) {
          await fs.cp(this.columns.directory, join(staging, 'columns'), { recursive: true });
        }
        await this._checkpointCDC(staging, sequence);
        await atomicWrite(join(staging, 'engine.json'), `${JSON.stringify({
          version: FORMAT_VERSION,
          sequence,
          createdAt: new Date().toISOString(),
          components: {
            btree: this.btree !== null,
            cdc: this.cdc !== null,
            search: this.search !== null,
            graph: this.graph !== null,
            vectors: this.vectors !== null,
            rtree: this.rtree !== null,
          },
        }, null, 2)}\n`);
        const files = await listFiles(staging);
        if (await fileExists(target)) {
          if ((await fs.readdir(target)).length > 0) throw new Error('Checkpoint destination is no longer empty');
          await fs.rm(target, { recursive: true });
        }
        await fs.rename(staging, target);
        return { directory: target, sequence, lsm, files };
      } catch (error) {
        await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    });
    this._checkpointTail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  stats() {
    const serverStats = (server) => server === null ? null : {
      listening: server.server.listening,
      host: server.host,
      port: server.port,
      clients: server.clients?.size ?? server.sockets?.size ?? 0,
      ...(typeof server.stats === 'function' && server.server.listening ? server.stats() : {}),
    };
    return {
      version: FORMAT_VERSION,
      directory: this.directory,
      state: this.state,
      closed: this.closed,
      lsm: this.store?.stats() ?? null,
      tsdb: this.tsdb?.stats() ?? null,
      btree: this.btree !== null && !this.btree.closed ? this.btree.stats() : null,
      search: this.search?.stats() ?? null,
      graph: this.graph?.stats() ?? null,
      vectors: this.vectors?.stats() ?? null,
      rtree: this.rtree?.stats() ?? null,
      columns: this.columns?.stats() ?? null,
      cdcPendingOutbox: this.cdc === null ? 0 : this._cdcPendingOutbox,
      cdcDrainErrors: this._cdcDrainErrors,
      lastCDCError: this._lastCDCError,
      cdc: this.cdc === null ? null : {
        enabled: true,
        path: this.cdc.filePath,
        size: this.cdc.size,
        lastLSN: this.cdc.lastLSN,
        closed: this.cdc.closed,
        pendingOutbox: this._cdcPendingOutbox,
        drainErrors: this._cdcDrainErrors,
        lastError: this._lastCDCError,
        ...this.cdc.metrics,
      },
      rbac: this.rbac === null ? null : {
        enabled: true,
        users: this.rbac.users.length,
        roles: this.rbac.roles.length,
      },
      crypto: this.crypto === null ? null : {
        enabled: true,
        activeKeyId: this.crypto.activeKeyId,
        keys: this.crypto.keyRing.size,
      },
      servers: {
        http: serverStats(this.http),
        resp: serverStats(this.resp),
        rpc: serverStats(this.rpc),
      },
    };
  }

  close() {
    if (this._closePromise !== null) return this._closePromise;
    if (this.state === 'new' || this.state === 'closed') {
      this.state = 'closed';
      return Promise.resolve();
    }
    this.state = 'closing';
    this._closePromise = (async () => {
      const errors = [];
      try {
        await this._openPromise;
      } catch (error) {
        captureError(error, errors);
      }
      try {
        await this.stopServers();
      } catch (error) {
        captureError(error, errors);
      }
      try {
        await this._checkpointTail;
      } catch (error) {
        captureError(error, errors);
      }
      try {
        if (this.tsdb !== null) await this.tsdb.flush();
        await this._saveAuxiliary(this.directory);
        if (this.btree !== null) await this.btree.flush();
      } catch (error) {
        captureError(error, errors);
      }
      try {
        if (typeof this.store?._drainWrites === 'function') await this.store._drainWrites();
      } catch (error) {
        captureError(error, errors);
      }
      if (this.cdc !== null && this.store !== null && !this.store.closed) {
        await this._drainCDCOutbox();
      }
      for (const resource of [this.columns, this.cdc, this.tsdb, this.btree, this.store]) {
        if (resource === null || typeof resource.close !== 'function') continue;
        try {
          await resource.close();
        } catch (error) {
          captureError(error, errors);
        }
      }
      this._unpatchStore?.();
      this.state = 'closed';
      this.removeAllListeners();
      throwFirstError(errors);
    })();
    return this._closePromise;
  }
}

/** @param {string | object} directory @param {object} [options] */
export async function open(directory, options = {}) {
  return AegisEngine.open(directory, options);
}

export const createAegisEngine = open;
export default AegisEngine;
