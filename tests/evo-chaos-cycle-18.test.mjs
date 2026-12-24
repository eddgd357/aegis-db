import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

const SEED = 204346;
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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c18-${name}-`));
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

/** @param {Map<string, Buffer>} model @param {string} [prefix] */
function sortedModel(model, prefix = '') {
  return [...model].filter(([key]) => key.startsWith(prefix))
    .sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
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

class Cycle18RESPClient {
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
        waiter.reject(new Error('Cycle 18 RESP socket closed'));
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
    return new Cycle18RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 18 RESP reply'));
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
      waiter.reject(new Error('Cycle 18 RESP client closed'));
    }
  }
}

/** @param {LSMStore} store @param {BPlusTree} tree @param {Map<string, Buffer>} model @param {string} prefix */
async function assertStoreAndTree(store, tree, model, prefix) {
  assert.deepEqual(await collect(store.scan(undefined, undefined, { prefix })), sortedModel(model, prefix));
  assert.deepEqual(await collect(tree.scan(undefined, undefined, { prefix })), sortedModel(model, prefix));
  for (const [key, value] of model) {
    if (!key.startsWith(prefix)) continue;
    assert.deepEqual(await store.get(key), value);
    assert.deepEqual(await tree.get(key), value);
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

/** @param {import('node:test').TestContext} t @param {string} target @param {() => Promise<unknown>} operation */
async function rejectAfterPublication(t, target, operation) {
  const originalRename = fs.rename;
  const failure = new Error('Cycle 18 injected post-publication acknowledgement failure');
  let injected = false;
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    await originalRename(from, to);
    if (!injected && String(to) === target && String(from).includes('.backup-tmp')) {
      injected = true;
      throw failure;
    }
  });
  try {
    await assert.rejects(operation(), (error) => error === failure);
  } finally {
    mock.mock.restore();
  }
  assert.equal(injected, true, 'the publication rename must have completed');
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

/** @param {Map<string|number, object>} documents @param {number[]} queryVector @param {object[]} textResults */
function exactHybridResults(documents, queryVector, textResults) {
  const eligible = new Set([...documents].filter(([, document]) => document.active
    && document.group !== 3 && document.bbox[0] <= 20 && document.bbox[2] >= -14
    && document.bbox[1] <= 5 && document.bbox[3] >= -4).map(([id]) => id));
  const text = textResults.filter((entry) => eligible.has(entry.id));
  const vector = [...documents].filter(([id]) => eligible.has(id)).map(([id, document]) => ({
    id,
    distance: euclideanDistance(queryVector, Float32Array.from(document.vector)),
    metadata: { active: document.active, group: document.group, revision: document.revision },
  }));
  return reciprocalRankFusion(text, vector, {
    rrfK: 43, weights: { text: 1.625, vector: 2.375 }, limit: Number.POSITIVE_INFINITY,
  });
}

test('seed 204346 protocol snapshots and delete-reinsert generations preserve canonical and hybrid models', { timeout: 120000 }, async (t) => {
  const root = await temporaryDirectory(t, 'generation-skew');
  const directory = join(root, 'engine');
  const options = {
    lsm: {
      ...QUIET_LSM, writeBufferSize: 680, maxWalSize: 1350, l0FileTrigger: 2,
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
  resp = await Cycle18RESPClient.connect(engine.resp.port);
  const base = `http://127.0.0.1:${http.port}`;
  const random = new Mulberry32(SEED);
  const model = new Map();
  const latest = new Map();
  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c18_protocol_events (id INT PRIMARY KEY, protocol TEXT, operation TEXT)');

  const mirror = async (key) => {
    const stored = await engine.store.get(key);
    if (stored === null) {
      model.delete(key);
      await engine.btree.delete(key);
    } else {
      model.set(key, stored);
      await engine.btree.put(key, stored);
    }
  };
  const protocolWrite = async (index) => {
    const protocol = ['rpc', 'resp', 'http'][index % 3];
    const key = `c18:wire:${String(index % 12).padStart(2, '0')}`;
    const operation = index % 11 === 10 ? 'delete' : 'put';
    const value = Buffer.from([index, 0, 255, random.int(256), ...Buffer.from(`c18:${index}`)]);
    if (operation === 'delete') {
      if (protocol === 'rpc') await rpc.delete(key);
      else if (protocol === 'resp') assert.ok([0, 1].includes(await resp.call('DEL', key)));
      else assert.ok([200, 204].includes((await jsonRequest(base, 'DELETE', `/api/v1/kv/${key}`)).status));
    } else if (protocol === 'rpc') await rpc.put(key, value);
    else if (protocol === 'resp') assert.equal(await resp.call('SET', key, value), 'OK');
    else {
      assert.equal((await jsonRequest(base, 'PUT', `/api/v1/kv/${key}`, {
        valueBase64: value.toString('base64'),
      })).status, 200);
    }
    await mirror(key);
    await sql.execute('INSERT INTO c18_protocol_events (id, protocol, operation) VALUES ($1, $2, $3)',
      [index, protocol, operation]);
    const sample = index < 36 ? index / 6 : 100 + index;
    latest.set(protocol, sample);
    await engine.ingest('c18_protocol_metric', { protocol }, index * 100, sample);
    if (index % 9 === 8) await engine.store.flush();
  };
  for (let index = 0; index < 36; index += 1) await protocolWrite(index);
  const historical = engine.store.createSnapshot();
  const historicalModel = cloneModel(model);
  for (let index = 36; index < 42; index += 1) await protocolWrite(index);
  for (const [key, value] of historicalModel) {
    assert.deepEqual(await engine.store.get(key, { snapshot: historical }), value);
  }
  engine.store.releaseSnapshot(historical);
  await assertStoreAndTree(engine.store, engine.btree, model, 'c18:wire:');

  const documents = new Map();
  const spatialValues = new Map();
  const rootId = 'c18:graph:root';
  engine.graph.addVertex(rootId, 'Root', { seed: SEED });
  const idFor = (index) => index % 2 === 0 ? index : `c18:document:${index}`;
  const keyFor = (index) => `c18:document:${String(index).padStart(2, '0')}`;
  const metadataFor = (document) => ({
    active: document.active, group: document.group, revision: document.revision,
  });
  const install = async (document) => {
    const { id, index } = document;
    documents.set(id, document);
    await engine.store.put(keyFor(index), JSON.stringify({ id, ...document }));
    engine.search.addDocument(id, document.text, metadataFor(document));
    engine.vectors.upsert(id, document.vector, metadataFor(document));
    if (engine.graph.hasVertex(id)) engine.graph.updateVertex(id, metadataFor(document));
    else {
      engine.graph.addVertex(id, 'Document', metadataFor(document));
      engine.graph.addEdge(`c18:edge:${index}`, rootId, id, 'LINK');
    }
    const spatial = { id, ...metadataFor(document) };
    engine.rtree.insert(document.bbox, spatial);
    spatialValues.set(id, spatial);
  };
  const remove = async (document) => {
    documents.delete(document.id);
    await engine.store.delete(keyFor(document.index));
    engine.search.deleteDocument(document.id);
    engine.vectors.delete(document.id);
    engine.graph.deleteVertex(document.id);
    assert.equal(engine.rtree.remove(spatialValues.get(document.id), document.bbox), true);
    spatialValues.delete(document.id);
  };
  const freshDocument = (index, revision = 0) => ({
    id: idFor(index),
    index,
    text: `shared token${index % 7} cycle18`,
    vector: [index / 12 + random.next(), index % 5 - 2, random.next() * 2 - 1],
    active: index % 4 !== 0,
    group: index % 4,
    bbox: [index - 19, index % 8 - 4, index - 18, index % 8 - 3],
    revision,
  });
  for (let index = 0; index < 42; index += 1) await install(freshDocument(index));
  for (let step = 0; step < 30; step += 1) {
    const index = (step * 19 + 7) % 42;
    const previous = documents.get(idFor(index));
    if (previous !== undefined && step % 10 === 9) {
      await remove(previous);
      continue;
    }
    if (previous !== undefined) {
      assert.equal(engine.rtree.remove(spatialValues.get(previous.id), previous.bbox), true);
      spatialValues.delete(previous.id);
    }
    const current = previous === undefined ? freshDocument(index) : {
      ...previous,
      text: `shared revised token${step % 6} cycle18`,
      vector: [previous.vector[0] + random.next() - 0.5, -previous.vector[1], previous.vector[2] + random.next()],
      active: step % 3 === 0 ? !previous.active : previous.active,
      group: (previous.group + (step % 5 === 0 ? 1 : 0)) % 4,
      bbox: [previous.bbox[0] + 0.25, previous.bbox[1], previous.bbox[2] + 0.25, previous.bbox[3]],
      revision: previous.revision + 1,
    };
    await install(current);
  }

  const queryVector = [1.4, -0.35, 0.75];
  const request = {
    text: 'shared', vector: queryVector,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    filterMode: 'pre', predicate: (metadata) => metadata.active && metadata.group !== 3,
    geo: { bbox: [-14, -4, 20, 5] }, graph: { start: rootId, hops: 1, edgeLabels: ['LINK'] },
  };
  const hybridFor = (target) => new HybridQuery({
    bm25: target.search, vector: target.vectors, geo: target.rtree, graph: target.graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 43, weights: { text: 1.625, vector: 2.375 },
  });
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
  const canonicalDocuments = new Map();
  for await (const [key, value] of engine.store.scan(undefined, undefined, { prefix: 'c18:document:' })) {
    const document = JSON.parse(value.toString());
    assert.equal(key.toString(), keyFor(document.index));
    canonicalDocuments.set(document.id, document);
  }
  const jsonDocuments = new Map([...documents].map(([id, document]) => [
    id, JSON.parse(JSON.stringify(document)),
  ]));
  assert.deepEqual(canonicalDocuments, jsonDocuments);
  const rows = [...documents].map(([id, document]) => ({
    id: String(id), revision: document.revision, active: document.active,
    group: document.group, score: document.vector[0], text: document.text,
  })).sort((left, right) => left.id.localeCompare(right.id));
  const schema = { id: 'string', revision: 'int32', active: 'bool', group: 'int32', score: 'float64', text: 'string' };
  await engine.writeColumnFile('canonical.agcf', schema, rows, { rowGroupSize: 7, pageSize: 3, bloomFilters: true });
  const columns = await engine.openColumnFile('canonical.agcf');
  const scans = Array.from({ length: 24 }, (_, index) => columns.scan({
    predicate: { column: 'group', op: '=', value: index % 4 },
    columns: ['id', 'revision'], offset: 1, limit: 4,
  }).then((selected) => assert.deepEqual(selected, rows.filter((row) => row.group === index % 4)
    .slice(1, 5).map(({ id, revision }) => ({ id, revision })))));
  const keys = [...model.keys()];
  const readers = Array.from({ length: 72 }, (_, index) => {
    const key = keys[(index * 13) % keys.length];
    return Promise.all([engine.store.get(key), engine.btree.get(key)]).then(([stored, tree]) => {
      assert.deepEqual(stored, model.get(key));
      assert.deepEqual(tree, model.get(key));
    });
  });
  await Promise.all([engine.store.compact({ full: true }), engine.tsdb.compact(), ...scans, ...readers]);
  assert.deepEqual(await columns.scan(), rows);
  assert.equal(await columns.verifyChecksum(), true);
  await columns.close();
  assert.equal((await sql.execute('SELECT count(id) n FROM c18_protocol_events')).rows[0].n, 42);
  const expectedSum = [...latest.values()].reduce((sum, value) => sum + value, 0);
  assert.equal(Number((await new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 })
    .executeInstant('sum(c18_protocol_metric)', { time: 4100 })).result[0].value[1]), expectedSum);
  const expectedSeries = flattenSeries(engine.tsdb.query([], 0, 5000));
  const expectedCDC = engine.cdc.read();
  assert.equal(expectedCDC.filter((event) => String(event.key).startsWith('c18:document:')).length, 72);
  assert.ok(engine.store.blockCache.stats.evictions > 0);
  assert.ok(engine.store.stats().wal.fileNumber > 1);
  assert.ok(engine.btree.stats().bufferPool.size <= 1);

  await rpc.close();
  rpc = null;
  resp.close();
  resp = null;
  await engine.close();
  engine = await AegisEngine.open(directory, options);
  await assertStoreAndTree(engine.store, engine.btree, model, 'c18:wire:');
  assert.deepEqual(assertHybrid(engine), initialHybrid);
  assert.deepEqual(flattenSeries(engine.tsdb.query([], 0, 5000)), expectedSeries);
  assert.deepEqual(engine.cdc.read(), expectedCDC);
  assert.equal((await new QueryExecutor(engine.store)
    .execute('SELECT count(id) n FROM c18_protocol_events')).rows[0].n, 42);
  const reopenedColumns = await engine.openColumnFile('canonical.agcf');
  assert.deepEqual(await reopenedColumns.scan(), rows);
  await reopenedColumns.close();
  assert.equal(engine.columns.stats().readers, 0);
  await assertNoStaging(root);
});

