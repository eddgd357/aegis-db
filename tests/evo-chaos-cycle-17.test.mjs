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
  createFullBackup,
  restoreBackup,
  verifyBackup,
} from '../src/ops/backup.mjs';
import { QueryExecutor } from '../src/query/executor.mjs';
import {
  HybridQuery,
  compareDocumentIds,
  reciprocalRankFusion,
} from '../src/query/hybrid-query.mjs';
import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import RaftSimulator, { Mulberry32, checkLinearizability } from '../src/raft/simulator.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { BM25Index } from '../src/search/bm25-index.mjs';
import { RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import { euclideanDistance } from '../src/vector/distance.mjs';
import { HNSWIndex } from '../src/vector/hnsw.mjs';

const SEED = 204249;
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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c17-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

/** @param {AsyncIterable<unknown>} iterable */
function collect(iterable) {
  return Array.fromAsync(iterable);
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
  })).sort((left, right) => JSON.stringify(left.labels).localeCompare(JSON.stringify(right.labels)));
}

/** @param {Map<string, Map<number, number>>} model */
function expectedSeries(model) {
  return [...model].map(([shard, samples]) => ({
    labels: { __name__: 'c17_document_revision', shard },
    samples: [...samples].sort(([left], [right]) => left - right),
  })).sort((left, right) => left.labels.shard.localeCompare(right.labels.shard));
}

/** @param {Map<string, Map<number, number>>} model @param {number} time */
function expectedInstantSum(model, time) {
  let sum = 0;
  for (const samples of model.values()) {
    const eligible = [...samples].filter(([timestamp]) => timestamp <= time)
      .sort(([left], [right]) => left - right);
    if (eligible.length > 0) sum += eligible.at(-1)[1];
  }
  return sum;
}

