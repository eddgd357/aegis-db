import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BPlusTree } from '../src/btree/btree.mjs';
import { CDCLog } from '../src/cdc/cdc-log.mjs';
import { ColumnFileReader, ColumnFileWriter } from '../src/columnar/column-file.mjs';
import { AegisEngine } from '../src/engine/aegis-engine.mjs';
import { RTree } from '../src/geo/rtree.mjs';
import { GraphStore } from '../src/graph/graph-store.mjs';
import {
  BACKUP_MANIFEST,
  createFullBackup,
  createIncrementalBackup,
  restoreBackup,
  verifyBackup,
} from '../src/ops/backup.mjs';
import { QueryExecutor } from '../src/query/executor.mjs';
import { HybridQuery } from '../src/query/hybrid-query.mjs';
import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import RaftSimulator, { Mulberry32, checkLinearizability } from '../src/raft/simulator.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { BM25Index } from '../src/search/bm25-index.mjs';
import { RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import { euclideanDistance } from '../src/vector/distance.mjs';
import { HNSWIndex } from '../src/vector/hnsw.mjs';

const SEED = 203376;
const QUIET_LSM = Object.freeze({ backgroundFlush: false, backgroundCompaction: false });
const QUIET_TSDB = Object.freeze({
  syncOnWrite: false,
  maxHeadSamples: 1000,
  blockDurationMs: 100_000,
  outOfOrderWindowMs: 100_000,
  lookbackMs: 100_000,
});

/** @returns {Mulberry32} */
function freshRandom() {
  return new Mulberry32(SEED);
}

/** @param {import('node:test').TestContext} t @param {string} name */
async function temporaryDirectory(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c8-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {AsyncIterable<unknown>} iterable */
function collect(iterable) {
  return Array.fromAsync(iterable);
}

/** @param {Map<string, Buffer>} model */
function sortedModel(model) {
  return [...model].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
    .map(([key, value]) => [Buffer.from(key), Buffer.from(value)]);
}

/** @param {string} base @param {string} method @param {string} path @param {unknown} [body] */
async function jsonRequest(base, method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { connection: 'close', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) };
}

class Cycle8RESPClient {
  /** @param {net.Socket} socket */
  constructor(socket) {
    this.socket = socket;
    this.parser = new RESPParser();
    this.values = [];
    this.waiters = [];
    socket.on('data', (chunk) => {
      for (const value of this.parser.push(chunk)) {
        const waiter = this.waiters.shift();
        if (waiter === undefined) this.values.push(value);
        else {
          clearTimeout(waiter.timer);
          waiter.resolve(value);
        }
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Cycle 8 RESP socket closed'));
      }
    });
  }

  /** @param {number} port */
  static async connect(port) {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return new Cycle8RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 8 RESP reply'));
      }, 5000);
      this.waiters.push(waiter);
    });
  }

  call(...args) {
    const reply = this.next();
    this.socket.write(encodeCommand(args.map((argument) => (
      typeof argument === 'number' || typeof argument === 'bigint' ? String(argument) : argument
    ))));
    return reply;
  }

  close() {
    this.socket.destroy();
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Cycle 8 RESP client closed'));
    }
  }
}

/** @param {RaftSimulator} simulator @param {number} commitIndex */
function waitForAllApplied(simulator, commitIndex) {
  const deadline = simulator.time + 15_000;
  while (true) {
    const converged = simulator.nodeIds.every((id) => {
      const node = simulator.nodes.get(id);
      return simulator.running.has(id) && node.lastApplied >= commitIndex;
    });
    if (converged) return;
    assert.ok(simulator.queue.nextTime !== null && simulator.time < deadline, 'Raft replicas must converge');
    simulator.step();
  }
}

/** @param {Array<{ labels: Record<string, string>, samples: Array<{ timestamp: number, value: number }> }>} series */
function flattenSeries(series) {
  return series.map((entry) => ({
    labels: entry.labels,
    samples: entry.samples.map((sample) => [sample.timestamp, sample.value]),
  }));
}

