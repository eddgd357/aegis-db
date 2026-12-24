import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BPlusTree } from '../src/btree/btree.mjs';
import { AegisEngine } from '../src/engine/aegis-engine.mjs';
import { GraphStore } from '../src/graph/graph-store.mjs';
import { RTree } from '../src/geo/rtree.mjs';
import {
  createFullBackup,
  createIncrementalBackup,
  restoreBackup,
  verifyBackup,
} from '../src/ops/backup.mjs';
import { QueryExecutor } from '../src/query/executor.mjs';
import { HybridQuery, reciprocalRankFusion } from '../src/query/hybrid-query.mjs';
import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import RaftSimulator, { Mulberry32, checkLinearizability } from '../src/raft/simulator.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { BM25Index } from '../src/search/bm25-index.mjs';
import { RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import { euclideanDistance } from '../src/vector/distance.mjs';
import { HNSWIndex } from '../src/vector/hnsw.mjs';

const SEED = 204152;
const QUIET_LSM = Object.freeze({
  backgroundFlush: false,
  backgroundCompaction: false,
  syncOnWrite: false,
});
const QUIET_TSDB = Object.freeze({
  syncOnWrite: false,
  maxHeadSamples: 1000,
  blockDurationMs: 100_000,
  outOfOrderWindowMs: 100_000,
  lookbackMs: 100_000,
});
const WITHOUT_AUXILIARY = Object.freeze({ search: false, graph: false, vectors: false, rtree: false });

/** @param {import('node:test').TestContext} t @param {string} name */
async function temporaryDirectory(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c16-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {AsyncIterable<unknown>} iterable */
function collect(iterable) {
  return Array.fromAsync(iterable);
}

/** @param {Map<string, Buffer>} model */
function cloneModel(model) {
  return new Map([...model].map(([key, value]) => [key, Buffer.from(value)]));
}

/** @param {Map<string, Buffer>} model */
function sortedModel(model) {
  return [...model].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
    .map(([key, value]) => [Buffer.from(key), Buffer.from(value)]);
}

/** @param {Array<{ labels: Record<string, string>, samples: Array<{ timestamp: number, value: number }> }>} series */
function flattenSeries(series) {
  return series.map((entry) => ({
    labels: entry.labels,
    samples: entry.samples.map((sample) => [sample.timestamp, sample.value]),
  }));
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

class Cycle16RESPClient {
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
        waiter.reject(new Error('Cycle 16 RESP socket closed'));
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
    return new Cycle16RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 16 RESP reply'));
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
      waiter.reject(new Error('Cycle 16 RESP client closed'));
    }
  }
}

/** @param {string} directory */
async function assertNoStaging(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    assert.equal(entry.name.includes('.backup-tmp') || entry.name.includes('.checkpoint-tmp')
      || entry.name.endsWith('.tmp'), false, join(directory, entry.name));
    if (entry.isDirectory()) await assertNoStaging(join(directory, entry.name));
  }
}