test('post-publication backup and restore failures leave usable exact generations', { timeout: 120000 }, async (t) => {
  const root = await temporaryDirectory(t, 'ambiguous-publication');
  let store = await LSMStore.open(join(root, 'source-lsm'), {
    ...QUIET_LSM, writeBufferSize: 620, maxWalSize: 1240, l0FileTrigger: 2,
    blockSize: 256, blockCacheSize: 512,
  });
  let tree = await BPlusTree.open(join(root, 'source-tree.agb'), { bufferCapacity: 1 });
  let db = await TSDB.open(join(root, 'source-tsdb'), QUIET_TSDB);
  const opened = new Set();
  t.after(async () => {
    for (const resource of opened) await resource.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await tree.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = new Mulberry32(SEED);
  const model = new Map();
  let sql = new QueryExecutor(store, { batchSize: 4 });
  await sql.execute('CREATE TABLE c18_archive_rows (id INT PRIMARY KEY, phase TEXT, payload TEXT)');
  const mutate = async (index, phase) => {
    const key = `c18:archive:${String(index % 21).padStart(2, '0')}`;
    if (index > 0 && index % 14 === 0) {
      await Promise.all([store.delete(key), tree.delete(key)]);
      model.delete(key);
    } else {
      const value = Buffer.from([index, phase === 'full' ? 0 : 1, 0, 255, random.int(256)]);
      await Promise.all([store.put(key, value), tree.put(key, value)]);
      model.set(key, value);
    }
    await sql.execute('INSERT INTO c18_archive_rows (id, phase, payload) VALUES ($1, $2, $3)',
      [index, phase, `row:${index}:${SEED}`]);
    await db.ingest('c18_archive_metric', { host: `host:${index % 5}` }, index * 100, index / (phase === 'full' ? 5 : 7));
    if (index % 10 === 9) await store.flush();
  };
  for (let index = 0; index < 42; index += 1) await mutate(index, 'full');
  await db.flush();
  const fullModel = cloneModel(model);
  const fullSeries = flattenSeries(db.query([], 0, 10_000));
  const fullRows = (await sql.execute('SELECT id, phase, payload FROM c18_archive_rows ORDER BY id')).rows;
  const fullDirectory = join(root, 'full');
  await rejectAfterPublication(t, fullDirectory, () => createFullBackup(store, db, fullDirectory));
  const fullVerification = await verifyBackup(fullDirectory);
  assert.equal(fullVerification.valid, true);
  assert.equal(fullVerification.manifest.kind, 'full');
  await assertNoStaging(root);

  for (let index = 42; index < 70; index += 1) await mutate(index, 'incremental');
  await db.flush();
  const finalSeries = flattenSeries(db.query([], 0, 10_000));
  const finalRows = (await sql.execute('SELECT id, phase, payload FROM c18_archive_rows ORDER BY id')).rows;
  const keys = [...model.keys()];
  const readers = Array.from({ length: 84 }, (_, index) => {
    const key = keys[(index * 11) % keys.length];
    return Promise.all([store.get(key), tree.get(key)]).then(([stored, btree]) => {
      assert.deepEqual(stored, model.get(key));
      assert.deepEqual(btree, model.get(key));
    });
  });
  const incrementalDirectory = join(root, 'incremental');
  await rejectAfterPublication(t, incrementalDirectory, () => Promise.all([
    createIncrementalBackup(store, db, fullDirectory, incrementalDirectory),
    store.compact({ full: true }),
    db.compact(),
    ...readers,
  ]));
  const incrementalVerification = await verifyBackup(incrementalDirectory);
  assert.equal(incrementalVerification.valid, true);
  assert.equal(incrementalVerification.manifest.parentId, fullVerification.manifest.id);
  await assertStoreAndTree(store, tree, model, 'c18:archive:');

  const restoredFullPaths = await restoreBackup(fullDirectory, join(root, 'restored-full'));
  const restoredFullStore = await LSMStore.open(restoredFullPaths.lsmDir, QUIET_LSM);
  const restoredFullDb = await TSDB.open(restoredFullPaths.tsdbDir, QUIET_TSDB);
  opened.add(restoredFullStore);
  opened.add(restoredFullDb);
  assert.deepEqual(await collect(restoredFullStore.scan(undefined, undefined, { prefix: 'c18:archive:' })),
    sortedModel(fullModel, 'c18:archive:'));
  assert.deepEqual(flattenSeries(restoredFullDb.query([], 0, 10_000)), fullSeries);
  assert.deepEqual((await new QueryExecutor(restoredFullStore)
    .execute('SELECT id, phase, payload FROM c18_archive_rows ORDER BY id')).rows, fullRows);

  const restoredFinalDirectory = join(root, 'restored-final');
  await rejectAfterPublication(t, restoredFinalDirectory,
    () => restoreBackup(incrementalDirectory, restoredFinalDirectory));
  const restoredStore = await LSMStore.open(join(restoredFinalDirectory, 'lsm'), QUIET_LSM);
  const restoredDb = await TSDB.open(join(restoredFinalDirectory, 'tsdb'), QUIET_TSDB);
  opened.add(restoredStore);
  opened.add(restoredDb);
  assert.deepEqual(await collect(restoredStore.scan(undefined, undefined, { prefix: 'c18:archive:' })),
    sortedModel(model, 'c18:archive:'));
  assert.deepEqual(flattenSeries(restoredDb.query([], 0, 10_000)), finalSeries);
  assert.deepEqual((await new QueryExecutor(restoredStore)
    .execute('SELECT id, phase, payload FROM c18_archive_rows ORDER BY id')).rows, finalRows);
  assert.deepEqual(await new PromQLExecutor(restoredDb, { lookbackMs: 100_000 })
    .executeRange('sum(c18_archive_metric)', { start: 0, end: 6900, step: 575 }),
  await new PromQLExecutor(db, { lookbackMs: 100_000 })
    .executeRange('sum(c18_archive_metric)', { start: 0, end: 6900, step: 575 }));
  await restoredStore.put('c18:archive:restore-only', 'independent');
  assert.equal(await store.get('c18:archive:restore-only'), null);

  await store.close();
  await tree.close();
  await db.close();
  store = await LSMStore.open(join(root, 'source-lsm'), {
    ...QUIET_LSM, blockSize: 256, blockCacheSize: 512,
  });
  tree = await BPlusTree.open(join(root, 'source-tree.agb'), { bufferCapacity: 1 });
  db = await TSDB.open(join(root, 'source-tsdb'), QUIET_TSDB);
  sql = new QueryExecutor(store);
  await assertStoreAndTree(store, tree, model, 'c18:archive:');
  assert.deepEqual(flattenSeries(db.query([], 0, 10_000)), finalSeries);
  assert.deepEqual((await sql.execute('SELECT id, phase, payload FROM c18_archive_rows ORDER BY id')).rows, finalRows);
  assert.ok(store.blockCache.stats.evictions > 0);
  assert.ok(tree.stats().bufferPool.size <= 1);
  await assertNoStaging(root);
});

test('Raft CDC consumers recover a secondary-before-canonical failure without duplicate visible state', { timeout: 120000 }, async (t) => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 5,
    dropRate: 0.025,
    duplicateRate: 0.18,
    reorderProbability: 0.42,
    electionTimeoutMs: [30, 69],
    heartbeatIntervalMs: 7,
    snapshotThreshold: 2,
    maxEntriesPerAppend: 1,
  });
  let leader = simulator.waitForLeader({ timeoutMs: 5000 });
  for (let index = 0; index < 28; index += 1) {
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
    if (index % 7 === 0) {
      const follower = simulator.nodeIds.find((id) => id !== leader.id && simulator.running.has(id));
      simulator.crashNode(follower);
      simulator.scheduleRestart(follower, 31 + index);
    }
    if (index % 9 === 4) {
      const isolated = simulator.nodeIds.find((id) => id !== leader.id && simulator.running.has(id));
      simulator.isolate(isolated);
      simulator.schedule(simulator.time + 43, 'heal');
    }
    const key = `c18:raft:${index % 9}`;
    const current = simulator.stateMachines.get(leader.id).get(key);
    const type = index % 11 === 10 ? 'get' : index % 10 === 9 ? 'delete' : index % 7 === 6 ? 'cas' : 'put';
    const operation = simulator.propose(leader.id, {
      clientId: `c18:client:${index % 4}`, type, key,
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
    clientId: 'c18:final', type: 'put', key: 'c18:raft:final', arg: { seed: SEED },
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

  const root = await temporaryDirectory(t, 'secondary-before-canonical');
  const options = {
    lsm: { ...QUIET_LSM, writeBufferSize: 600, maxWalSize: 1200, l0FileTrigger: 2, blockCacheSize: 512 },
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
    ...WITHOUT_AUXILIARY,
  };
  let source = await AegisEngine.open(join(root, 'source'), options);
  let replica = await LSMStore.open(join(root, 'replica-lsm'), {
    ...QUIET_LSM, writeBufferSize: 540, maxWalSize: 1080, l0FileTrigger: 2,
    blockSize: 256, blockCacheSize: 512,
  });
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
  })), { transactionId: 'c18:raft-materialization' });
  const events = source.cdc.read().filter((event) => event.transactionId === 'c18:raft-materialization');
  assert.equal(events.length, Object.keys(replicated).length);
  const expected = new Map(Object.entries(replicated).map(([key, value]) => [
    `c18:replica:${key}`, Buffer.from(JSON.stringify(value)),
  ]));
  let sql = new QueryExecutor(replica, { batchSize: 3 });
  await sql.execute('CREATE TABLE c18_replication_audit (lsn INT PRIMARY KEY, source_key TEXT, batch_index INT)');
  const midpoint = Math.floor(events.length / 2);
  const failure = new Error('Cycle 18 replica failure after B+Tree but before LSM and TSDB');
  let fail = true;
  let attempts = 0;
  const apply = async (event) => {
    const key = `c18:replica:${event.key}`;
    const value = event.metadata.valueEncoding === 'base64'
      ? Buffer.from(event.value, 'base64') : Buffer.from(event.value);
    await tree.put(key, value);
    if (fail && event.metadata.batchIndex === midpoint) {
      fail = false;
      attempts += 1;
      throw failure;
    }
    await replica.put(key, value);
    await replicaDb.ingest('c18_replicated_events', { source: 'raft' }, event.lsn * 100, event.metadata.batchIndex);
  };
  await assert.rejects(source.cdc.consume('c18:replica', apply, { limit: events.length }),
    (error) => error === failure);
  assert.equal(attempts, 1);
  const ambiguous = events[midpoint];
  assert.deepEqual(await tree.get(`c18:replica:${ambiguous.key}`), expected.get(`c18:replica:${ambiguous.key}`));
  assert.equal(await replica.get(`c18:replica:${ambiguous.key}`), null);
  assert.ok(source.cdc.offset('c18:replica') < ambiguous.lsn);
  while (await source.cdc.consume('c18:replica', apply, { limit: 2 }) > 0) {
  }
  assert.equal(source.cdc.offset('c18:replica'), source.cdc.lastLSN);
  await assertStoreAndTree(replica, tree, expected, 'c18:replica:');
  while (await source.cdc.consume('c18:audit', async (event) => {
    await sql.execute('INSERT INTO c18_replication_audit (lsn, source_key, batch_index) VALUES ($1, $2, $3)',
      [event.lsn, event.key, event.metadata.batchIndex]);
  }, { limit: 3 }) > 0) {
  }
  assert.equal(source.cdc.offset('c18:audit'), source.cdc.lastLSN);
  assert.equal((await sql.execute('SELECT count(lsn) n FROM c18_replication_audit')).rows[0].n, events.length);
  const expectedSeries = flattenSeries(replicaDb.query([], 0, 100_000));
  assert.equal(expectedSeries.reduce((sum, series) => sum + series.samples.length, 0), events.length);
  const keys = [...expected.keys()];
  const readers = Array.from({ length: 72 }, (_, index) => {
    const key = keys[(index * 7) % keys.length];
    return Promise.all([replica.get(key), tree.get(key)]).then(([stored, btree]) => {
      assert.deepEqual(stored, expected.get(key));
      assert.deepEqual(btree, expected.get(key));
    });
  });
  await Promise.all([replica.compact({ full: true }), replicaDb.compact(), ...readers]);

  await source.close();
  await replica.close();
  await tree.close();
  await replicaDb.close();
  source = await AegisEngine.open(join(root, 'source'), options);
  replica = await LSMStore.open(join(root, 'replica-lsm'), QUIET_LSM);
  tree = await BPlusTree.open(join(root, 'replica-tree.agb'), { bufferCapacity: 1 });
  replicaDb = await TSDB.open(join(root, 'replica-tsdb'), QUIET_TSDB);
  sql = new QueryExecutor(replica);
  assert.equal(await source.cdc.consume('c18:replica', apply), 0);
  assert.equal(await source.cdc.consume('c18:audit', async () => assert.fail('audited events must remain acknowledged')), 0);
  assert.equal(source.cdc.offset('c18:replica'), source.cdc.lastLSN);
  assert.equal(source.cdc.offset('c18:audit'), source.cdc.lastLSN);
  await assertStoreAndTree(replica, tree, expected, 'c18:replica:');
  assert.deepEqual(flattenSeries(replicaDb.query([], 0, 100_000)), expectedSeries);
  assert.equal((await sql.execute('SELECT count(lsn) n FROM c18_replication_audit')).rows[0].n, events.length);
  for (const [key, value] of Object.entries(replicated)) {
    assert.deepEqual(JSON.parse((await replica.get(`c18:replica:${key}`)).toString()), value);
  }
  assert.ok(tree.stats().bufferPool.size <= 1);
  await assertNoStaging(root);
});