test('seed 203376 atomic protocol batches retain CDC boundaries through eviction rotation and reopen', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'protocol-atomicity');
  const engineDirectory = join(directory, 'engine');
  let engine = await AegisEngine.open(engineDirectory, {
    lsm: { ...QUIET_LSM, writeBufferSize: 360, maxWalSize: 700, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
  });
  let rpc = null;
  let resp = null;
  t.after(async () => {
    resp?.close();
    await rpc?.close();
    await engine.close().catch(() => undefined);
  });
  const http = await engine.startHTTP({ port: 0 });
  await engine.startRESP({ port: 0 });
  const rpcServer = await engine.startRPC({ port: 0 });
  rpc = new RPCClient({ port: rpcServer.port, poolSize: 3, retries: 0, requestTimeout: 5000 });
  resp = await Cycle8RESPClient.connect(engine.resp.port);
  const base = `http://127.0.0.1:${http.port}`;
  const random = freshRandom();
  const model = new Map();
  const atomicGroups = new Map();

  for (let batchIndex = 0; batchIndex < 18; batchIndex += 1) {
    const operations = Array.from({ length: 4 }, (_, offset) => {
      const key = `c8:shared:${String((batchIndex * 5 + offset * 7) % 23).padStart(2, '0')}`;
      return (batchIndex + offset) % 11 === 10 ? { type: 'delete', key } : {
        type: 'put', key,
        value: Buffer.from([batchIndex, offset, 0, 255, random.int(256)]),
      };
    });
    const sequence = await rpc.batch(operations);
    atomicGroups.set(sequence, [...operations].sort((left, right) => (
      Buffer.compare(Buffer.from(left.key), Buffer.from(right.key))
    )));
    for (const operation of operations) {
      if (operation.type === 'delete') {
        model.delete(operation.key);
        await engine.btree.delete(operation.key);
      } else {
        model.set(operation.key, operation.value);
        await engine.btree.put(operation.key, operation.value);
      }
    }
    await engine.ingest('c8_protocol_samples', { host: `host:${batchIndex % 3}` }, batchIndex * 100, batchIndex / 4);
  }
  for (let index = 0; index < 6; index += 1) {
    const key = `c8:shared:http:${index}`;
    const value = Buffer.from([0, 255, index, random.int(256)]);
    assert.equal((await jsonRequest(base, 'PUT', `/api/v1/kv/${key}`, {
      valueBase64: value.toString('base64'),
    })).status, 200);
    model.set(key, value);
    await engine.btree.put(key, value);
  }
  assert.equal(await resp.call('MSET', 'c8:resp:a', Buffer.alloc(0), 'c8:resp:b', Buffer.from([13, 10, 0, 255])), 'OK');
  assert.deepEqual(await resp.call('MGET', 'c8:resp:a', 'c8:resp:b'), [Buffer.alloc(0), Buffer.from([13, 10, 0, 255])]);

  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c8_batches (id INT PRIMARY KEY, operations INT, note TEXT)');
  for (const [id, operations] of atomicGroups) {
    await sql.execute('INSERT INTO c8_batches (id, operations, note) VALUES ($1, $2, $3)', [id, operations.length, `batch:${id}`]);
  }
  const mirrored = engine.cdc.read().filter((event) => String(event.key).startsWith('c8:shared:'));
  for (const [sequence, operations] of atomicGroups) {
    const events = mirrored.filter((event) => event.metadata.sequence === sequence);
    assert.deepEqual(events.map((event) => event.key), operations.map((operation) => operation.key));
    assert.deepEqual(events.map((event) => event.metadata.batchIndex), operations.map((_operation, index) => index));
    assert.ok(events.every((event) => event.metadata.batchSize === operations.length));
  }
  const historical = storeSnapshot(engine.store);
  const historicalModel = new Map([...model].map(([key, value]) => [key, Buffer.from(value)]));
  t.after(() => {
    if (!historical.released && !engine.store.closed) engine.store.releaseSnapshot(historical);
  });
  for (let index = 0; index < 12; index += 1) {
    const key = `c8:shared:${String(index).padStart(2, '0')}`;
    const value = Buffer.from(`shadow:${index}:${SEED}`);
    await engine.store.put(key, value);
    await engine.btree.put(key, value);
    model.set(key, value);
  }
  for (let round = 0; round < 8; round += 1) {
    const maintenance = round % 2 === 0 ? engine.store.compact({ full: round % 4 === 0 }) : engine.store.flush();
    const readers = Array.from({ length: 72 }, (_, reader) => {
      const key = [...model.keys()][(reader * 17 + round * 11) % model.size];
      return Promise.all([engine.store.get(key), engine.btree.get(key)]).then(([stored, tree]) => {
        assert.deepEqual(stored, model.get(key));
        assert.deepEqual(tree, model.get(key));
      });
    });
    await Promise.all([maintenance, ...readers]);
    assert.ok(engine.btree.stats().bufferPool.size <= 1);
  }
  for (const [key, value] of historicalModel) {
    assert.deepEqual(await engine.store.get(key, { snapshot: historical }), value);
  }
  engine.store.releaseSnapshot(historical);
  assert.deepEqual(await collect(engine.store.scan(undefined, undefined, { prefix: 'c8:shared:' })), sortedModel(model));
  assert.deepEqual(await rpc.scan({ prefix: 'c8:shared:', limit: 1000 }), sortedModel(model));
  assert.equal((await sql.execute('SELECT count(id) n FROM c8_batches')).rows[0].n, atomicGroups.size);
  const promql = new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 });
  assert.equal((await promql.executeInstant('sum(c8_protocol_samples)', { time: 1700 })).result[0].value[1], String(12));
  const cdcSize = engine.cdc.size;

  await rpc.close();
  rpc = null;
  resp.close();
  resp = null;
  await engine.close();
  engine = await AegisEngine.open(engineDirectory, {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
  });
  for (const [key, value] of model) {
    assert.deepEqual(await engine.store.get(key), value);
    assert.deepEqual(await engine.btree.get(key), value);
  }
  assert.equal(engine.cdc.size, cdcSize);
  assert.deepEqual((await new QueryExecutor(engine.store).execute('SELECT id, operations FROM c8_batches ORDER BY id')).rows,
    [...atomicGroups].sort(([left], [right]) => left - right).map(([id, operations]) => ({ id, operations: operations.length })));
  assert.deepEqual(flattenSeries(engine.tsdb.query([], 0, 1700)).flatMap((series) => series.samples).length, 18);
});