/** @param {LSMStore} store @param {BPlusTree} tree @param {Map<string, Buffer>} model */
async function assertStoreAndTree(store, tree, model, prefix = 'c16:') {
  assert.deepEqual(await collect(store.scan(undefined, undefined, { prefix })), sortedModel(model));
  assert.deepEqual(await collect(tree.scan(undefined, undefined, { prefix })), sortedModel(model));
  for (const [key, value] of model) {
    assert.deepEqual(await store.get(key), value);
    assert.deepEqual(await tree.get(key), value);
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

/** @param {Map<number, object>} documents @param {number[]} queryVector @param {object[]} textResults */
function exactHybridResults(documents, queryVector, textResults) {
  const eligible = new Set([...documents].filter(([, document]) => document.active
    && document.group !== 3 && document.bbox[0] <= 16 && document.bbox[2] >= -10
    && document.bbox[1] <= 5 && document.bbox[3] >= -3).map(([id]) => id));
  const text = textResults.filter((entry) => eligible.has(entry.id));
  const vector = [...documents].filter(([id]) => eligible.has(id)).map(([id, document]) => ({
    id,
    distance: euclideanDistance(queryVector, Float32Array.from(document.vector)),
    metadata: { active: document.active, group: document.group },
  }));
  return reciprocalRankFusion(text, vector, {
    rrfK: 37, weights: { text: 1.75, vector: 2.125 }, limit: Number.POSITIVE_INFINITY,
  });
}

test('seed 204152 encoded protocol keys and partial secondary fan-out reconcile from canonical LSM', { timeout: 120000 }, async (t) => {
  const root = await temporaryDirectory(t, 'protocol-fanout');
  const directory = join(root, 'engine');
  const options = {
    lsm: {
      ...QUIET_LSM, writeBufferSize: 700, maxWalSize: 1400, l0FileTrigger: 2,
      blockSize: 256, blockCacheSize: 512,
    },
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
    search: { stem: false, stopwords: false },
    vectors: { dimension: 3, metric: 'euclidean', M: 6, efConstruction: 80, efSearch: 512, seed: SEED },
    rtree: { maxEntries: 4, minEntries: 2 },
  };
  let engine = await AegisEngine.open(directory, options);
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
  resp = await Cycle16RESPClient.connect(engine.resp.port);
  const base = `http://127.0.0.1:${http.port}`;
  const random = new Mulberry32(SEED);
  const model = new Map();
  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c16_protocol_events (id INT PRIMARY KEY, protocol TEXT, ordinal INT)');

  const fragments = ['plain', 'slash/part', 'question?mark', 'hash#tag', 'percent%value', '雪', 'space key', 'plus+key'];
  for (let index = 0; index < 32; index += 1) {
    const protocol = ['rpc', 'resp', 'http'][index % 3];
    const key = `c16:protocol:${String(index).padStart(2, '0')}:${fragments[index % fragments.length]}`;
    const value = Buffer.from([index, 0, 255, random.int(256), ...Buffer.from(fragments[(index + 3) % fragments.length])]);
    if (protocol === 'rpc') await rpc.put(key, value);
    else if (protocol === 'resp') assert.equal(await resp.call('SET', key, value), 'OK');
    else {
      assert.equal((await jsonRequest(base, 'PUT', `/api/v1/kv/${encodeURIComponent(key)}`, {
        valueBase64: value.toString('base64'),
      })).status, 200);
    }
    const storedValue = protocol === 'resp'
      ? Buffer.from(JSON.stringify({ v: 1, t: 's', e: null, d: value.toString('base64') }))
      : value;
    model.set(key, storedValue);
    await engine.btree.put(key, storedValue);
    await sql.execute('INSERT INTO c16_protocol_events (id, protocol, ordinal) VALUES ($1, $2, $3)', [index, protocol, index % 7]);
    await engine.ingest('c16_protocol_metric', { protocol }, index * 100, index / 4);
    if (index % 8 === 7) await engine.store.flush();
  }

  for (const [index, [key, storedValue]] of [...model].entries()) {
    const value = index % 3 === 1
      ? Buffer.from(JSON.parse(storedValue.toString()).d, 'base64') : storedValue;
    if (index % 3 === 0) assert.deepEqual(await rpc.get(key), value);
    else if (index % 3 === 1) assert.deepEqual(await resp.call('GET', key), value);
    else {
      const response = await jsonRequest(base, 'GET', `/api/v1/kv/${encodeURIComponent(key)}`);
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(response.body.valueBase64, 'base64'), value);
    }
  }

  const documents = new Map();
  const rootId = 'c16:graph:root';
  engine.graph.addVertex(rootId, 'Root', { seed: SEED });
  const incomplete = [];
  for (let index = 0; index < 44; index += 1) {
    const key = `c16:document:${String(index).padStart(2, '0')}`;
    const document = {
      id: index,
      index,
      text: index % 13 === 0 ? `singular token${index}` : `shared token${index % 6}`,
      vector: [index / 13 + random.next(), index % 5 - 2, random.next() * 2 - 1],
      active: index % 5 !== 0,
      group: index % 4,
      bbox: [index - 18, index % 9 - 4, index - 17, index % 9 - 3],
    };
    const value = Buffer.from(JSON.stringify(document));
    documents.set(index, document);
    model.set(key, value);
    await engine.store.put(key, value);
    await engine.btree.put(key, value);
    engine.search.addDocument(index, document.text, { active: document.active, group: document.group });
    if (index % 10 === 6) {
      incomplete.push(index);
      continue;
    }
    engine.vectors.upsert(index, document.vector, { active: document.active, group: document.group });
    engine.graph.addVertex(index, 'Document', { active: document.active, group: document.group });
    engine.graph.addEdge(`c16:edge:${index}`, rootId, index, 'LINK');
    engine.rtree.insert(document.bbox, { id: index, active: document.active, group: document.group });
  }
  assert.equal(incomplete.length, 4);
  for (const id of incomplete) assert.equal(engine.vectors.has(id), false);

  engine.search = engine.bm25 = new BM25Index({ stem: false, stopwords: false });
  engine.vectors = engine.vector = engine.hnsw = new HNSWIndex({
    dimension: 3, metric: 'euclidean', M: 6, efConstruction: 80, efSearch: 512, seed: SEED,
  });
  engine.graph = new GraphStore();
  engine.rtree = engine.geo = new RTree({ maxEntries: 4, minEntries: 2 });
  engine.graph.addVertex(rootId, 'Root', { seed: SEED });
  const recovered = new Map();
  for await (const [key, value] of engine.store.scan(undefined, undefined, { prefix: 'c16:document:' })) {
    const document = JSON.parse(value.toString());
    assert.equal(key.toString(), `c16:document:${String(document.index).padStart(2, '0')}`);
    assert.deepEqual(value, model.get(key.toString()));
    recovered.set(document.id, document);
    engine.search.addDocument(document.id, document.text, { active: document.active, group: document.group });
    engine.vectors.upsert(document.id, document.vector, { active: document.active, group: document.group });
    engine.graph.addVertex(document.id, 'Document', { active: document.active, group: document.group });
    engine.graph.addEdge(`c16:edge:${document.index}`, rootId, document.id, 'LINK');
    engine.rtree.insert(document.bbox, { id: document.id, active: document.active, group: document.group });
  }
  assert.deepEqual(recovered, documents);

  const queryVector = [1.2, -0.5, 0.625];
  const hybridFor = (target) => new HybridQuery({
    bm25: target.search, vector: target.vectors, geo: target.rtree, graph: target.graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 37, weights: { text: 1.75, vector: 2.125 },
  });
  const request = {
    text: 'shared', vector: queryVector,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    filterMode: 'pre', predicate: (metadata) => metadata.active && metadata.group !== 3,
    geo: { bbox: [-10, -3, 16, 5] }, graph: { start: rootId, hops: 1, edgeLabels: ['LINK'] },
  };
  const assertHybrid = (target) => {
    const actual = hybridFor(target).query(request).results;
    const expected = exactHybridResults(documents, queryVector,
      target.search.search('shared', { limit: Number.POSITIVE_INFINITY }));
    assert.ok(expected.length >= 4);
    assert.deepEqual(actual.map((entry) => entry.id), expected.map((entry) => entry.id));
    for (const [index, entry] of actual.entries()) {
      assert.equal(entry.textRank, expected[index].textRank);
      assert.equal(entry.vectorRank, expected[index].vectorRank);
      assert.ok(Math.abs(entry.score - expected[index].score) <= 1e-12);
      assert.equal(entry.hops, 1);
    }
    return actual;
  };
  const initialHybrid = assertHybrid(engine);
  const schema = { id: 'int32', active: 'bool', group: 'int32', score: 'float64', text: 'string' };
  const rows = [...documents.values()].map((document) => ({
    id: document.id, active: document.active, group: document.group,
    score: document.vector[0], text: document.text,
  }));
  await engine.writeColumnFile('canonical.agcf', schema, rows, { rowGroupSize: 6, pageSize: 3, bloomFilters: true });
  const columns = await engine.openColumnFile('canonical.agcf');
  assert.deepEqual(await columns.scan(), rows);
  assert.equal(await columns.verifyChecksum(), true);
  await columns.close();

  await assertStoreAndTree(engine.store, engine.btree, model);
  assert.equal((await sql.execute('SELECT count(id) n FROM c16_protocol_events')).rows[0].n, 32);
  const expectedSeries = flattenSeries(engine.tsdb.query([], 0, 5000));
  const expectedSum = engine.tsdb.query([], 0, 3100).reduce((sum, series) => sum + series.samples.at(-1).value, 0);
  assert.equal(Number((await new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 })
    .executeInstant('sum(c16_protocol_metric)', { time: 3100 })).result[0].value[1]), expectedSum);
  assert.equal(engine.cdc.read().filter((event) => String(event.key).startsWith('c16:protocol:')
    || String(event.key).startsWith('c16:document:')).length, 76);

  await rpc.close();
  rpc = null;
  resp.close();
  resp = null;
  await engine.close();
  engine = await AegisEngine.open(directory, options);
  await assertStoreAndTree(engine.store, engine.btree, model);
  assert.deepEqual(assertHybrid(engine), initialHybrid);
  assert.deepEqual(flattenSeries(engine.tsdb.query([], 0, 5000)), expectedSeries);
  assert.equal((await new QueryExecutor(engine.store).execute('SELECT count(id) n FROM c16_protocol_events')).rows[0].n, 32);
  const reopenedColumns = await engine.openColumnFile('canonical.agcf');
  assert.deepEqual(await reopenedColumns.scan(), rows);
  await reopenedColumns.close();
  assert.equal(engine.columns.stats().readers, 0);
  assert.ok(engine.store.blockCache.stats.evictions > 0);
  assert.ok(engine.store.stats().wal.fileNumber > 1);
  await assertNoStaging(root);
});