/** @param {LSMStore} store @param {BPlusTree} tree @param {Map<string, Buffer>} model @param {string} prefix */
async function assertStoreAndTree(store, tree, model, prefix) {
  const expected = sortedModel(model, prefix);
  assert.deepEqual(await collect(store.scan(undefined, undefined, { prefix })), expected);
  assert.deepEqual(await collect(tree.scan(undefined, undefined, { prefix })), expected);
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

class Cycle17RESPClient {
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
        waiter.reject(new Error('Cycle 17 RESP socket closed'));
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
    return new Cycle17RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 17 RESP reply'));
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
      waiter.reject(new Error('Cycle 17 RESP client closed'));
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

/** @param {Map<string|number, object>} documents @param {number[]} queryVector @param {object[]} textResults */
function exactHybridResults(documents, queryVector, textResults) {
  const eligible = new Set([...documents].filter(([, document]) => document.active
    && document.group !== 3 && document.bbox[0] <= 20 && document.bbox[2] >= -12
    && document.bbox[1] <= 5 && document.bbox[3] >= -4).map(([id]) => id));
  const text = textResults.filter((entry) => eligible.has(entry.id));
  const vector = [...documents].filter(([id]) => eligible.has(id)).map(([id, document]) => ({
    id,
    distance: euclideanDistance(queryVector, Float32Array.from(document.vector)),
    metadata: { active: document.active, group: document.group, revision: document.revision },
  }));
  return reciprocalRankFusion(text, vector, {
    rrfK: 41, weights: { text: 1.75, vector: 2.25 }, limit: Number.POSITIVE_INFINITY,
  });
}

test('seed 204249 caller-owned mutations preserve independent storage CDC hybrid and column models', { timeout: 120000 }, async (t) => {
  const root = await temporaryDirectory(t, 'ownership-differential');
  let store = await LSMStore.open(join(root, 'lsm'), {
    ...QUIET_LSM, writeBufferSize: 700, maxWalSize: 1400, l0FileTrigger: 2,
    blockSize: 256, blockCacheSize: 512,
  });
  let tree = await BPlusTree.open(join(root, 'tree.agb'), { bufferCapacity: 1 });
  let db = await TSDB.open(join(root, 'tsdb'), QUIET_TSDB);
  let cdc = new CDCLog({ directory: join(root, 'cdc'), syncOnWrite: false });
  t.after(async () => {
    cdc.close();
    await db.close().catch(() => undefined);
    await tree.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });

  const random = new Mulberry32(SEED);
  const model = new Map();
  const documents = new Map();
  const spatialValues = new Map();
  const sampleModel = new Map();
  let bm25 = new BM25Index({ stem: false, stopwords: false });
  let vectors = new HNSWIndex({
    dimension: 3, metric: 'euclidean', M: 6, efConstruction: 80, efSearch: 512, seed: SEED,
  });
  let graph = new GraphStore();
  let rtree = new RTree({ maxEntries: 4, minEntries: 2 });
  const rootId = 'c17:graph:root';
  graph.addVertex(rootId, 'Root', { seed: SEED });
  let sql = new QueryExecutor(store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c17_mutation_events (id INT PRIMARY KEY, operation TEXT, revision INT)');

  const idFor = (index) => index % 2 === 0 ? index : `c17:document:${index}`;
  const keyFor = (index) => `c17:canonical:${String(index).padStart(2, '0')}`;
  const binaryKeyFor = (index) => `c17:binary:${String(index).padStart(2, '0')}`;
  const metadataFor = (document) => ({
    active: document.active, group: document.group, revision: document.revision,
  });
  const writePair = async (key, value) => {
    const keyInput = Buffer.from(key);
    const valueInput = Buffer.from(value);
    const expected = Buffer.from(valueInput);
    const writes = [store.put(keyInput, valueInput), tree.put(keyInput, valueInput)];
    keyInput.fill(0);
    valueInput.fill(0xa5);
    await Promise.all(writes);
    model.set(key, expected);
  };
  const deletePair = async (key) => {
    const keyInput = Buffer.from(key);
    const removals = [store.delete(keyInput), tree.delete(keyInput)];
    keyInput.fill(0);
    await Promise.all(removals);
    model.delete(key);
  };
  const ingest = async (ordinal, index, value) => {
    const shard = String(index % 5);
    const timestamp = ordinal * 100;
    await db.ingest('c17_document_revision', { shard }, timestamp, value);
    if (!sampleModel.has(shard)) sampleModel.set(shard, new Map());
    sampleModel.get(shard).set(timestamp, value);
  };
  const installDocument = async (document, ordinal, operation) => {
    const { id, index } = document;
    documents.set(id, document);
    await writePair(keyFor(index), JSON.stringify({ id, ...document }));
    const binary = Buffer.from([index, ordinal, 0, 255, random.int(256)]);
    await writePair(binaryKeyFor(index), binary);

    const eventValue = { id, ...document };
    const eventMetadata = { ordinal, operation, nested: { seed: SEED } };
    cdc.put(id, eventValue, { transactionId: `c17:event:${ordinal}`, metadata: eventMetadata });
    eventValue.text = 'caller-mutated';
    eventMetadata.nested.seed = -1;

    bm25.addDocument(id, document.text, metadataFor(document));
    const vectorInput = Float32Array.from(document.vector);
    const vectorMetadata = metadataFor(document);
    vectors.upsert(id, vectorInput, vectorMetadata);
    vectorInput.fill(99);
    vectorMetadata.active = !document.active;
    vectorMetadata.revision = -1;

    const graphProperties = metadataFor(document);
    if (graph.hasVertex(id)) graph.updateVertex(id, graphProperties);
    else {
      graph.addVertex(id, 'Document', graphProperties);
      graph.addEdge(`c17:edge:${index}`, rootId, id, 'LINK');
    }
    graphProperties.group = -1;

    const bbox = [...document.bbox];
    const spatial = { id, ...metadataFor(document) };
    rtree.insert(bbox, spatial);
    bbox.fill(1000);
    spatialValues.set(id, spatial);
    await sql.execute('INSERT INTO c17_mutation_events (id, operation, revision) VALUES ($1, $2, $3)',
      [ordinal, operation, document.revision]);
    await ingest(ordinal, index, document.revision);
  };
  const removeDocument = async (document, ordinal) => {
    const { id, index } = document;
    documents.delete(id);
    await deletePair(keyFor(index));
    await deletePair(binaryKeyFor(index));
    cdc.delete(id, { transactionId: `c17:event:${ordinal}`, metadata: { ordinal, operation: 'delete' } });
    bm25.deleteDocument(id);
    vectors.delete(id);
    graph.deleteVertex(id);
    assert.equal(rtree.remove(spatialValues.get(id), document.bbox), true);
    spatialValues.delete(id);
    await sql.execute('INSERT INTO c17_mutation_events (id, operation, revision) VALUES ($1, $2, $3)',
      [ordinal, 'delete', document.revision]);
    await ingest(ordinal, index, -1);
  };

  for (let index = 0; index < 42; index += 1) {
    await installDocument({
      id: idFor(index),
      index,
      text: `shared token${index % 7} cycle17`,
      vector: [index / 13 + random.next(), index % 5 - 2, random.next() * 2 - 1],
      active: index % 4 !== 0,
      group: index % 4,
      bbox: [index - 18, index % 8 - 4, index - 17, index % 8 - 3],
      revision: 0,
    }, index, 'insert');
    if (index % 8 === 7) await store.flush();
  }
  for (let step = 0; step < 36; step += 1) {
    const ordinal = 42 + step;
    const index = (step * 17 + 3) % 42;
    const previous = documents.get(idFor(index));
    assert.notEqual(previous, undefined);
    if (step % 9 === 8) {
      await removeDocument(previous, ordinal);
      continue;
    }
    const current = {
      ...previous,
      text: `shared revised token${step % 6} cycle17`,
      vector: [previous.vector[0] + random.next() - 0.5, -previous.vector[1], previous.vector[2] + random.next()],
      active: step % 3 === 0 ? !previous.active : previous.active,
      group: (previous.group + (step % 5 === 0 ? 1 : 0)) % 4,
      bbox: [previous.bbox[0] + 0.25, previous.bbox[1], previous.bbox[2] + 0.25, previous.bbox[3]],
      revision: previous.revision + 1,
    };
    assert.equal(rtree.remove(spatialValues.get(current.id), previous.bbox), true);
    spatialValues.delete(current.id);
    await installDocument(current, ordinal, 'update');
    if (step % 7 === 6) await Promise.all([store.flush(), tree.flush()]);
  }
  assert.equal(documents.size, 38);
  assert.equal((await sql.execute('SELECT count(id) n FROM c17_mutation_events')).rows[0].n, 78);
  await assertStoreAndTree(store, tree, model, 'c17:');

  const replayed = new Map();
  const expectedEvents = cdc.read();
  assert.equal(expectedEvents.length, 78);
  for (const event of expectedEvents) {
    assert.equal(event.metadata.nested?.seed ?? SEED, SEED);
    if (event.type === 'PUT') replayed.set(event.key, event.value);
    else replayed.delete(event.key);
  }
  assert.equal(replayed.size, documents.size);
  for (const [id, document] of documents) {
    assert.deepEqual(replayed.get(id), JSON.parse(JSON.stringify({ id, ...document })));
  }

  const queryVector = [1.3, -0.45, 0.625];
  const hybridFor = () => new HybridQuery({
    bm25, vector: vectors, geo: rtree, graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 41, weights: { text: 1.75, vector: 2.25 },
  });
  const request = {
    text: 'shared', vector: queryVector,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    filterMode: 'pre', predicate: (metadata) => metadata.active && metadata.group !== 3,
    geo: { bbox: [-12, -4, 20, 5] }, graph: { start: rootId, hops: 1, edgeLabels: ['LINK'] },
  };
  const assertHybrid = () => {
    const actual = hybridFor().query(request).results;
    const expected = exactHybridResults(documents, queryVector,
      bm25.search('shared', { limit: Number.POSITIVE_INFINITY }));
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
  const initialHybrid = assertHybrid();
  const rows = [...documents].map(([id, document]) => ({
    id: String(id), revision: document.revision, active: document.active,
    group: document.group, score: document.vector[0], text: document.text,
  })).sort((left, right) => left.id.localeCompare(right.id));
  const schema = { id: 'string', revision: 'int32', active: 'bool', group: 'int32', score: 'float64', text: 'string' };
  const columnPath = join(root, 'canonical.agcf');
  await ColumnFileWriter.write(columnPath, schema, rows, { rowGroupSize: 7, pageSize: 3, bloomFilters: true });
  let columns = await ColumnFileReader.open(columnPath);
  const columnScans = Array.from({ length: 20 }, (_, index) => columns.scan({
    predicate: { column: 'group', op: '=', value: index % 4 },
    columns: ['id', 'revision'], offset: 1, limit: 4,
  }).then((selected) => assert.deepEqual(selected, rows.filter((row) => row.group === index % 4)
    .slice(1, 5).map(({ id, revision }) => ({ id, revision })))));
  await Promise.all([store.compact({ full: true }), db.flush(), ...columnScans]);
  assert.deepEqual(await columns.scan(), rows);
  assert.equal(await columns.verifyChecksum(), true);
  await columns.close();
  const finalTime = 7700;
  assert.deepEqual(flattenSeries(db.query([], 0, finalTime)), expectedSeries(sampleModel));
  assert.equal(Number((await new PromQLExecutor(db, { lookbackMs: 100_000 })
    .executeInstant('sum(c17_document_revision)', { time: finalTime })).result[0].value[1]),
  expectedInstantSum(sampleModel, finalTime));

  await Promise.all([
    bm25.save(join(root, 'bm25.agb')),
    vectors.save(join(root, 'vectors.agh')),
    graph.save(join(root, 'graph.aggraph')),
  ]);
  cdc.close();
  await db.close();
  await tree.close();
  await store.close();
  store = await LSMStore.open(join(root, 'lsm'), { ...QUIET_LSM, blockSize: 256, blockCacheSize: 512 });
  tree = await BPlusTree.open(join(root, 'tree.agb'), { bufferCapacity: 1 });
  db = await TSDB.open(join(root, 'tsdb'), QUIET_TSDB);
  cdc = new CDCLog({ directory: join(root, 'cdc'), syncOnWrite: false });
  sql = new QueryExecutor(store, { batchSize: 3 });
  bm25 = await BM25Index.load(join(root, 'bm25.agb'));
  vectors = await HNSWIndex.load(join(root, 'vectors.agh'));
  graph = await GraphStore.load(join(root, 'graph.aggraph'));
  rtree = new RTree({ maxEntries: 4, minEntries: 2 });
  for (const [id, document] of documents) rtree.insert(document.bbox, { id, ...metadataFor(document) });
  await assertStoreAndTree(store, tree, model, 'c17:');
  assert.equal((await sql.execute('SELECT count(id) n FROM c17_mutation_events')).rows[0].n, 78);
  assert.deepEqual(cdc.read(), expectedEvents);
  assert.deepEqual(assertHybrid(), initialHybrid);
  assert.deepEqual(flattenSeries(db.query([], 0, finalTime)), expectedSeries(sampleModel));
  columns = await ColumnFileReader.open(columnPath);
  assert.deepEqual(await columns.scan(), rows);
  await columns.close();
  assert.ok(store.blockCache.stats.evictions > 0);
  assert.ok(store.stats().wal.fileNumber > 1);
  assert.ok(tree.stats().bufferPool.size <= 1);
  await assertNoStaging(root);
});

test('paused HTTP SQL readers retain their generation through protocol writes compaction backup and reopen', { timeout: 120000 }, async (t) => {
  const root = await temporaryDirectory(t, 'paused-sql-backup');
  const directory = join(root, 'engine');
  const options = {
    lsm: {
      ...QUIET_LSM, writeBufferSize: 650, maxWalSize: 1200, l0FileTrigger: 2,
      blockSize: 256, blockCacheSize: 512,
    },
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
    ...WITHOUT_AUXILIARY,
  };
  let engine = await AegisEngine.open(directory, options);
  let rpc = null;
  let resp = null;
  const opened = new Set();
  t.after(async () => {
    resp?.close();
    await rpc?.close();
    for (const resource of opened) await resource.close().catch(() => undefined);
    await engine.close().catch(() => undefined);
  });
  const http = await engine.startHTTP({ port: 0 });
  await engine.startRESP({ port: 0 });
  const rpcServer = await engine.startRPC({ port: 0 });
  rpc = new RPCClient({ port: rpcServer.port, poolSize: 3, retries: 0, requestTimeout: 5000 });
  resp = await Cycle17RESPClient.connect(engine.resp.port);
  const base = `http://127.0.0.1:${http.port}`;
  const random = new Mulberry32(SEED);
  const model = new Map();
  let sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c17_reader_rows (id INT PRIMARY KEY, payload TEXT)');
  for (let index = 0; index < 28; index += 1) {
    await sql.execute('INSERT INTO c17_reader_rows (id, payload) VALUES ($1, $2)', [index, `before:${index}`]);
  }
  const initialRows = (await sql.execute('SELECT id, payload FROM c17_reader_rows ORDER BY id')).rows;
  for (let index = 0; index < 24; index += 1) {
    const protocol = ['rpc', 'resp', 'http'][index % 3];
    const key = `c17:network:${String(index).padStart(2, '0')}`;
    const value = Buffer.from([index, 0, 255, random.int(256)]);
    if (protocol === 'rpc') await rpc.put(key, value);
    else if (protocol === 'resp') assert.equal(await resp.call('SET', key, value), 'OK');
    else {
      assert.equal((await jsonRequest(base, 'PUT', `/api/v1/kv/${key}`, {
        valueBase64: value.toString('base64'),
      })).status, 200);
    }
    const stored = await engine.store.get(key);
    model.set(key, stored);
    await engine.btree.put(key, stored);
    await engine.ingest('c17_reader_metric', { protocol }, index * 100, index / 4);
    if (index % 8 === 7) await engine.store.flush();
  }
  await assertStoreAndTree(engine.store, engine.btree, model, 'c17:network:');
  const historical = engine.store.createSnapshot();
  const gateEntered = deferred();
  const releaseGate = deferred();
  const scan = engine.store.scan.bind(engine.store);
  let gateUsed = false;
  engine.store.scan = (...args) => {
    const iterator = scan(...args);
    if (gateUsed) return iterator;
    return (async function* gatedScan() {
      let emitted = 0;
      for await (const entry of iterator) {
        yield entry;
        emitted += 1;
        if (!gateUsed && emitted === 3) {
          gateUsed = true;
          gateEntered.resolve();
          await releaseGate.promise;
        }
      }
    }());
  };

  const pausedRequest = jsonRequest(base, 'POST', '/api/v1/sql', {
    query: 'SELECT id, payload FROM c17_reader_rows ORDER BY id',
  });
  await gateEntered.promise;
  engine.store.scan = scan;
  await sql.execute('UPDATE c17_reader_rows SET payload = $1 WHERE id = $2', ['after:update', 4]);
  await sql.execute('DELETE FROM c17_reader_rows WHERE id = $1', [5]);
  await sql.execute('INSERT INTO c17_reader_rows (id, payload) VALUES ($1, $2)', [99, 'after:insert']);
  const additions = [
    { protocol: 'rpc', key: 'c17:network:after:rpc', value: Buffer.from([1, 0, 255, 17]) },
    { protocol: 'resp', key: 'c17:network:after:resp', value: Buffer.from([2, 0, 255, 17]) },
    { protocol: 'http', key: 'c17:network:after:http', value: Buffer.from([3, 0, 255, 17]) },
  ];
  for (const addition of additions) {
    if (addition.protocol === 'rpc') await rpc.put(addition.key, addition.value);
    else if (addition.protocol === 'resp') assert.equal(await resp.call('SET', addition.key, addition.value), 'OK');
    else {
      assert.equal((await jsonRequest(base, 'PUT', `/api/v1/kv/${addition.key}`, {
        valueBase64: addition.value.toString('base64'),
      })).status, 200);
    }
    const stored = await engine.store.get(addition.key);
    model.set(addition.key, stored);
    await engine.btree.put(addition.key, stored);
    assert.equal(await engine.store.get(addition.key, { snapshot: historical }), null);
  }
  assert.equal((await jsonRequest(base, 'POST', '/api/v1/tsdb/ingest', {
    metric: 'c17_reader_metric', labels: { protocol: 'http' }, timestamp: 2400, value: 99.5,
  })).status, 201);
  const expectedRows = (await sql.execute('SELECT id, payload FROM c17_reader_rows ORDER BY id')).rows;
  const expectedTSDB = flattenSeries(engine.tsdb.query([], 0, 5000));
  const expectedCDC = engine.cdc.read();
  const keys = [...model.keys()];
  const readers = Array.from({ length: 72 }, (_, index) => {
    const key = keys[(index * 11) % keys.length];
    return Promise.all([engine.store.get(key), engine.btree.get(key)]).then(([stored, tree]) => {
      assert.deepEqual(stored, model.get(key));
      assert.deepEqual(tree, model.get(key));
    });
  });
  const [backup] = await Promise.all([
    createFullBackup(engine.store, engine.tsdb, join(root, 'full')),
    engine.store.compact({ full: true }),
    engine.tsdb.compact(),
    ...readers,
  ]);
  assert.equal((await verifyBackup(backup.directory)).valid, true);
  releaseGate.resolve();
  const paused = await pausedRequest;
  assert.equal(paused.status, 200);
  assert.deepEqual(paused.body.rows, initialRows);
  assert.deepEqual((await jsonRequest(base, 'POST', '/api/v1/sql', {
    query: 'SELECT id, payload FROM c17_reader_rows ORDER BY id',
  })).body.rows, expectedRows);
  await assertStoreAndTree(engine.store, engine.btree, model, 'c17:network:');
  engine.store.releaseSnapshot(historical);

  const restoredPaths = await restoreBackup(backup.directory, join(root, 'restored'));
  const restoredStore = await LSMStore.open(restoredPaths.lsmDir, QUIET_LSM);
  const restoredDb = await TSDB.open(restoredPaths.tsdbDir, QUIET_TSDB);
  opened.add(restoredStore);
  opened.add(restoredDb);
  assert.deepEqual((await new QueryExecutor(restoredStore)
    .execute('SELECT id, payload FROM c17_reader_rows ORDER BY id')).rows, expectedRows);
  assert.deepEqual(flattenSeries(restoredDb.query([], 0, 5000)), expectedTSDB);
  assert.deepEqual(await new PromQLExecutor(restoredDb, { lookbackMs: 100_000 })
    .executeInstant('sum(c17_reader_metric)', { time: 2400 }),
  await new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 })
    .executeInstant('sum(c17_reader_metric)', { time: 2400 }));

  await rpc.close();
  rpc = null;
  resp.close();
  resp = null;
  await engine.close();
  engine = await AegisEngine.open(directory, options);
  sql = new QueryExecutor(engine.store, { batchSize: 3 });
  assert.deepEqual((await sql.execute('SELECT id, payload FROM c17_reader_rows ORDER BY id')).rows, expectedRows);
  await assertStoreAndTree(engine.store, engine.btree, model, 'c17:network:');
  assert.deepEqual(flattenSeries(engine.tsdb.query([], 0, 5000)), expectedTSDB);
  assert.deepEqual(engine.cdc.read(), expectedCDC);
  assert.ok(engine.store.blockCache.stats.evictions > 0);
  assert.ok(engine.store.stats().wal.fileNumber > 1);
  assert.ok(engine.btree.stats().bufferPool.size <= 1);
  await assertNoStaging(root);
});

test('Raft CDC application closed before acknowledgement replays exactly once into restored replicas', { timeout: 120000 }, async (t) => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 5,
    dropRate: 0.025,
    duplicateRate: 0.17,
    reorderProbability: 0.41,
    electionTimeoutMs: [30, 68],
    heartbeatIntervalMs: 7,
    snapshotThreshold: 2,
    maxEntriesPerAppend: 1,
  });
  let leader = simulator.waitForLeader({ timeoutMs: 5000 });
  for (let index = 0; index < 26; index += 1) {
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
    if (index % 7 === 0) {
      const follower = simulator.nodeIds.find((id) => id !== leader.id && simulator.running.has(id));
      simulator.crashNode(follower);
      simulator.scheduleRestart(follower, 29 + index);
    }
    if (index % 8 === 5) {
      const isolated = simulator.nodeIds.find((id) => id !== leader.id && simulator.running.has(id));
      simulator.isolate(isolated);
      simulator.schedule(simulator.time + 43, 'heal');
    }
    const key = `c17:raft:${index % 8}`;
    const current = simulator.stateMachines.get(leader.id).get(key);
    const type = index % 10 === 9 ? 'delete' : index % 7 === 6 ? 'cas' : 'put';
    const operation = simulator.propose(leader.id, {
      clientId: `c17:client:${index % 4}`, type, key,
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
    clientId: 'c17:final', type: 'put', key: 'c17:raft:final', arg: { seed: SEED },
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

  const root = await temporaryDirectory(t, 'close-before-ack');
  let source = await AegisEngine.open(join(root, 'source'), {
    lsm: { ...QUIET_LSM, writeBufferSize: 600, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB, cdc: true, ...WITHOUT_AUXILIARY,
  });
  let replica = await LSMStore.open(join(root, 'replica-lsm'), {
    ...QUIET_LSM, writeBufferSize: 550, maxWalSize: 1100, l0FileTrigger: 2,
    blockSize: 256, blockCacheSize: 512,
  });
  let tree = await BPlusTree.open(join(root, 'replica-tree.agb'), { bufferCapacity: 1 });
  let replicaDb = await TSDB.open(join(root, 'replica-tsdb'), QUIET_TSDB);
  const opened = new Set();
  t.after(async () => {
    for (const resource of opened) await resource.close().catch(() => undefined);
    await replicaDb.close().catch(() => undefined);
    await tree.close().catch(() => undefined);
    await replica.close().catch(() => undefined);
    await source.close().catch(() => undefined);
  });
  await source.writeBatch(Object.entries(replicated).map(([key, value]) => ({
    type: 'put', key, value: JSON.stringify(value),
  })), { transactionId: 'c17:raft-materialization' });
  const events = source.cdc.read().filter((event) => event.transactionId === 'c17:raft-materialization');
  assert.equal(events.length, Object.keys(replicated).length);
  const expected = new Map(Object.entries(replicated).map(([key, value]) => [
    `c17:replica:${key}`, Buffer.from(JSON.stringify(value)),
  ]));
  const attempts = new Map();
  const midpoint = Math.floor(events.length / 2);
  let closeBeforeAck = true;
  const apply = async (event) => {
    const key = `c17:replica:${event.key}`;
    const value = event.metadata.valueEncoding === 'base64'
      ? Buffer.from(event.value, 'base64') : Buffer.from(event.value);
    await replica.put(key, value);
    await tree.put(key, value);
    await replicaDb.ingest('c17_replicated_events', { source: 'raft' }, event.lsn * 100, event.metadata.batchIndex);
    attempts.set(event.lsn, (attempts.get(event.lsn) ?? 0) + 1);
    if (closeBeforeAck && event.metadata.batchIndex === midpoint) {
      closeBeforeAck = false;
      await source.close();
    }
  };
  await assert.rejects(source.cdc.consume('c17:replica', apply, { limit: events.length }), /CDCLog is closed/u);
  assert.equal(closeBeforeAck, false);
  const ambiguous = events[midpoint];
  assert.ok(source.cdc.offset('c17:replica') < ambiguous.lsn);
  assert.deepEqual(await replica.get(`c17:replica:${ambiguous.key}`), expected.get(`c17:replica:${ambiguous.key}`));
  assert.deepEqual(await tree.get(`c17:replica:${ambiguous.key}`), expected.get(`c17:replica:${ambiguous.key}`));

  source = await AegisEngine.open(join(root, 'source'), {
    lsm: QUIET_LSM, tsdb: QUIET_TSDB, cdc: true, ...WITHOUT_AUXILIARY,
  });
  while (await source.cdc.consume('c17:replica', apply, { limit: 2 }) > 0) {
  }
  assert.equal(attempts.get(ambiguous.lsn), 2);
  assert.equal(source.cdc.offset('c17:replica'), source.cdc.lastLSN);
  await assertStoreAndTree(replica, tree, expected, 'c17:replica:');
  assert.equal(replicaDb.query([], 0, 100_000).reduce((sum, series) => sum + series.samples.length, 0), events.length);
  const expectedReplicaSeries = flattenSeries(replicaDb.query([], 0, 100_000));
  const readers = Array.from({ length: 60 }, (_, index) => {
    const key = [...expected.keys()][index % expected.size];
    return Promise.all([replica.get(key), tree.get(key)]).then(([stored, btree]) => {
      assert.deepEqual(stored, expected.get(key));
      assert.deepEqual(btree, expected.get(key));
    });
  });
  const [backup] = await Promise.all([
    createFullBackup(replica, replicaDb, join(root, 'replica-backup')),
    replica.compact({ full: true }),
    replicaDb.compact(),
    ...readers,
  ]);
  assert.equal((await verifyBackup(backup.directory)).valid, true);
  const restoredPaths = await restoreBackup(backup.directory, join(root, 'restored-replica'));
  const restoredStore = await LSMStore.open(restoredPaths.lsmDir, QUIET_LSM);
  const restoredDb = await TSDB.open(restoredPaths.tsdbDir, QUIET_TSDB);
  opened.add(restoredStore);
  opened.add(restoredDb);
  assert.deepEqual(await collect(restoredStore.scan(undefined, undefined, { prefix: 'c17:replica:' })),
    sortedModel(expected, 'c17:replica:'));
  assert.deepEqual(flattenSeries(restoredDb.query([], 0, 100_000)), expectedReplicaSeries);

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
  assert.equal(await source.cdc.consume('c17:replica', apply), 0);
  assert.equal(source.cdc.offset('c17:replica'), source.cdc.lastLSN);
  await assertStoreAndTree(replica, tree, expected, 'c17:replica:');
  assert.deepEqual(flattenSeries(replicaDb.query([], 0, 100_000)), expectedReplicaSeries);
  for (const [key, value] of Object.entries(replicated)) {
    assert.deepEqual(JSON.parse((await replica.get(`c17:replica:${key}`)).toString()), value);
  }
  assert.ok(tree.stats().bufferPool.size <= 1);
  await assertNoStaging(root);
});