/** @param {LSMStore} store */
function storeSnapshot(store) {
  return store.createSnapshot();
}

/** @param {string|number} left @param {string|number} right */
function compareIds(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left !== typeof right) return typeof left === 'number' ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** @param {Array<{ id: string|number, score: number }>} text @param {Array<{ id: string|number, distance: number }>} vector */
function naiveFusion(text, vector) {
  const fused = new Map();
  const add = (entry, source, rank) => {
    const current = fused.get(entry.id) ?? { id: entry.id, score: 0, textRank: null, vectorRank: null };
    current.score += (source === 'text' ? 2 : 1) / (11 + rank);
    current[`${source}Rank`] = rank;
    fused.set(entry.id, current);
  };
  [...text].sort((left, right) => right.score - left.score || compareIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'text', index + 1));
  [...vector].sort((left, right) => left.distance - right.distance || compareIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'vector', index + 1));
  return [...fused.values()].sort((left, right) => right.score - left.score || compareIds(left.id, right.id));
}

test('CDC consumer crashes resume at the exact event and rebuild mixed-ID hybrid indexes', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'cdc-resume');
  const cdcPath = join(directory, 'changes.jsonl');
  let log = new CDCLog(cdcPath);
  let store = await LSMStore.open(join(directory, 'replica-lsm'), QUIET_LSM);
  let tree = await BPlusTree.open(join(directory, 'replica-tree.agb'), { bufferCapacity: 2 });
  t.after(async () => {
    log.close();
    await tree.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = freshRandom();
  const ids = Array.from({ length: 60 }, (_, index) => index % 2 === 0 ? index / 2 : `doc:${(index - 1) / 2}`);
  const model = new Map();
  for (let operation = 0; operation < 144; operation += 1) {
    const id = random.pick(ids);
    const numeric = typeof id === 'number' ? id : Number(id.slice(4));
    if (operation % 9 === 8) {
      log.delete(id, { timestamp: operation });
      model.delete(id);
      continue;
    }
    const document = {
      text: operation % 13 === 0 ? `unique token${operation}` : `shared token${operation % 7}`,
      vector: [numeric / 20 + random.next(), numeric % 5 - 2, random.next() * 2 - 1],
      metadata: { active: numeric % 4 !== 0, group: numeric % 3, numeric },
      bbox: [numeric - 15, numeric % 11 - 5, numeric - 14, numeric % 11 - 4],
    };
    log.put(id, document, { timestamp: operation });
    model.set(id, document);
  }

  const search = new BM25Index({ stem: false, stopwords: false });
  const vectors = new HNSWIndex({ dimension: 3, metric: 'euclidean', M: 6, efConstruction: 70, efSearch: 512, seed: SEED });
  const graph = new GraphStore();
  const geo = new RTree({ maxEntries: 4, minEntries: 2 });
  graph.addVertex('c8:root', 'Root', { seed: SEED });
  const applied = new Map();
  const keyFor = (id) => `c8:replay:${typeof id}:${String(id)}`;
  const removeDocument = (id) => {
    search.deleteDocument(id);
    vectors.delete(id);
    if (graph.hasVertex(id)) graph.deleteVertex(id);
    const previous = applied.get(id);
    if (previous !== undefined) geo.remove({ id, ...previous.metadata }, previous.bbox);
    applied.delete(id);
  };
  const applyDocument = (id, document) => {
    removeDocument(id);
    search.addDocument(id, document.text, document.metadata);
    vectors.upsert(id, document.vector, document.metadata);
    graph.addVertex(id, 'Document', document.metadata);
    graph.addEdge(`c8:edge:${typeof id}:${String(id)}`, 'c8:root', id, 'LINK');
    const value = { id, ...document.metadata };
    geo.insert(document.bbox, value);
    applied.set(id, document);
  };
  const failureEvent = log.entries.find((event) => event.type === 'PUT' && event.lsn > 30);
  let injected = false;
  let attempts = 0;
  let failureTreeAttempts = 0;
  const consume = async (event) => {
    if (event.type === 'DELETE') {
      applied.delete(event.key);
      await Promise.all([store.delete(keyFor(event.key)), tree.delete(keyFor(event.key))]);
      removeDocument(event.key);
      return;
    }
    await store.put(keyFor(event.key), JSON.stringify(event.value));
    if (!injected && event.lsn === failureEvent.lsn) {
      injected = true;
      throw new Error('Cycle 8 injected consumer crash after replica storage commit');
    }
    if (event.lsn === failureEvent.lsn) failureTreeAttempts += 1;
    await tree.put(keyFor(event.key), JSON.stringify(event.value));
    applyDocument(event.key, event.value);
  };
  let beforeFailureTree;
  const originalHandler = async (event) => {
    if (event.lsn === failureEvent.lsn) {
      attempts += 1;
      beforeFailureTree = await tree.get(keyFor(failureEvent.key));
    }
    return consume(event);
  };
  await assert.rejects(log.consume('c8:consumer', originalHandler, { limit: 100 }),
    /Cycle 8 injected consumer crash/u);
  assert.equal(injected, true);
  assert.equal(log.offset('c8:consumer'), failureEvent.lsn - 1);
  assert.equal(failureTreeAttempts, 0);
  assert.deepEqual(await tree.get(keyFor(failureEvent.key)), beforeFailureTree,
    'the failed event must not advance secondary storage');
  while (await log.consume('c8:consumer', originalHandler, { limit: 37 }) > 0) {
  }
  assert.equal(attempts, 2);
  assert.equal(failureTreeAttempts, 1);
  assert.equal(log.offset('c8:consumer'), log.lastLSN);

  for (const [id, document] of model) {
    const expected = Buffer.from(JSON.stringify(document));
    assert.deepEqual(await store.get(keyFor(id)), expected);
    assert.deepEqual(await tree.get(keyFor(id)), expected);
    assert.deepEqual(search.getDocument(id).text, document.text);
    assert.equal(graph.getVertex(id).properties.numeric, document.metadata.numeric);
    assert.deepEqual(vectors.get(id).vector, Float32Array.from(document.vector));
  }
  for (const event of log.entries.filter((entry) => entry.type === 'DELETE' && !model.has(entry.key))) {
    assert.equal(await store.get(keyFor(event.key)), null);
    assert.equal(search.hasDocument(event.key), false);
    assert.equal(graph.hasVertex(event.key), false);
  }

  const eligible = new Set([...model].filter(([id, document]) => document.metadata.active
    && document.bbox[0] <= 12 && document.bbox[2] >= -12 && document.bbox[1] <= 4 && document.bbox[3] >= -4).map(([id]) => id));
  assert.ok(eligible.size >= 4);
  const query = Float32Array.of(0.5, -0.5, 0.25);
  const vectorModel = [...model].filter(([id]) => eligible.has(id)).map(([id, document]) => ({
    id, distance: euclideanDistance(query, Float32Array.from(document.vector)),
  }));
  const exactVectorIds = [...vectorModel].sort((left, right) => left.distance - right.distance || compareIds(left.id, right.id)).map((entry) => entry.id);
  assert.deepEqual(vectors.search(query, { k: vectors.size, efSearch: 512, filter: (_metadata, id) => eligible.has(id) })
    .map((entry) => entry.id), exactVectorIds);
  const hybrid = new HybridQuery({
    bm25: search, vector: vectors, geo, graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 11, weights: { text: 2, vector: 1 },
  });
  const request = {
    text: 'shared', vector: query,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    predicate: (metadata) => metadata.active,
    geo: { bbox: [-12, -4, 12, 4] },
    graph: { start: 'c8:root', hops: 1, edgeLabels: ['LINK'] },
  };
  const actual = hybrid.query(request);
  const expected = naiveFusion(search.search('shared', { limit: Number.POSITIVE_INFINITY })
    .filter((entry) => eligible.has(entry.id)), vectorModel);
  assert.deepEqual(actual.results.map((entry) => entry.id), expected.map((entry) => entry.id));
  for (const [index, entry] of actual.results.entries()) {
    assert.ok(Math.abs(entry.score - expected[index].score) <= 1e-12);
    assert.equal(entry.textRank, expected[index].textRank);
    assert.equal(entry.vectorRank, expected[index].vectorRank);
    assert.equal(entry.hops, 1);
  }

  const restoredSearch = BM25Index.deserialize(search.serialize());
  const restoredVectors = HNSWIndex.deserialize(vectors.serialize());
  const restoredGraph = GraphStore.fromBinary(graph.toBinary());
  const restoredGeo = new RTree({ maxEntries: 4, minEntries: 2 });
  restoredGeo.load(geo.entries().map((entry) => ({ bbox: entry.bbox, value: entry.value })));
  const restoredHybrid = new HybridQuery({
    bm25: restoredSearch, vector: restoredVectors, geo: restoredGeo, graph: restoredGraph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 11, weights: { text: 2, vector: 1 },
  });
  assert.deepEqual(restoredHybrid.query(request).results, actual.results);

  const rows = [...model].map(([id, document]) => ({
    id: `${typeof id}:${String(id)}`, active: document.metadata.active,
    score: document.vector[0], text: document.text,
  })).sort((left, right) => left.id.localeCompare(right.id));
  const columnPath = join(directory, 'replayed.agcf');
  await ColumnFileWriter.write(columnPath, { id: 'string', active: 'bool', score: 'float64', text: 'string' }, rows, {
    rowGroupSize: 17, pageSize: 5, bloomFilters: true,
  });
  const columns = await ColumnFileReader.open(columnPath);
  t.after(() => columns.close().catch(() => undefined));
  assert.deepEqual(await columns.scan(), rows);
  assert.deepEqual(await columns.scan({ predicate: { column: 'active', op: '=', value: true }, columns: ['id'] }),
    rows.filter((row) => row.active).map(({ id }) => ({ id })));

  const finalOffset = log.offset('c8:consumer');
  log.close();
  await Promise.all([store.close(), tree.close()]);
  log = new CDCLog(cdcPath);
  store = await LSMStore.open(join(directory, 'replica-lsm'), QUIET_LSM);
  tree = await BPlusTree.open(join(directory, 'replica-tree.agb'), { bufferCapacity: 2 });
  assert.equal(log.offset('c8:consumer'), finalOffset);
  assert.equal(await log.consume('c8:consumer', originalHandler), 0);
  for (const [id, document] of model) assert.deepEqual(await store.get(keyFor(id)), Buffer.from(JSON.stringify(document)));
});