test('early-returned readers and immutable backup generations survive source rotation and compaction', { timeout: 120000 }, async (t) => {
  const root = await temporaryDirectory(t, 'reader-backup');
  let store = await LSMStore.open(join(root, 'source-lsm'), {
    ...QUIET_LSM, writeBufferSize: 650, maxWalSize: 1200, l0FileTrigger: 2,
    blockSize: 256, blockCacheSize: 512,
  });
  let db = await TSDB.open(join(root, 'source-tsdb'), QUIET_TSDB);
  let tree = await BPlusTree.open(join(root, 'source-tree.agb'), { bufferCapacity: 1 });
  const opened = new Set();
  t.after(async () => {
    for (const resource of opened) await resource.close().catch(() => undefined);
    await tree.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = new Mulberry32(SEED);
  const model = new Map();
  let sql = new QueryExecutor(store, { batchSize: 4 });
  await sql.execute('CREATE TABLE c16_backup_rows (id INT PRIMARY KEY, generation INT, payload TEXT)');
  const mutate = async (index, generation) => {
    const key = `c16:backup:${String(index % 23).padStart(2, '0')}`;
    if (index > 0 && index % 17 === 0) {
      await store.delete(key);
      await tree.delete(key);
      model.delete(key);
    } else {
      const value = Buffer.from([index, generation, 0, 255, random.int(256)]);
      await store.put(key, value);
      await tree.put(key, value);
      model.set(key, value);
    }
    await sql.execute('INSERT INTO c16_backup_rows (id, generation, payload) VALUES ($1, $2, $3)', [index, generation, `row:${index}:${SEED}`]);
    await db.ingest('c16_backup_metric', { host: `host:${index % 5}` }, index * 100, index / (generation + 4));
    if (index % 9 === 8) await store.flush();
  };
  for (let index = 0; index < 48; index += 1) await mutate(index, 0);
  const fullModel = cloneModel(model);
  const fullSeries = flattenSeries(db.query([], 0, 10_000));
  const fullRows = (await sql.execute('SELECT id, generation, payload FROM c16_backup_rows ORDER BY id')).rows;
  const full = await createFullBackup(store, db, join(root, 'full'));
  assert.equal((await verifyBackup(full.directory)).valid, true);

  const restoredFullPaths = await restoreBackup(full.directory, join(root, 'restored-full'));
  const restoredFullStore = await LSMStore.open(restoredFullPaths.lsmDir, QUIET_LSM);
  const restoredFullDb = await TSDB.open(restoredFullPaths.tsdbDir, QUIET_TSDB);
  opened.add(restoredFullStore);
  opened.add(restoredFullDb);
  const fullReaders = Array.from({ length: 36 }, (_, index) => restoredFullStore.get([...fullModel.keys()][index % fullModel.size])
    .then((value) => assert.deepEqual(value, [...fullModel.values()][index % fullModel.size])));

  for (let index = 48; index < 79; index += 1) await mutate(index, 1);
  await db.flush();
  const finalSeries = flattenSeries(db.query([], 0, 10_000));
  const finalRows = (await sql.execute('SELECT id, generation, payload FROM c16_backup_rows ORDER BY id')).rows;
  const keys = [...model.keys()];
  const earlyReaders = Array.from({ length: 48 }, async (_, index) => {
    const iterator = store.scan(undefined, undefined, { prefix: 'c16:backup:' });
    const first = await iterator.next();
    assert.equal(first.done, false);
    await iterator.return();
    const treeIterator = tree.scan(undefined, undefined, { prefix: 'c16:backup:' });
    assert.equal((await treeIterator.next()).done, false);
    await treeIterator.return();
    const key = keys[(index * 11) % keys.length];
    assert.deepEqual(await store.get(key), model.get(key));
    assert.deepEqual(await tree.get(key), model.get(key));
  });
  const [incremental] = await Promise.all([
    createIncrementalBackup(store, db, full.directory, join(root, 'incremental')),
    store.compact({ full: true }),
    db.compact(),
    ...earlyReaders,
    ...fullReaders,
  ]);
  assert.equal((await verifyBackup(incremental.directory)).valid, true);
  assert.equal(incremental.parentId, full.id);
  await assertStoreAndTree(store, tree, model, 'c16:backup:');
  assert.deepEqual(await collect(restoredFullStore.scan(undefined, undefined, { prefix: 'c16:backup:' })), sortedModel(fullModel));
  assert.deepEqual(flattenSeries(restoredFullDb.query([], 0, 10_000)), fullSeries);
  assert.deepEqual((await new QueryExecutor(restoredFullStore)
    .execute('SELECT id, generation, payload FROM c16_backup_rows ORDER BY id')).rows, fullRows);

  const restoredPaths = await restoreBackup(incremental.directory, join(root, 'restored-final'));
  const restoredStore = await LSMStore.open(restoredPaths.lsmDir, QUIET_LSM);
  const restoredDb = await TSDB.open(restoredPaths.tsdbDir, QUIET_TSDB);
  opened.add(restoredStore);
  opened.add(restoredDb);
  assert.deepEqual(await collect(restoredStore.scan(undefined, undefined, { prefix: 'c16:backup:' })), sortedModel(model));
  assert.deepEqual(flattenSeries(restoredDb.query([], 0, 10_000)), finalSeries);
  assert.deepEqual((await new QueryExecutor(restoredStore)
    .execute('SELECT id, generation, payload FROM c16_backup_rows ORDER BY id')).rows, finalRows);
  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const restoredPromql = new PromQLExecutor(restoredDb, { lookbackMs: 100_000 });
  assert.deepEqual(await restoredPromql.executeRange('sum(c16_backup_metric)', { start: 0, end: 7800, step: 650 }),
    await promql.executeRange('sum(c16_backup_metric)', { start: 0, end: 7800, step: 650 }));

  await restoredStore.put('c16:backup:restore-only', 'independent');
  assert.equal(await store.get('c16:backup:restore-only'), null);
  await store.close();
  await db.close();
  await tree.close();
  store = await LSMStore.open(join(root, 'source-lsm'), QUIET_LSM);
  db = await TSDB.open(join(root, 'source-tsdb'), QUIET_TSDB);
  tree = await BPlusTree.open(join(root, 'source-tree.agb'), { bufferCapacity: 1 });
  sql = new QueryExecutor(store);
  await assertStoreAndTree(store, tree, model, 'c16:backup:');
  assert.deepEqual(flattenSeries(db.query([], 0, 10_000)), finalSeries);
  assert.deepEqual((await sql.execute('SELECT id, generation, payload FROM c16_backup_rows ORDER BY id')).rows, finalRows);
  assert.ok(tree.stats().bufferPool.size <= 1);
  await assertNoStaging(root);
});

test('Raft commits survive partial cross-engine CDC application and exact replica backup recovery', { timeout: 120000 }, async (t) => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 5,
    dropRate: 0.02,
    duplicateRate: 0.18,
    reorderProbability: 0.4,
    electionTimeoutMs: [30, 70],
    heartbeatIntervalMs: 7,
    snapshotThreshold: 2,
    maxEntriesPerAppend: 1,
  });
  let leader = simulator.waitForLeader({ timeoutMs: 5000 });
  for (let index = 0; index < 30; index += 1) {
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
    if (index % 7 === 0) {
      const follower = simulator.nodeIds.find((id) => id !== leader.id && simulator.running.has(id));
      simulator.crashNode(follower);
      simulator.scheduleRestart(follower, 31 + index);
    }
    if (index % 8 === 5) {
      const isolated = simulator.nodeIds.find((id) => id !== leader.id && simulator.running.has(id));
      if (isolated !== undefined) simulator.isolate(isolated);
      simulator.schedule(simulator.time + 47, 'heal');
    }
    const key = `c16:raft:${index % 10}`;
    const current = simulator.stateMachines.get(leader.id).get(key);
    const type = index % 10 === 9 ? 'delete' : index % 7 === 6 ? 'cas' : 'put';
    const operation = simulator.propose(leader.id, {
      clientId: `c16:client:${index % 4}`,
      type,
      key,
      arg: type === 'put' ? { index, payload: `value:${index}:${SEED}` }
        : type === 'cas' ? { expected: current ?? null, value: { index, payload: `cas:${index}:${SEED}` } } : undefined,
    });
    assert.equal(simulator.waitForCommit(operation, { timeoutMs: 6000 }).ok, true, `operation ${index}`);
    simulator.healAll();
  }
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const final = simulator.propose(leader.id, {
    clientId: 'c16:final', type: 'put', key: 'c16:raft:final', arg: { seed: SEED },
  });
  assert.equal(simulator.waitForCommit(final, { timeoutMs: 6000 }).ok, true);
  waitForAllApplied(simulator, simulator.nodes.get(leader.id).commitIndex);
  assert.deepEqual(simulator.verifySafety(), {
    ok: true, electionSafety: true, logMatching: true, stateMachineSafety: true, leaderCompleteness: true,
  });
  assert.equal(checkLinearizability(simulator.history).ok, true);
  assert.ok(simulator.network.stats.duplicated > 0);
  assert.ok(simulator.network.stats.reordered > 0);
  assert.ok([...simulator.persistedStates.values()].some((state) => state.snapshot !== null));
  const replicated = simulator.stateMachines.get(leader.id).getState();
  for (const id of simulator.nodeIds) assert.deepEqual(simulator.stateMachines.get(id).getState(), replicated);

  const root = await temporaryDirectory(t, 'raft-cross-engine');
  let source = await AegisEngine.open(join(root, 'source'), {
    lsm: { ...QUIET_LSM, writeBufferSize: 650, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB,
    cdc: true,
    ...WITHOUT_AUXILIARY,
  });
  let replica = await LSMStore.open(join(root, 'replica-lsm'), { ...QUIET_LSM, writeBufferSize: 550, l0FileTrigger: 2 });
  let tree = await BPlusTree.open(join(root, 'replica-tree.agb'), { bufferCapacity: 1 });
  let replicaDb = await TSDB.open(join(root, 'replica-tsdb'), QUIET_TSDB);
  t.after(async () => {
    await replicaDb.close().catch(() => undefined);
    await tree.close().catch(() => undefined);
    await replica.close().catch(() => undefined);
    await source.close().catch(() => undefined);
  });
  await source.writeBatch(Object.entries(replicated).map(([key, value]) => ({
    type: 'put', key, value: JSON.stringify(value),
  })), { transactionId: 'c16:raft-materialization' });
  const events = source.cdc.read().filter((event) => event.transactionId === 'c16:raft-materialization');
  assert.equal(events.length, Object.keys(replicated).length);
  const expected = new Map(Object.entries(replicated).map(([key, value]) => [
    `replica:${key}`, Buffer.from(JSON.stringify(value)),
  ]));
  const failure = new Error('Cycle 16 partial replica before TSDB and B+Tree publication');
  let fail = true;
  let attempts = 0;
  const apply = async (event) => {
    const key = `replica:${event.key}`;
    const value = event.metadata.valueEncoding === 'base64'
      ? Buffer.from(event.value, 'base64') : Buffer.from(event.value);
    await replica.put(key, value);
    if (fail && event.metadata.batchIndex === Math.floor(events.length / 2)) {
      fail = false;
      attempts += 1;
      throw failure;
    }
    await tree.put(key, value);
    await replicaDb.ingest('c16_replicated_events', { source: 'raft' }, event.lsn * 10, event.metadata.batchIndex);
  };
  await assert.rejects(source.cdc.consume('c16:replica', apply, { limit: events.length }), (error) => error === failure);
  assert.equal(attempts, 1);
  assert.ok(source.cdc.offset('c16:replica') < events.at(-1).lsn);
  while (await source.cdc.consume('c16:replica', apply, { limit: 2 }) > 0) {
  }
  assert.equal(source.cdc.offset('c16:replica'), source.cdc.lastLSN);
  await assertStoreAndTree(replica, tree, expected, 'replica:');
  assert.equal(replicaDb.query([], 0, 100_000).reduce((sum, series) => sum + series.samples.length, 0), events.length);
  await replicaDb.flush();
  const backup = await createFullBackup(replica, replicaDb, join(root, 'replica-backup'));
  const restored = await restoreBackup(backup.directory, join(root, 'restored-replica'));
  const restoredStore = await LSMStore.open(restored.lsmDir, QUIET_LSM);
  const restoredDb = await TSDB.open(restored.tsdbDir, QUIET_TSDB);
  t.after(async () => {
    await restoredDb.close().catch(() => undefined);
    await restoredStore.close().catch(() => undefined);
  });
  assert.deepEqual(await collect(restoredStore.scan(undefined, undefined, { prefix: 'replica:' })), sortedModel(expected));
  assert.deepEqual(flattenSeries(restoredDb.query([], 0, 100_000)), flattenSeries(replicaDb.query([], 0, 100_000)));

  await source.close();
  await replica.close();
  await tree.close();
  await replicaDb.close();
  source = await AegisEngine.open(join(root, 'source'), {
    lsm: QUIET_LSM, tsdb: QUIET_TSDB, cdc: true, ...WITHOUT_AUXILIARY,
  });
  replica = await LSMStore.open(join(root, 'replica-lsm'), QUIET_LSM);
  tree = await BPlusTree.open(join(root, 'replica-tree.agb'), { bufferCapacity: 1 });
  replicaDb = await TSDB.open(join(root, 'replica-tsdb'), QUIET_TSDB);
  assert.equal(await source.cdc.consume('c16:replica', apply), 0);
  assert.equal(source.cdc.offset('c16:replica'), source.cdc.lastLSN);
  await assertStoreAndTree(replica, tree, expected, 'replica:');
  for (const [key, value] of Object.entries(replicated)) {
    assert.deepEqual(JSON.parse((await replica.get(`replica:${key}`)).toString()), value);
  }
  await assertNoStaging(root);
});
