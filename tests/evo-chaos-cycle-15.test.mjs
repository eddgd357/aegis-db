import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { BPlusTree } from '../src/btree/btree.mjs';
import { AegisEngine } from '../src/engine/aegis-engine.mjs';
import {
  createFullBackup,
  createIncrementalBackup,
  restoreBackup,
  verifyBackup,
} from '../src/ops/backup.mjs';
import { QueryExecutor } from '../src/query/executor.mjs';
import { HybridQuery, compareDocumentIds, reciprocalRankFusion } from '../src/query/hybrid-query.mjs';
import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import RaftSimulator, { Mulberry32, checkLinearizability } from '../src/raft/simulator.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import { euclideanDistance } from '../src/vector/distance.mjs';

const SEED = 204055;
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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c15-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function freshRandom() {
  return new Mulberry32(SEED);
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

/** @param {TSDB} db @param {number} time */
function expectedInstantSum(db, time) {
  let sum = 0;
  for (const series of db.query([], 0, time)) {
    const sample = series.samples.at(-1);
    if (sample !== undefined) sum += sample.value;
  }
  return sum;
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

class Cycle15RESPClient {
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
        waiter.reject(new Error('Cycle 15 RESP socket closed'));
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
    return new Cycle15RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 15 RESP reply'));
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
      waiter.reject(new Error('Cycle 15 RESP client closed'));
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

/** @param {LSMStore} store @param {BPlusTree} tree @param {Map<string, Buffer>} model */
async function assertStoreAndTree(store, tree, model, prefix = '') {
  assert.deepEqual(await collect(store.scan(undefined, undefined, { prefix })), sortedModel(model));
  assert.deepEqual(await collect(tree.scan(undefined, undefined, { prefix })), sortedModel(model));
  for (const [key, value] of model) {
    assert.deepEqual(await store.get(key), value);
    assert.deepEqual(await tree.get(key), value);
  }
}

test('seed 204055 post-commit protocol errors reconcile exactly through rotation eviction and reopen', { timeout: 120000 }, async (t) => {
  const root = await temporaryDirectory(t, 'protocol-ambiguity');
  const directory = join(root, 'engine');
  let engine = await AegisEngine.open(directory, {
    lsm: {
      ...QUIET_LSM, writeBufferSize: 700, maxWalSize: 1300, l0FileTrigger: 2,
      blockSize: 256, blockCacheSize: 512,
    },
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
    ...WITHOUT_AUXILIARY,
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
  resp = await Cycle15RESPClient.connect(engine.resp.port);
  const base = `http://127.0.0.1:${http.port}`;
  const random = freshRandom();
  const model = new Map();
  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c15_protocol_events (id INT PRIMARY KEY, protocol TEXT, outcome TEXT)');

  const mirror = async (key) => {
    const value = await engine.store.get(key);
    assert.notEqual(value, null);
    model.set(key, value);
    await engine.btree.put(key, value);
  };
  for (let index = 0; index < 36; index += 1) {
    const protocol = ['rpc', 'resp', 'http'][index % 3];
    const key = `c15:protocol:${protocol}:${String(index % 7).padStart(2, '0')}`;
    const value = Buffer.from([index, 0, 255, random.int(256)]);
    if (protocol === 'rpc') await rpc.put(key, value);
    else if (protocol === 'resp') assert.equal(await resp.call('SET', key, value), 'OK');
    else {
      assert.equal((await jsonRequest(base, 'PUT', `/api/v1/kv/${key}`, {
        valueBase64: value.toString('base64'),
      })).status, 200);
    }
    await mirror(key);
    await sql.execute('INSERT INTO c15_protocol_events (id, protocol, outcome) VALUES ($1, $2, $3)', [index, protocol, 'acknowledged']);
    await engine.ingest('c15_protocol_metric', { protocol }, index * 100, index / 8);
    if (index % 9 === 8) await engine.store.flush();
  }

  const historical = engine.store.createSnapshot();
  const beforeAmbiguity = cloneModel(model);
  const ambiguous = [
    { protocol: 'rpc', key: 'c15:protocol:ambiguous:rpc', value: Buffer.from([1, 0, 255, 15]) },
    { protocol: 'resp', key: 'c15:protocol:ambiguous:resp', value: Buffer.from([2, 0, 255, 15]) },
    { protocol: 'http', key: 'c15:protocol:ambiguous:http', value: Buffer.from([3, 0, 255, 15]) },
  ];
  for (const [index, entry] of ambiguous.entries()) {
    const failure = new Error(`Cycle 15 post-commit ${entry.protocol} response failure`);
    const put = engine.store.put.bind(engine.store);
    engine.store.put = async (...args) => {
      const result = await put(...args);
      engine.store.put = put;
      throw failure;
    };
    if (entry.protocol === 'rpc') await assert.rejects(rpc.put(entry.key, entry.value), /post-commit rpc/u);
    else if (entry.protocol === 'resp') {
      const reply = await resp.call('SET', entry.key, entry.value);
      assert.ok(reply instanceof Error);
      assert.match(reply.message, /post-commit resp/u);
    } else {
      const response = await jsonRequest(base, 'PUT', `/api/v1/kv/${entry.key}`, {
        valueBase64: entry.value.toString('base64'),
      });
      assert.equal(response.status, 500);
      assert.equal(response.body.code, 'INTERNAL_ERROR');
    }
    assert.equal(engine.store.put, put);
    await mirror(entry.key);
    assert.deepEqual(await engine.store.get(entry.key, { snapshot: historical }), null);
    await sql.execute('INSERT INTO c15_protocol_events (id, protocol, outcome) VALUES ($1, $2, $3)', [36 + index, entry.protocol, 'ambiguous-committed']);
    await engine.ingest('c15_protocol_metric', { protocol: entry.protocol }, 3600 + index, 100 + index);
  }
  for (const [key, value] of beforeAmbiguity) {
    assert.deepEqual(await engine.store.get(key, { snapshot: historical }), value);
  }
  engine.store.releaseSnapshot(historical);

  for (let round = 0; round < 5; round += 1) {
    const keys = [...model.keys()];
    const readers = Array.from({ length: 72 }, (_, index) => {
      const key = keys[(index * 17 + round * 5) % keys.length];
      return Promise.all([engine.store.get(key), engine.btree.get(key)]).then(([stored, tree]) => {
        assert.deepEqual(stored, model.get(key));
        assert.deepEqual(tree, model.get(key));
      });
    });
    await Promise.all([
      round % 2 === 0 ? engine.store.flush() : engine.store.compact({ full: true }),
      ...readers,
    ]);
    assert.ok(engine.btree.stats().bufferPool.size <= 1);
  }
  assert.ok(engine.store.blockCache.stats.evictions > 0);
  assert.ok(engine.store.stats().wal.fileNumber > 1);
  await assertStoreAndTree(engine.store, engine.btree, model, 'c15:protocol:');
  assert.equal((await sql.execute('SELECT count(id) n FROM c15_protocol_events')).rows[0].n, 39);
  const expectedSeries = flattenSeries(engine.tsdb.query([], 0, 5000));
  const expectedSum = expectedInstantSum(engine.tsdb, 3602);
  const promql = await new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 })
    .executeInstant('sum(c15_protocol_metric)', { time: 3602 });
  assert.equal(Number(promql.result[0].value[1]), expectedSum);
  const cdcCount = engine.cdc.read().filter((event) => String(event.key).startsWith('c15:protocol:')).length;
  assert.equal(cdcCount, 39);

  await rpc.close();
  rpc = null;
  resp.close();
  resp = null;
  await engine.close();
  engine = await AegisEngine.open(directory, {
    lsm: { ...QUIET_LSM, blockSize: 256, blockCacheSize: 512 },
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
    ...WITHOUT_AUXILIARY,
  });
  await assertStoreAndTree(engine.store, engine.btree, model, 'c15:protocol:');
  assert.deepEqual(flattenSeries(engine.tsdb.query([], 0, 5000)), expectedSeries);
  assert.equal((await new QueryExecutor(engine.store)
    .execute('SELECT count(id) n FROM c15_protocol_events')).rows[0].n, 39);
  assert.equal(Number((await new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 })
    .executeInstant('sum(c15_protocol_metric)', { time: 3602 })).result[0].value[1]), expectedSum);
  assert.equal(engine.cdc.read().filter((event) => String(event.key).startsWith('c15:protocol:')).length, cdcCount);
  await assertNoStaging(root);
});

test('interrupted compaction publication preserves readers and both backup generations', { timeout: 120000 }, async (t) => {
  const root = await temporaryDirectory(t, 'compaction-backup');
  let store = await LSMStore.open(join(root, 'source-lsm'), {
    ...QUIET_LSM, writeBufferSize: 650, maxWalSize: 1200, l0FileTrigger: 2,
    blockSize: 256, blockCacheSize: 512,
  });
  let db = await TSDB.open(join(root, 'source-tsdb'), QUIET_TSDB);
  const opened = new Set();
  t.after(async () => {
    for (const resource of opened) await resource.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = freshRandom();
  const model = new Map();
  let sql = new QueryExecutor(store, { batchSize: 4 });
  await sql.execute('CREATE TABLE c15_backup_rows (id INT PRIMARY KEY, generation INT, payload TEXT)');
  const mutate = async (index, generation) => {
    const key = `c15:backup:${String(index % 19).padStart(2, '0')}`;
    if (index > 0 && index % 13 === 0) {
      await store.delete(key);
      model.delete(key);
    } else {
      const value = Buffer.from([index, generation, 0, 255, random.int(256)]);
      await store.put(key, value);
      model.set(key, value);
    }
    await sql.execute('INSERT INTO c15_backup_rows (id, generation, payload) VALUES ($1, $2, $3)', [index, generation, `row:${index}:${SEED}`]);
    await db.ingest('c15_backup_metric', { host: `host:${index % 4}` }, index * 100, index / (generation + 3));
    if (index % 11 === 10) await store.flush();
  };
  for (let index = 0; index < 44; index += 1) await mutate(index, 0);
  const fullModel = cloneModel(model);
  const fullSeries = flattenSeries(db.query([], 0, 10_000));
  const fullRows = (await sql.execute('SELECT id, generation, payload FROM c15_backup_rows ORDER BY id')).rows;

  const logAndApply = store.versions.logAndApply.bind(store.versions);
  const failure = new Error('Cycle 15 interrupted compaction manifest publication');
  let fail = true;
  store.versions.logAndApply = async (edit, ...args) => {
    if (fail && edit.deleteFiles.length > 0) {
      fail = false;
      throw failure;
    }
    return logAndApply(edit, ...args);
  };
  const keys = [...model.keys()];
  const readers = Array.from({ length: 80 }, (_, index) => {
    const key = keys[(index * 7) % keys.length];
    return store.get(key).then((value) => assert.deepEqual(value, model.get(key)));
  });
  await assert.rejects(Promise.all([store.compact({ full: true }), ...readers]), (error) => error === failure);
  assert.equal(fail, false);
  store.versions.logAndApply = logAndApply;
  assert.deepEqual(await collect(store.scan(undefined, undefined, { prefix: 'c15:backup:' })), sortedModel(model));
  assert.equal((await sql.execute('SELECT count(id) n FROM c15_backup_rows')).rows[0].n, 44);

  await store.close();
  await db.close();
  store = await LSMStore.open(join(root, 'source-lsm'), {
    ...QUIET_LSM, blockSize: 256, blockCacheSize: 512,
  });
  db = await TSDB.open(join(root, 'source-tsdb'), QUIET_TSDB);
  sql = new QueryExecutor(store, { batchSize: 4 });
  assert.deepEqual(await collect(store.scan(undefined, undefined, { prefix: 'c15:backup:' })), sortedModel(fullModel));
  assert.deepEqual(flattenSeries(db.query([], 0, 10_000)), fullSeries);
  const full = await createFullBackup(store, db, join(root, 'full'));
  assert.equal((await verifyBackup(full.directory)).valid, true);

  for (let index = 44; index < 72; index += 1) await mutate(index, 1);
  await db.flush();
  const finalSeries = flattenSeries(db.query([], 0, 10_000));
  const finalRows = (await sql.execute('SELECT id, generation, payload FROM c15_backup_rows ORDER BY id')).rows;
  const finalKeys = [...model.keys()];
  const compactingReaders = Array.from({ length: 96 }, (_, index) => {
    const key = finalKeys[(index * 11) % finalKeys.length];
    return store.get(key).then((value) => assert.deepEqual(value, model.get(key)));
  });
  const [incremental] = await Promise.all([
    createIncrementalBackup(store, db, full.directory, join(root, 'incremental')),
    store.compact({ full: true }),
    db.compact(),
    ...compactingReaders,
  ]);
  assert.equal((await verifyBackup(incremental.directory)).valid, true);
  assert.equal(incremental.parentId, full.id);

  const openRestore = async (backup, name) => {
    const restored = await restoreBackup(backup.directory, join(root, name));
    const restoredStore = await LSMStore.open(restored.lsmDir, { ...QUIET_LSM, blockSize: 256, blockCacheSize: 512 });
    const restoredDb = await TSDB.open(restored.tsdbDir, QUIET_TSDB);
    opened.add(restoredStore);
    opened.add(restoredDb);
    return { restoredStore, restoredDb };
  };
  const first = await openRestore(full, 'restored-full');
  assert.deepEqual(await collect(first.restoredStore.scan(undefined, undefined, { prefix: 'c15:backup:' })), sortedModel(fullModel));
  assert.deepEqual(flattenSeries(first.restoredDb.query([], 0, 10_000)), fullSeries);
  assert.deepEqual((await new QueryExecutor(first.restoredStore)
    .execute('SELECT id, generation, payload FROM c15_backup_rows ORDER BY id')).rows, fullRows);

  const last = await openRestore(incremental, 'restored-final');
  assert.deepEqual(await collect(last.restoredStore.scan(undefined, undefined, { prefix: 'c15:backup:' })), sortedModel(model));
  assert.deepEqual(flattenSeries(last.restoredDb.query([], 0, 10_000)), finalSeries);
  assert.deepEqual((await new QueryExecutor(last.restoredStore)
    .execute('SELECT id, generation, payload FROM c15_backup_rows ORDER BY id')).rows, finalRows);
  const finalTime = 7100;
  const sourcePromql = await new PromQLExecutor(db, { lookbackMs: 100_000 })
    .executeRange('sum(c15_backup_metric)', { start: 0, end: finalTime, step: 700 });
  const restoredPromql = await new PromQLExecutor(last.restoredDb, { lookbackMs: 100_000 })
    .executeRange('sum(c15_backup_metric)', { start: 0, end: finalTime, step: 700 });
  assert.deepEqual(restoredPromql, sourcePromql);
  await last.restoredStore.put('c15:backup:restore-only', 'independent');
  assert.equal(await store.get('c15:backup:restore-only'), null);
  assert.ok(store.blockCache.stats.evictions > 0);
  await assertNoStaging(root);
});

/** @param {Map<string|number, object>} documents @param {number[]} queryVector */
function exactHybridResults(documents, queryVector, textResults) {
  const eligible = new Set([...documents].filter(([, document]) => document.active
    && document.group !== 3 && document.bbox[0] <= 22 && document.bbox[2] >= -12
    && document.bbox[1] <= 4 && document.bbox[3] >= -4).map(([id]) => id));
  const text = textResults.filter((entry) => eligible.has(entry.id));
  const vector = [...documents].filter(([id]) => eligible.has(id)).map(([id, document]) => ({
    id,
    distance: euclideanDistance(queryVector, Float32Array.from(document.vector)),
    metadata: { active: document.active, group: document.group },
  }));
  return reciprocalRankFusion(text, vector, {
    rrfK: 31, weights: { text: 2.25, vector: 1.5 }, limit: Number.POSITIVE_INFINITY,
  });
}

test('partial auxiliary persistence recovers mixed generations from LSM with exact hybrid and column differentials', { timeout: 120000 }, async (t) => {
  const root = await temporaryDirectory(t, 'auxiliary-reconciliation');
  const directory = join(root, 'engine');
  const options = {
    lsm: { ...QUIET_LSM, writeBufferSize: 750, l0FileTrigger: 2, blockCacheSize: 512 },
    tsdb: QUIET_TSDB,
    cdc: true,
    search: { stem: false, stopwords: false },
    vectors: { dimension: 3, metric: 'euclidean', M: 6, efConstruction: 80, efSearch: 512, seed: SEED },
    rtree: { maxEntries: 4, minEntries: 2 },
  };
  let engine = await AegisEngine.open(directory, options);
  t.after(() => engine.close().catch(() => undefined));
  const random = freshRandom();
  const documents = new Map();
  const rootId = 'c15:hybrid:root';
  const idFor = (index) => index % 2 === 0 ? index : `c15:document:${index}`;
  const keyFor = (index) => `c15:authoritative:${String(index).padStart(2, '0')}`;
  const metadataFor = (document) => ({ active: document.active, group: document.group });
  engine.graph.addVertex(rootId, 'Root', { seed: SEED });
  for (let index = 0; index < 46; index += 1) {
    const id = idFor(index);
    const document = {
      id,
      index,
      text: index % 11 === 0 ? `unique token${index}` : `shared token${index % 7}`,
      vector: [index / 12 + random.next(), index % 5 - 2, random.next() * 2 - 1],
      active: index % 4 !== 0,
      group: index % 4,
      bbox: [index - 20, index % 8 - 4, index - 19, index % 8 - 3],
      revision: 0,
    };
    documents.set(id, document);
    await engine.store.put(keyFor(index), JSON.stringify({ id, ...document }));
    engine.search.addDocument(id, document.text, metadataFor(document));
    engine.vectors.upsert(id, document.vector, metadataFor(document));
    engine.graph.addVertex(id, 'Document', metadataFor(document));
    engine.graph.addEdge(`c15:edge:${index}`, rootId, id, 'LINK');
    engine.rtree.insert(document.bbox, { id, ...metadataFor(document) });
  }
  const queryVector = [1.35, -0.4, 0.625];
  const hybridFor = (target) => new HybridQuery({
    bm25: target.search, vector: target.vectors, geo: target.rtree, graph: target.graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 31, weights: { text: 2.25, vector: 1.5 },
  });
  const request = {
    text: 'shared', vector: queryVector,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    filterMode: 'pre', predicate: (metadata) => metadata.active && metadata.group !== 3,
    geo: { bbox: [-12, -4, 22, 4] }, graph: { start: rootId, hops: 1, edgeLabels: ['LINK'] },
  };
  const assertHybrid = (target, model) => {
    const actual = hybridFor(target).query(request).results;
    const expected = exactHybridResults(model, queryVector, target.search.search('shared', { limit: Number.POSITIVE_INFINITY }));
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
  const initial = assertHybrid(engine, documents);

  const schema = { id: 'string', revision: 'int32', active: 'bool', group: 'int32', score: 'float64', text: 'string' };
  const rowsFor = (model, revision) => [...model].map(([id, document]) => ({
    id: String(id), revision, active: document.active, group: document.group,
    score: document.vector[0] + revision * 1000, text: document.text,
  })).sort((left, right) => left.id.localeCompare(right.id));
  await engine.writeColumnFile('hybrid.agcf', schema, rowsFor(documents, 0), {
    rowGroupSize: 7, pageSize: 3, bloomFilters: true,
  });
  const oldReader = await engine.openColumnFile('hybrid.agcf');
  const oldScans = Array.from({ length: 24 }, (_, index) => oldReader.scan({
    predicate: async (row) => {
      await delay(1);
      return row.group === index % 4;
    },
    columns: ['id', 'revision'], offset: 1, limit: 4,
  }).then((rows) => assert.deepEqual(rows, rowsFor(documents, 0)
    .filter((row) => row.group === index % 4).slice(1, 5)
    .map(({ id, revision }) => ({ id, revision })))));
  await Promise.all([
    engine.writeColumnFile('hybrid.agcf', schema, rowsFor(documents, 1), {
      rowGroupSize: 9, pageSize: 2, bloomFilters: true,
    }),
    ...oldScans,
  ]);
  assert.deepEqual(await oldReader.scan({ columns: ['revision'], limit: 5 }), Array.from({ length: 5 }, () => ({ revision: 0 })));
  await oldReader.close();
  const currentReader = await engine.openColumnFile('hybrid.agcf');
  assert.deepEqual(await currentReader.scan(), rowsFor(documents, 1));
  assert.equal(await currentReader.verifyChecksum(), true);
  await currentReader.close();

  const save = engine.vectors.save.bind(engine.vectors);
  const failure = new Error('Cycle 15 interrupted auxiliary generation persistence');
  let fail = true;
  engine.vectors.save = async (...args) => {
    if (fail) {
      fail = false;
      throw failure;
    }
    return save(...args);
  };
  await assert.rejects(engine.close(), (error) => error === failure);
  assert.equal(fail, false);
  engine = await AegisEngine.open(directory, options);

  const recovered = new Map();
  for await (const [key, value] of engine.store.scan(undefined, undefined, { prefix: 'c15:authoritative:' })) {
    const document = JSON.parse(value.toString());
    assert.equal(key.toString(), keyFor(document.index));
    recovered.set(document.id, document);
  }
  assert.deepEqual(recovered, documents);
  engine.search = engine.bm25 = new engine.search.constructor({ stem: false, stopwords: false });
  engine.vectors = engine.vector = engine.hnsw = new engine.vectors.constructor({
    dimension: 3, metric: 'euclidean', M: 6, efConstruction: 80, efSearch: 512, seed: SEED,
  });
  engine.graph = new engine.graph.constructor();
  engine.rtree = engine.geo = new engine.rtree.constructor({ maxEntries: 4, minEntries: 2 });
  engine.graph.addVertex(rootId, 'Root', { seed: SEED });
  for (const [id, document] of recovered) {
    engine.search.addDocument(id, document.text, metadataFor(document));
    engine.vectors.upsert(id, document.vector, metadataFor(document));
    engine.graph.addVertex(id, 'Document', metadataFor(document));
    engine.graph.addEdge(`c15:edge:${document.index}`, rootId, id, 'LINK');
    engine.rtree.insert(document.bbox, { id, ...metadataFor(document) });
  }
  const reconciled = assertHybrid(engine, recovered);
  assert.deepEqual(reconciled.map((entry) => entry.id), initial.map((entry) => entry.id));
  await engine.close();

  engine = await AegisEngine.open(directory, options);
  assert.deepEqual(assertHybrid(engine, recovered), reconciled);
  const restoredReader = await engine.openColumnFile('hybrid.agcf');
  assert.deepEqual(await restoredReader.scan(), rowsFor(recovered, 1));
  assert.equal(await restoredReader.verifyChecksum(), true);
  await restoredReader.close();
  assert.equal(engine.columns.stats().readers, 0);
  await assertNoStaging(root);
});

test('Raft state survives partial CDC consumer application and replays idempotently after reopen', { timeout: 120000 }, async (t) => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 5,
    dropRate: 0.025,
    duplicateRate: 0.16,
    reorderProbability: 0.42,
    electionTimeoutMs: [30, 68],
    heartbeatIntervalMs: 7,
    snapshotThreshold: 2,
    maxEntriesPerAppend: 1,
  });
  let leader = simulator.waitForLeader({ timeoutMs: 5000 });
  for (let index = 0; index < 34; index += 1) {
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
    if (index % 6 === 0) {
      const follower = simulator.nodeIds.find((id) => id !== leader.id && simulator.running.has(id));
      simulator.crashNode(follower);
      simulator.scheduleRestart(follower, 29 + index);
    }
    if (index % 9 === 4) {
      const running = simulator.nodeIds.filter((id) => simulator.running.has(id));
      const isolated = running.find((id) => id !== leader.id);
      if (isolated !== undefined) simulator.isolate(isolated);
      simulator.schedule(simulator.time + 45, 'heal');
    }
    const key = `c15:raft:${index % 9}`;
    const type = index % 11 === 10 ? 'get' : index % 9 === 8 ? 'delete' : index % 7 === 6 ? 'cas' : 'put';
    const current = simulator.stateMachines.get(leader.id).get(key);
    const arg = type === 'put' ? { index, payload: `value:${index}:${SEED}` }
      : type === 'cas' ? { expected: current ?? null, value: { index, payload: `cas:${index}:${SEED}` } } : undefined;
    const operation = simulator.propose(leader.id, {
      clientId: `c15:client:${index % 5}`, type, key, arg,
    });
    assert.equal(simulator.waitForCommit(operation, { timeoutMs: 6000 }).ok, true, `operation ${index}`);
    simulator.healAll();
  }
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const final = simulator.propose(leader.id, {
    clientId: 'c15:final', type: 'put', key: 'c15:raft:final', arg: { seed: SEED },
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

  const root = await temporaryDirectory(t, 'raft-cdc-partial-apply');
  let engine = await AegisEngine.open(join(root, 'source'), {
    lsm: { ...QUIET_LSM, writeBufferSize: 600, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB,
    cdc: true,
    ...WITHOUT_AUXILIARY,
  });
  let replica = await LSMStore.open(join(root, 'replica-lsm'), { ...QUIET_LSM, writeBufferSize: 500, l0FileTrigger: 2 });
  let tree = await BPlusTree.open(join(root, 'replica-tree.agb'), { bufferCapacity: 1 });
  t.after(async () => {
    await tree.close().catch(() => undefined);
    await replica.close().catch(() => undefined);
    await engine.close().catch(() => undefined);
  });
  const sequence = await engine.writeBatch(Object.entries(replicated).map(([key, value]) => ({
    type: 'put', key, value: JSON.stringify(value),
  })), { transactionId: 'c15:raft-materialization' });
  const events = engine.cdc.read().filter((event) => event.transactionId === 'c15:raft-materialization');
  assert.equal(events.length, Object.keys(replicated).length);
  assert.ok(events.every((event) => event.metadata.sequence === sequence));
  const expected = new Map(Object.entries(replicated).map(([key, value]) => [
    `replica:${key}`, Buffer.from(JSON.stringify(value)),
  ]));
  const failure = new Error('Cycle 15 partial replica application before CDC acknowledgement');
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
  };
  await assert.rejects(engine.cdc.consume('c15:replica', apply, { limit: events.length }), (error) => error === failure);
  assert.equal(attempts, 1);
  assert.ok(engine.cdc.offset('c15:replica') < events.at(-1).lsn);
  const pendingKey = `replica:${events[Math.floor(events.length / 2)].key}`;
  assert.deepEqual(await replica.get(pendingKey), expected.get(pendingKey));
  assert.equal(await tree.get(pendingKey), null);

  while (await engine.cdc.consume('c15:replica', apply, { limit: 3 }) > 0) {
  }
  assert.equal(engine.cdc.offset('c15:replica'), engine.cdc.lastLSN);
  await assertStoreAndTree(replica, tree, expected, 'replica:');
  await Promise.all([
    replica.compact({ full: true }),
    ...Array.from({ length: 64 }, (_, index) => {
      const key = [...expected.keys()][index % expected.size];
      return Promise.all([replica.get(key), tree.get(key)]).then(([stored, btree]) => {
        assert.deepEqual(stored, expected.get(key));
        assert.deepEqual(btree, expected.get(key));
      });
    }),
  ]);

  await engine.close();
  await replica.close();
  await tree.close();
  engine = await AegisEngine.open(join(root, 'source'), {
    lsm: QUIET_LSM, tsdb: QUIET_TSDB, cdc: true, ...WITHOUT_AUXILIARY,
  });
  replica = await LSMStore.open(join(root, 'replica-lsm'), QUIET_LSM);
  tree = await BPlusTree.open(join(root, 'replica-tree.agb'), { bufferCapacity: 1 });
  assert.equal(await engine.cdc.consume('c15:replica', apply), 0);
  assert.equal(engine.cdc.offset('c15:replica'), engine.cdc.lastLSN);
  await assertStoreAndTree(replica, tree, expected, 'replica:');
  for (const [key, value] of Object.entries(replicated)) {
    assert.deepEqual(JSON.parse((await replica.get(`replica:${key}`)).toString()), value);
  }
  assert.ok(tree.stats().bufferPool.size <= 1);
  await assertNoStaging(root);
});