test('corrupt incremental payloads fail closed while live snapshots and both restore points stay consistent', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'backup-integrity');
  const store = await LSMStore.open(join(directory, 'source-lsm'), {
    ...QUIET_LSM, writeBufferSize: 320, maxWalSize: 700, l0FileTrigger: 2,
  });
  const db = await TSDB.open(join(directory, 'source-tsdb'), QUIET_TSDB);
  const opened = new Set();
  t.after(async () => {
    for (const resource of opened) await resource.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const sql = new QueryExecutor(store, { batchSize: 4 });
  await sql.execute('CREATE TABLE c8_archive_rows (id INT PRIMARY KEY, value TEXT)');
  const fullModel = new Map();
  for (let index = 0; index < 30; index += 1) {
    const key = `c8:archive:${String(index).padStart(2, '0')}`;
    const value = Buffer.from([index, 0, 255]);
    await store.put(key, value);
    fullModel.set(key, value);
    await sql.execute('INSERT INTO c8_archive_rows (id, value) VALUES ($1, $2)', [index, `full:${index}`]);
    await db.ingest('c8_archive_metric', { host: `host:${index % 3}` }, index * 100, index / 4);
    if (index % 8 === 7) await db.flush();
  }
  await db.flush();
  const fullSeries = flattenSeries(db.query([], 0, 4000));
  const full = await createFullBackup(store, db, join(directory, 'full'));
  const historical = store.createSnapshot();
  t.after(() => {
    if (!historical.released && !store.closed) store.releaseSnapshot(historical);
  });

  const finalModel = new Map([...fullModel].map(([key, value]) => [key, Buffer.from(value)]));
  for (let index = 30; index < 66; index += 1) {
    const key = `c8:archive:${String(index % 30).padStart(2, '0')}`;
    if (index % 5 === 0) {
      await store.delete(key);
      finalModel.delete(key);
    } else {
      const value = Buffer.from(`incremental:${index}`);
      await store.put(key, value);
      finalModel.set(key, value);
    }
    await sql.execute('INSERT INTO c8_archive_rows (id, value) VALUES ($1, $2)', [index, `incremental:${index}`]);
    await db.ingest('c8_archive_metric', { host: `host:${index % 3}` }, index * 100, -index / 5);
  }
  await db.flush();
  await store.compact({ full: true });
  const finalSeries = flattenSeries(db.query([], 0, 7000));
  const readers = Array.from({ length: 72 }, (_, index) => {
    const key = [...finalModel.keys()][index % finalModel.size];
    return store.get(key).then((value) => assert.deepEqual(value, finalModel.get(key)));
  });
  const incremental = await createIncrementalBackup(store, db, full.directory, join(directory, 'incremental'));
  await Promise.all(readers);
  assert.equal((await verifyBackup(incremental.directory)).valid, true);
  for (const [key, value] of fullModel) assert.deepEqual(await store.get(key, { snapshot: historical }), value);
  store.releaseSnapshot(historical);

  const manifestPath = join(incremental.directory, BACKUP_MANIFEST);
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const changed = manifest.files[0];
  const payloadPath = join(incremental.directory, ...changed.archive.split('/'));
  const originalPayload = await fs.readFile(payloadPath);
  const corruptPayload = Buffer.from(originalPayload);
  corruptPayload[Math.floor(corruptPayload.length / 2)] ^= 0x80;
  await fs.writeFile(payloadPath, corruptPayload);
  const invalid = await verifyBackup(incremental.directory, { throwOnError: false });
  assert.equal(invalid.valid, false);
  await assert.rejects(restoreBackup(incremental.directory, join(directory, 'rejected-restore')));
  await assert.rejects(fs.stat(join(directory, 'rejected-restore')), { code: 'ENOENT' });
  assert.equal((await fs.readdir(directory)).some((name) => name.includes('.backup-tmp')), false);
  for (const [key, value] of finalModel) assert.deepEqual(await store.get(key), value);
  await fs.writeFile(payloadPath, originalPayload);
  assert.equal((await verifyBackup(incremental.directory)).valid, true);

  const fullRestore = await restoreBackup(full.directory, join(directory, 'restored-full'));
  const fullStore = await LSMStore.open(fullRestore.lsmDir, QUIET_LSM);
  const fullDb = await TSDB.open(fullRestore.tsdbDir, QUIET_TSDB);
  opened.add(fullStore);
  opened.add(fullDb);
  assert.deepEqual(await collect(fullStore.scan(undefined, undefined, { prefix: 'c8:archive:' })), sortedModel(fullModel));
  assert.deepEqual(flattenSeries(fullDb.query([], 0, 7000)), fullSeries);
  assert.equal((await new QueryExecutor(fullStore).execute('SELECT count(id) n FROM c8_archive_rows')).rows[0].n, 30);
  assert.equal((await new PromQLExecutor(fullDb, { lookbackMs: 100_000 })
    .executeInstant('sum(c8_archive_metric)', { time: 2900 })).result[0].value[1], String(21));

  const finalRestore = await restoreBackup(incremental.directory, join(directory, 'restored-incremental'));
  const finalStore = await LSMStore.open(finalRestore.lsmDir, QUIET_LSM);
  const finalDb = await TSDB.open(finalRestore.tsdbDir, QUIET_TSDB);
  opened.add(finalStore);
  opened.add(finalDb);
  assert.deepEqual(await collect(finalStore.scan(undefined, undefined, { prefix: 'c8:archive:' })), sortedModel(finalModel));
  assert.deepEqual(flattenSeries(finalDb.query([], 0, 7000)), finalSeries);
  assert.equal((await new QueryExecutor(finalStore).execute('SELECT count(id) n FROM c8_archive_rows')).rows[0].n, 66);
  await finalStore.put('c8:restored-only', 'independent');
  assert.equal(await store.get('c8:restored-only'), null);
});

test('a partitioned lagging follower catches up from snapshots before committed state reaches SQL and LSM', { timeout: 120000 }, async (t) => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 4,
    dropRate: 0.02,
    duplicateRate: 0.12,
    reorderProbability: 0.35,
    electionTimeoutMs: [35, 75],
    heartbeatIntervalMs: 8,
    snapshotThreshold: 2,
    maxEntriesPerAppend: 1,
  });
  const leader = simulator.waitForLeader({ timeoutMs: 4000 });
  const lagging = simulator.nodeIds.find((id) => id !== leader.id);
  simulator.isolate(lagging);
  for (let index = 0; index < 24; index += 1) {
    const operation = simulator.propose(leader.id, {
      clientId: `c8-snapshot-client:${index % 4}`,
      type: 'put', key: `c8:snapshot:${index % 8}`,
      arg: { index, payload: `value:${index}` },
    });
    assert.equal(simulator.waitForCommit(operation, { timeoutMs: 6000 }).ok, true, `operation ${index}`);
  }
  assert.equal(simulator.nodes.get(lagging).lastApplied, 0);
  assert.ok(simulator.persistedStates.get(leader.id).snapshot !== null);
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  const commitIndex = simulator.nodes.get(leader.id).commitIndex;
  waitForAllApplied(simulator, commitIndex);
  assert.deepEqual(simulator.verifySafety(), {
    ok: true, electionSafety: true, logMatching: true, stateMachineSafety: true, leaderCompleteness: true,
  });
  assert.equal(checkLinearizability(simulator.history).ok, true);
  const replicated = simulator.stateMachines.get(leader.id).getState();
  for (const id of simulator.nodeIds) assert.deepEqual(simulator.stateMachines.get(id).getState(), replicated);

  const directory = await temporaryDirectory(t, 'snapshot-materialization');
  const store = await LSMStore.open(join(directory, 'lsm'), QUIET_LSM);
  t.after(() => store.close().catch(() => undefined));
  await store.writeBatch(Object.entries(replicated).map(([key, value]) => ({ type: 'put', key, value: JSON.stringify(value) })));
  const sql = new QueryExecutor(store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c8_snapshot_state (state_key TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  for (const [key, value] of Object.entries(replicated)) {
    await sql.execute('INSERT INTO c8_snapshot_state (state_key, payload) VALUES ($1, $2)', [key, JSON.stringify(value)]);
  }
  assert.deepEqual((await sql.execute('SELECT state_key, payload FROM c8_snapshot_state ORDER BY state_key')).rows,
    Object.entries(replicated).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => ({ state_key: key, payload: JSON.stringify(value) })));
  await store.compact({ full: true });
  assert.equal((await sql.execute('SELECT count(state_key) n FROM c8_snapshot_state')).rows[0].n, Object.keys(replicated).length);
});

test('failed column replacement preserves live readers and closed readers leave the engine registry', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'column-lifecycle');
  const engineDirectory = join(directory, 'engine');
  let engine = await AegisEngine.open(engineDirectory, { lsm: QUIET_LSM, tsdb: QUIET_TSDB, btree: true, cdc: true });
  t.after(() => engine.close().catch(() => undefined));
  const initialRows = Array.from({ length: 96 }, (_, id) => ({
    id, active: id % 3 === 0, score: id / 8, label: `initial:${id}`,
  }));
  await engine.writeColumnFile('c8-lifecycle.agcf', { id: 'int32', active: 'bool', score: 'float64', label: 'string' }, initialRows, {
    rowGroupSize: 19, pageSize: 4, bloomFilters: true,
  });
  const reader = await engine.openColumnFile('c8-lifecycle.agcf');
  assert.equal(engine.columns.stats().readers, 1);
  const failingRows = [...initialRows.slice(0, 20), { id: 2 ** 40, active: true, score: 1, label: 'invalid' }];
  await assert.rejects(engine.writeColumnFile('c8-lifecycle.agcf', {
    id: 'int32', active: 'bool', score: 'float64', label: 'string',
  }, failingRows, { rowGroupSize: 64, pageSize: 8 }), /int32|range|integer/iu);
  assert.equal(engine.columns.stats().writers, 0);
  const scans = Array.from({ length: 48 }, (_, index) => reader.scan({
    predicate: { column: 'id', op: '>=', value: index }, columns: ['id', 'label'], offset: 3, limit: 11,
  }).then((rows) => assert.deepEqual(rows, initialRows.filter((row) => row.id >= index).slice(3, 14)
    .map(({ id, label }) => ({ id, label })))));
  await Promise.all(scans);
  assert.equal(await reader.verifyChecksum(), true);
  assert.equal((await fs.readdir(engine.paths.columns)).some((name) => name.endsWith('.tmp')), false);
  await reader.close();
  assert.equal(reader.closed, true);
  assert.equal(engine.columns.stats().readers, 0, 'closed readers must be removed from the manager immediately');

  const replacementRows = initialRows.map((row, id) => ({ ...row, score: -id / 4, label: `replacement:${id}` }));
  await engine.writeColumnFile('c8-lifecycle.agcf', { id: 'int32', active: 'bool', score: 'float64', label: 'string' }, replacementRows, {
    rowGroupSize: 16, pageSize: 3, bloomFilters: true,
  });
  const replacement = await engine.openColumnFile('c8-lifecycle.agcf');
  assert.deepEqual(await replacement.scan(), replacementRows);
  const checkpoint = await engine.checkpoint(join(directory, 'checkpoint'));
  assert.ok(checkpoint.files.includes('columns/c8-lifecycle.agcf'));
  await engine.close();
  engine = await AegisEngine.open(join(directory, 'checkpoint'), { lsm: QUIET_LSM, tsdb: QUIET_TSDB, btree: true, cdc: true });
  const restored = await engine.openColumnFile('c8-lifecycle.agcf');
  assert.deepEqual(await restored.scan(), replacementRows);
  assert.equal(await restored.verifyChecksum(), true);
  assert.equal(engine.columns.stats().writers, 0);
});
