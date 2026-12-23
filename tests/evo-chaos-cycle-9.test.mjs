import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { BPlusTree } from '../src/btree/btree.mjs';
import { CDCLog } from '../src/cdc/cdc-log.mjs';
import { ColumnFileReader } from '../src/columnar/column-file.mjs';
import { AegisEngine } from '../src/engine/aegis-engine.mjs';
import { RTree } from '../src/geo/rtree.mjs';
import { GraphStore } from '../src/graph/graph-store.mjs';
import {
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

const SEED = 203473;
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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c9-${name}-`));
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

/** @param {Map<string, Buffer>} model */
function cloneModel(model) {
  return new Map([...model].map(([key, value]) => [key, Buffer.from(value)]));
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

class Cycle9RESPClient {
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
        waiter.reject(new Error('Cycle 9 RESP socket closed'));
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
    return new Cycle9RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 9 RESP reply'));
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
      waiter.reject(new Error('Cycle 9 RESP client closed'));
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

test('seed 203473 protocol batches preserve transaction metadata through snapshots SQL PromQL and reopen', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'protocol-metadata');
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
  resp = await Cycle9RESPClient.connect(engine.resp.port);
  const base = `http://127.0.0.1:${http.port}`;
  const random = freshRandom();
  const model = new Map();

  const localBatch = [
    { type: 'put', key: 'c9:protocol:local:a', value: Buffer.from([0, 255, random.int(256)]) },
    { type: 'put', key: 'c9:protocol:local:b', value: Buffer.from([255, 0, random.int(256)]) },
  ];
  const localSequence = await engine.writeBatch(localBatch, { transactionId: 'c9:tx:string' });
  for (const operation of localBatch) {
    model.set(operation.key, operation.value);
    await engine.btree.put(operation.key, operation.value);
  }
  await engine.writeBatch([
    { type: 'delete', key: 'c9:protocol:local:a' },
    { type: 'put', key: 'c9:protocol:local:c', value: Buffer.from('integer-transaction') },
  ], { transactionId: 9_007 });
  model.delete('c9:protocol:local:a');
  model.set('c9:protocol:local:c', Buffer.from('integer-transaction'));
  await engine.btree.delete('c9:protocol:local:a');
  await engine.btree.put('c9:protocol:local:c', Buffer.from('integer-transaction'));

  const rpcBatch = Array.from({ length: 5 }, (_, index) => ({
    type: index === 3 ? 'delete' : 'put',
    key: `c9:protocol:rpc:${index}`,
    value: Buffer.from([index, 0, 255, random.int(256)]),
  }));
  await rpc.batch(rpcBatch);
  for (const operation of rpcBatch) {
    if (operation.type === 'delete') {
      model.delete(operation.key);
      await engine.btree.delete(operation.key);
    } else {
      model.set(operation.key, operation.value);
      await engine.btree.put(operation.key, operation.value);
    }
  }
  const httpValue = Buffer.from([13, 10, 0, 255, random.int(256)]);
  assert.equal((await jsonRequest(base, 'PUT', '/api/v1/kv/c9:protocol:http', {
    valueBase64: httpValue.toString('base64'),
  })).status, 200);
  model.set('c9:protocol:http', httpValue);
  await engine.btree.put('c9:protocol:http', httpValue);
  assert.equal(await resp.call('MSET', 'c9:protocol:resp:a', Buffer.alloc(0),
    'c9:protocol:resp:b', Buffer.from([0, 13, 10, 255])), 'OK');
  assert.deepEqual(await resp.call('MGET', 'c9:protocol:resp:a', 'c9:protocol:resp:b'),
    [Buffer.alloc(0), Buffer.from([0, 13, 10, 255])]);
  for (const key of ['c9:protocol:resp:a', 'c9:protocol:resp:b']) {
    const stored = await engine.store.get(key);
    model.set(key, stored);
    await engine.btree.put(key, stored);
  }

  const localEvents = engine.cdc.read().filter((event) => String(event.key).startsWith('c9:protocol:local:'));
  assert.equal(localEvents.length, 4);
  assert.ok(localEvents.slice(0, 2).every((event) => event.transactionId === 'c9:tx:string'
    && event.metadata.sequence === localSequence));
  assert.ok(localEvents.slice(2).every((event) => event.transactionId === 9_007));

  const historical = engine.store.createSnapshot();
  const historicalModel = cloneModel(model);
  t.after(() => {
    if (!historical.released && !engine.store.closed) engine.store.releaseSnapshot(historical);
  });
  for (let index = 0; index < 14; index += 1) {
    const key = `c9:protocol:shadow:${index % 4}`;
    const value = Buffer.from(`shadow:${index}:${SEED}`);
    await rpc.put(key, value);
    model.set(key, value);
    await engine.btree.put(key, value);
  }
  for (let round = 0; round < 7; round += 1) {
    const readers = Array.from({ length: 48 }, (_, reader) => {
      const key = [...model.keys()][(reader * 11 + round * 7) % model.size];
      return Promise.all([engine.store.get(key), engine.btree.get(key)]).then(([stored, tree]) => {
        assert.deepEqual(stored, model.get(key));
        assert.deepEqual(tree, model.get(key));
      });
    });
    await Promise.all([engine.store.compact({ full: round % 3 === 0 }), ...readers]);
    assert.ok(engine.btree.stats().bufferPool.size <= 1);
  }
  for (const [key, value] of historicalModel) {
    assert.deepEqual(await engine.store.get(key, { snapshot: historical }), value);
  }
  engine.store.releaseSnapshot(historical);
  assert.deepEqual(await collect(engine.store.scan(undefined, undefined, { prefix: 'c9:protocol:' })), sortedModel(model));

  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c9_protocol_audit (id INT PRIMARY KEY, source TEXT)');
  await sql.execute('INSERT INTO c9_protocol_audit (id, source) VALUES ($1, $2)', [1, 'local']);
  await sql.execute('INSERT INTO c9_protocol_audit (id, source) VALUES ($1, $2)', [2, 'network']);
  const latestSamples = new Map();
  for (let index = 0; index < 16; index += 1) {
    const value = index / 8;
    latestSamples.set(index % 2, value);
    await engine.ingest('c9_protocol_metric', { host: `host:${index % 2}` }, index * 100, value);
  }
  const expectedLatestSum = [...latestSamples.values()].reduce((sum, value) => sum + value, 0);
  const promql = new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 });
  assert.equal(Number((await promql.executeInstant('sum(c9_protocol_metric)', { time: 1500 })).result[0].value[1]), expectedLatestSum);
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
  assert.deepEqual(await collect(engine.store.scan(undefined, undefined, { prefix: 'c9:protocol:' })), sortedModel(model));
  for (const [key, value] of model) assert.deepEqual(await engine.btree.get(key), value);
  assert.equal(engine.cdc.size, cdcSize);
  const reopenedEvents = engine.cdc.read().filter((event) => String(event.key).startsWith('c9:protocol:local:'));
  assert.deepEqual(reopenedEvents.map((event) => event.transactionId), [
    'c9:tx:string', 'c9:tx:string', 9_007, 9_007,
  ]);
  assert.equal((await new QueryExecutor(engine.store).execute('SELECT count(id) n FROM c9_protocol_audit')).rows[0].n, 2);
  assert.equal(Number((await new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 })
    .executeInstant('sum(c9_protocol_metric)', { time: 1500 })).result[0].value[1]), expectedLatestSum);
});

test('failed CDC offset persistence rolls back memory and permits exact idempotent replica replay', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'cdc-offset-atomicity');
  const cdcPath = join(directory, 'changes.jsonl');
  let log = new CDCLog({ filePath: cdcPath, syncOnWrite: true });
  let store = await LSMStore.open(join(directory, 'replica-lsm'), {
    ...QUIET_LSM, writeBufferSize: 300, l0FileTrigger: 2,
  });
  let tree = await BPlusTree.open(join(directory, 'replica-tree.agb'), { bufferCapacity: 1 });
  t.after(async () => {
    log.close();
    await tree.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const model = new Map();
  const replicaModel = new Map();
  const keyFor = (key) => `c9:replica:${key}`;
  for (let operation = 0; operation < 84; operation += 1) {
    const key = `key:${operation % 13}`;
    if (operation % 11 === 10) {
      log.delete(key, { timestamp: operation });
      model.delete(key);
    } else {
      const value = { operation, payload: `value:${operation}`, nested: { binary: [0, 255, operation % 256] } };
      log.put(key, value, { timestamp: operation });
      model.set(key, value);
    }
  }
  const apply = async (event) => {
    const storageKey = keyFor(event.key);
    if (event.type === 'DELETE') {
      await Promise.all([store.delete(storageKey), tree.delete(storageKey)]);
      replicaModel.delete(storageKey);
    } else {
      const value = Buffer.from(JSON.stringify(event.value));
      await Promise.all([store.put(storageKey, value), tree.put(storageKey, value)]);
      replicaModel.set(storageKey, value);
    }
  };

  const writeOffsets = log._writeOffsets;
  let failures = 0;
  log._writeOffsets = function injectOffsetFailure() {
    failures += 1;
    if (failures === 1) throw new Error('Cycle 9 injected consumer offset persistence failure');
    return writeOffsets.call(this);
  };
  await assert.rejects(log.consume('c9:consumer', apply, { limit: 9 }),
    /Cycle 9 injected consumer offset persistence failure/u);
  assert.equal(log.offset('c9:consumer'), 0, 'a rejected offset commit must not advance in memory');
  let observer = new CDCLog(cdcPath);
  assert.equal(observer.offset('c9:consumer'), 0);
  observer.close();
  while (await log.consume('c9:consumer', apply, { limit: 7 }) > 0) {
  }
  assert.equal(log.offset('c9:consumer'), log.lastLSN);
  const durableOffset = log.offset('c9:consumer');

  log._writeOffsets = function injectResetFailure() {
    throw new Error('Cycle 9 injected consumer reset persistence failure');
  };
  assert.throws(() => log.resetConsumer('c9:consumer', 1),
    /Cycle 9 injected consumer reset persistence failure/u);
  assert.equal(log.offset('c9:consumer'), durableOffset, 'a rejected reset must retain the previous offset');
  observer = new CDCLog(cdcPath);
  assert.equal(observer.offset('c9:consumer'), durableOffset);
  observer.close();
  log._writeOffsets = writeOffsets;

  const rewindTo = log.entries[Math.floor(log.entries.length / 2)].lsn;
  log.resetConsumer('c9:consumer', rewindTo);
  let replayRound = 0;
  while (true) {
    const consumed = await log.consume('c9:consumer', apply, { limit: 5 });
    const readers = [];
    for (let reader = 0; reader < 16; reader += 1) {
      const storageKey = keyFor([...model.keys()][reader % model.size]);
      const expected = replicaModel.get(storageKey) ?? null;
      readers.push(Promise.all([store.get(storageKey), tree.get(storageKey)]).then(([stored, btree]) => {
        assert.deepEqual(stored, expected);
        assert.deepEqual(btree, expected);
      }));
    }
    const maintenance = replayRound % 3 === 0 ? store.compact({ full: replayRound % 6 === 0 }) : Promise.resolve();
    await Promise.all([maintenance, ...readers]);
    replayRound += 1;
    if (consumed === 0) break;
  }
  assert.ok(tree.stats().bufferPool.size <= 1);
  const expectedReplica = new Map([...model].map(([key, value]) => [keyFor(key), Buffer.from(JSON.stringify(value))]));
  assert.deepEqual(replicaModel, expectedReplica);
  assert.deepEqual(await collect(store.scan()), sortedModel(expectedReplica));
  assert.deepEqual(await collect(tree.scan()), sortedModel(expectedReplica));

  log.close();
  await Promise.all([store.close(), tree.close()]);
  log = new CDCLog({ filePath: cdcPath, syncOnWrite: true });
  store = await LSMStore.open(join(directory, 'replica-lsm'), QUIET_LSM);
  tree = await BPlusTree.open(join(directory, 'replica-tree.agb'), { bufferCapacity: 1 });
  assert.equal(log.offset('c9:consumer'), log.lastLSN);
  assert.equal(await log.consume('c9:consumer', apply), 0);
  assert.deepEqual(await collect(store.scan()), sortedModel(expectedReplica));
  assert.deepEqual(await collect(tree.scan()), sortedModel(expectedReplica));
  assert.equal((await fs.readdir(directory)).some((name) => name.endsWith('.tmp')), false);
});

test('full and incremental backups freeze exact points while queued writes compaction and readers continue', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'live-backup-barriers');
  const storeDirectory = join(directory, 'source-lsm');
  const tsdbDirectory = join(directory, 'source-tsdb');
  let store = await LSMStore.open(storeDirectory, {
    ...QUIET_LSM, writeBufferSize: 320, maxWalSize: 700, l0FileTrigger: 2,
  });
  let db = await TSDB.open(tsdbDirectory, QUIET_TSDB);
  const tree = await BPlusTree.open(join(directory, 'source-tree.agb'), { bufferCapacity: 2 });
  const opened = new Set();
  t.after(async () => {
    for (const resource of opened) await resource.close().catch(() => undefined);
    await tree.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = freshRandom();
  const sql = new QueryExecutor(store, { batchSize: 4 });
  await sql.execute('CREATE TABLE c9_backup_rows (id INT PRIMARY KEY, phase TEXT, value TEXT)');
  const fullModel = new Map();
  for (let index = 0; index < 36; index += 1) {
    const key = `c9:backup:${String(index % 16).padStart(2, '0')}`;
    const value = Buffer.from([index, 0, 255, random.int(256)]);
    await Promise.all([store.put(key, value), tree.put(key, value)]);
    fullModel.set(key, value);
    await sql.execute('INSERT INTO c9_backup_rows (id, phase, value) VALUES ($1, $2, $3)', [index, 'full', `value:${index}`]);
    await db.ingest('c9_backup_metric', { host: `host:${index % 3}` }, index * 100, index / 4);
    if (index % 9 === 8) await db.flush();
  }
  await db.flush();
  const fullSeries = flattenSeries(db.query([], 0, 5000));
  const fullRows = (await sql.execute('SELECT id, phase, value FROM c9_backup_rows ORDER BY id')).rows;
  const historical = store.createSnapshot();
  t.after(() => {
    if (!historical.released && !store.closed) store.releaseSnapshot(historical);
  });

  let checkpointEntered;
  let releaseCheckpoint;
  const entered = new Promise((resolve) => { checkpointEntered = resolve; });
  const gate = new Promise((resolve) => { releaseCheckpoint = resolve; });
  const checkpoint = store.checkpoint;
  store.checkpoint = async function holdCompletedCheckpoint(destination) {
    const result = await checkpoint.call(this, destination);
    checkpointEntered(result);
    await gate;
    return result;
  };
  const fullPromise = createFullBackup(store, db, join(directory, 'full'));
  const captured = await entered;
  const queuedStoreWrite = store.put('c9:backup:queued', Buffer.from('queued-during-full'));
  const queuedTsdbWrite = db.ingest('c9_backup_metric', { host: 'host:queued' }, 3600, 99.5);
  const queuedTreeWrite = tree.put('c9:backup:queued', Buffer.from('queued-during-full'));
  await delay(15);
  releaseCheckpoint();
  const full = await fullPromise;
  store.checkpoint = checkpoint;
  await Promise.all([queuedStoreWrite, queuedTsdbWrite, queuedTreeWrite]);
  assert.equal(full.sequence, captured.sequence);
  assert.equal((await verifyBackup(full.directory)).valid, true);
  for (const [key, value] of fullModel) assert.deepEqual(await store.get(key, { snapshot: historical }), value);
  assert.equal(await store.get('c9:backup:queued', { snapshot: historical }), null);
  store.releaseSnapshot(historical);

  const finalModel = cloneModel(fullModel);
  finalModel.set('c9:backup:queued', Buffer.from('queued-during-full'));
  await sql.execute('INSERT INTO c9_backup_rows (id, phase, value) VALUES ($1, $2, $3)', [36, 'queued', 'after-full']);
  for (let index = 37; index < 78; index += 1) {
    const key = `c9:backup:${String(index % 16).padStart(2, '0')}`;
    if (index % 7 === 0) {
      await Promise.all([store.delete(key), tree.delete(key)]);
      finalModel.delete(key);
    } else {
      const value = Buffer.from(`incremental:${index}:${random.int(1000)}`);
      await Promise.all([store.put(key, value), tree.put(key, value)]);
      finalModel.set(key, value);
    }
    await sql.execute('INSERT INTO c9_backup_rows (id, phase, value) VALUES ($1, $2, $3)', [index, 'incremental', `value:${index}`]);
    await db.ingest('c9_backup_metric', { host: `host:${index % 3}` }, index * 100, -index / 5);
  }
  await db.flush();
  const finalSeries = flattenSeries(db.query([], 0, 9000));
  const readers = Array.from({ length: 72 }, (_, index) => {
    const key = [...finalModel.keys()][index % finalModel.size];
    return Promise.all([store.get(key), tree.get(key)]).then(([stored, btree]) => {
      assert.deepEqual(stored, finalModel.get(key));
      assert.deepEqual(btree, finalModel.get(key));
    });
  });
  const compaction = Promise.all([store.compact({ full: true }), db.compact()]);
  const incrementalPromise = createIncrementalBackup(store, db, full.directory, join(directory, 'incremental'));
  const [, incremental] = await Promise.all([compaction, incrementalPromise, ...readers]);
  assert.equal((await verifyBackup(incremental.directory)).valid, true);
  assert.deepEqual(await collect(store.scan(undefined, undefined, { prefix: 'c9:backup:' })), sortedModel(finalModel));

  const fullRestore = await restoreBackup(full.directory, join(directory, 'restored-full'));
  const fullStore = await LSMStore.open(fullRestore.lsmDir, QUIET_LSM);
  const fullDb = await TSDB.open(fullRestore.tsdbDir, QUIET_TSDB);
  opened.add(fullStore);
  opened.add(fullDb);
  assert.deepEqual(await collect(fullStore.scan(undefined, undefined, { prefix: 'c9:backup:' })), sortedModel(fullModel));
  assert.equal(await fullStore.get('c9:backup:queued'), null);
  assert.deepEqual(flattenSeries(fullDb.query([], 0, 9000)), fullSeries);
  assert.deepEqual((await new QueryExecutor(fullStore).execute('SELECT id, phase, value FROM c9_backup_rows ORDER BY id')).rows, fullRows);

  const finalRestore = await restoreBackup(incremental.directory, join(directory, 'restored-incremental'));
  const finalStore = await LSMStore.open(finalRestore.lsmDir, QUIET_LSM);
  const finalDb = await TSDB.open(finalRestore.tsdbDir, QUIET_TSDB);
  opened.add(finalStore);
  opened.add(finalDb);
  assert.deepEqual(await collect(finalStore.scan(undefined, undefined, { prefix: 'c9:backup:' })), sortedModel(finalModel));
  assert.deepEqual(flattenSeries(finalDb.query([], 0, 9000)), finalSeries);
  assert.equal((await new QueryExecutor(finalStore).execute('SELECT count(id) n FROM c9_backup_rows')).rows[0].n, 78);
  const latestBySeries = new Map();
  for (const series of finalSeries) {
    const latest = series.samples.filter(([timestamp]) => timestamp <= 7700).at(-1);
    if (latest !== undefined) latestBySeries.set(JSON.stringify(series.labels), latest[1]);
  }
  const expectedPromql = [...latestBySeries.values()].reduce((sum, value) => sum + value, 0);
  assert.equal(Number((await new PromQLExecutor(finalDb, { lookbackMs: 100_000 })
    .executeInstant('sum(c9_backup_metric)', { time: 7700 })).result[0].value[1]), expectedPromql);
  await finalStore.put('c9:backup:restore-only', 'independent');
  assert.equal(await store.get('c9:backup:restore-only'), null);

  await Promise.all([store.close(), db.close(), tree.close()]);
  store = await LSMStore.open(storeDirectory, QUIET_LSM);
  db = await TSDB.open(tsdbDirectory, QUIET_TSDB);
  assert.deepEqual(await collect(store.scan(undefined, undefined, { prefix: 'c9:backup:' })), sortedModel(finalModel));
  assert.deepEqual(flattenSeries(db.query([], 0, 9000)), finalSeries);
  assert.equal((await fs.readdir(directory)).some((name) => name.includes('.backup-tmp')), false);
});

test('asymmetric Raft faults materialize only linearizable committed state into SQL and compacted LSM', { timeout: 120000 }, async (t) => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 5,
    dropRate: 0.025,
    duplicateRate: 0.14,
    reorderProbability: 0.45,
    electionTimeoutMs: [32, 72],
    heartbeatIntervalMs: 8,
    snapshotThreshold: 2,
    maxEntriesPerAppend: 1,
  });
  let leader = simulator.waitForLeader({ timeoutMs: 4000 });
  for (let index = 0; index < 36; index += 1) {
    simulator.healAll();
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
    const followers = simulator.nodeIds.filter((id) => id !== leader.id);
    simulator.dropLink(leader.id, followers[index % followers.length]);
    if (index === 15) {
      simulator.healAll();
      simulator.crashNode(leader.id);
      simulator.scheduleRestart(leader.id, 45);
      leader = simulator.waitForLeader({ timeoutMs: 6000 });
    }
    const key = `c9:raft:${index % 10}`;
    const type = index % 11 === 10 ? 'get' : index % 9 === 8 ? 'delete' : index % 13 === 12 ? 'cas' : 'put';
    const current = simulator.stateMachines.get(leader.id).get(key);
    const arg = type === 'put' ? { index, payload: `value:${index}:${SEED}` }
      : type === 'cas' ? { expected: current ?? null, value: { index, payload: `cas:${index}` } } : undefined;
    const operation = simulator.propose(leader.id, {
      clientId: `c9-asymmetric-client:${index % 5}`, type, key, arg,
    });
    assert.equal(simulator.waitForCommit(operation, { timeoutMs: 6000 }).ok, true, `operation ${index}`);
    simulator.healAll();
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
  }
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const final = simulator.propose(leader.id, {
    clientId: 'c9-asymmetric-final', type: 'put', key: 'c9:raft:final', arg: SEED,
  });
  assert.equal(simulator.waitForCommit(final, { timeoutMs: 6000 }).ok, true);
  waitForAllApplied(simulator, simulator.nodes.get(leader.id).commitIndex);
  assert.deepEqual(simulator.verifySafety(), {
    ok: true, electionSafety: true, logMatching: true, stateMachineSafety: true, leaderCompleteness: true,
  });
  assert.equal(checkLinearizability(simulator.history).ok, true);
  assert.ok(simulator.network.stats.dropped > 0);
  assert.ok(simulator.network.stats.duplicated > 0);
  assert.ok(simulator.network.stats.reordered > 0);
  assert.ok([...simulator.persistedStates.values()].some((state) => state.snapshot !== null));
  const replicated = simulator.stateMachines.get(leader.id).getState();
  for (const id of simulator.nodeIds) assert.deepEqual(simulator.stateMachines.get(id).getState(), replicated);

  const directory = await temporaryDirectory(t, 'asymmetric-materialization');
  let store = await LSMStore.open(join(directory, 'lsm'), {
    ...QUIET_LSM, writeBufferSize: 300, l0FileTrigger: 2,
  });
  t.after(() => store.close().catch(() => undefined));
  await store.writeBatch(Object.entries(replicated).map(([key, value]) => ({
    type: 'put', key, value: JSON.stringify(value),
  })));
  const sql = new QueryExecutor(store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c9_raft_state (state_key TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  for (const [key, value] of Object.entries(replicated)) {
    await sql.execute('INSERT INTO c9_raft_state (state_key, payload) VALUES ($1, $2)', [key, JSON.stringify(value)]);
  }
  const expectedRows = Object.entries(replicated).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({ state_key: key, payload: JSON.stringify(value) }));
  assert.deepEqual((await sql.execute('SELECT state_key, payload FROM c9_raft_state ORDER BY state_key')).rows, expectedRows);
  await store.compact({ full: true });
  await store.close();
  store = await LSMStore.open(join(directory, 'lsm'), QUIET_LSM);
  assert.deepEqual((await new QueryExecutor(store).execute('SELECT state_key, payload FROM c9_raft_state ORDER BY state_key')).rows, expectedRows);
  for (const [key, value] of Object.entries(replicated)) {
    assert.deepEqual(JSON.parse((await store.get(key)).toString()), value);
  }
});

/** @param {string|number} left @param {string|number} right */
function compareIds(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left !== typeof right) return typeof left === 'number' ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** @param {Array<{ id: string, score: number }>} text @param {Array<{ id: string, distance: number }>} vector */
function naiveFusion(text, vector) {
  const fused = new Map();
  const add = (entry, source, rank) => {
    const current = fused.get(entry.id) ?? { id: entry.id, score: 0, textRank: null, vectorRank: null };
    current.score += (source === 'text' ? 3 : 1) / (13 + rank);
    current[`${source}Rank`] = rank;
    fused.set(entry.id, current);
  };
  [...text].sort((left, right) => right.score - left.score || compareIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'text', index + 1));
  [...vector].sort((left, right) => left.distance - right.distance || compareIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'vector', index + 1));
  return [...fused.values()].sort((left, right) => right.score - left.score || compareIds(left.id, right.id));
}

test('partial secondary-index application rebuilds from canonical LSM into differential hybrid checkpoints', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'hybrid-reconstruction');
  const sourceDirectory = join(directory, 'source');
  let engine = await AegisEngine.open(sourceDirectory, {
    lsm: { ...QUIET_LSM, writeBufferSize: 420, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB,
    cdc: true,
    search: { stem: false, stopwords: false },
    vectors: { dimension: 3, metric: 'euclidean', M: 6, efConstruction: 70, efSearch: 512, seed: SEED },
    rtree: { maxEntries: 4, minEntries: 2 },
  });
  let checkpointEngine = null;
  t.after(async () => {
    await checkpointEngine?.close().catch(() => undefined);
    await engine.close().catch(() => undefined);
  });
  assert.ok(engine.search instanceof BM25Index);
  assert.ok(engine.vectors instanceof HNSWIndex);
  assert.ok(engine.graph instanceof GraphStore);
  assert.ok(engine.rtree instanceof RTree);
  const random = freshRandom();
  const documents = new Map();
  const root = 'c9:hybrid:root';
  for (let index = 0; index < 64; index += 1) {
    const id = `c9:hybrid:${String(index).padStart(2, '0')}`;
    const document = {
      text: index % 17 === 0 ? `unique token${index}` : `shared token${index % 8}`,
      vector: [index / 16 + random.next(), index % 7 - 3, random.next() * 2 - 1],
      active: index % 5 !== 0,
      group: index % 4,
      bbox: [index - 24, index % 9 - 4, index - 23, index % 9 - 3],
    };
    documents.set(id, document);
    await engine.store.put(id, JSON.stringify(document));
  }
  for (let index = 0; index < 64; index += 13) {
    const id = `c9:hybrid:${String(index).padStart(2, '0')}`;
    await engine.store.delete(id);
    documents.delete(id);
  }

  engine.graph.addVertex(root, 'Root', { seed: SEED });
  let injected = false;
  try {
    for (const [id, document] of documents) {
      engine.search.addDocument(id, document.text, { active: document.active, group: document.group });
      engine.vectors.upsert(id, document.vector, { active: document.active, group: document.group });
      if (!injected && id === 'c9:hybrid:17') {
        injected = true;
        throw new Error('Cycle 9 injected partial secondary-index application');
      }
      engine.graph.addVertex(id, 'Document', { active: document.active, group: document.group });
      engine.graph.addEdge(`c9:edge:${id}`, root, id, 'LINK');
      engine.rtree.insert(document.bbox, { id, active: document.active, group: document.group });
    }
  } catch (error) {
    assert.match(error.message, /Cycle 9 injected partial secondary-index application/u);
  }
  assert.equal(injected, true);
  assert.equal(engine.graph.hasVertex('c9:hybrid:17'), false);
  assert.ok(engine.search.hasDocument('c9:hybrid:17'));

  engine.search = new BM25Index({ stem: false, stopwords: false });
  engine.bm25 = engine.search;
  engine.vectors.clear();
  engine.graph.clear();
  engine.rtree.clear();
  engine.graph.addVertex(root, 'Root', { seed: SEED });
  for (const [key, value] of await collect(engine.store.scan(undefined, undefined, { prefix: 'c9:hybrid:' }))) {
    const id = String(key);
    if (id === root) continue;
    const document = JSON.parse(value.toString());
    assert.deepEqual(document, documents.get(id));
    const metadata = { active: document.active, group: document.group };
    engine.search.addDocument(id, document.text, metadata);
    engine.vectors.upsert(id, document.vector, metadata);
    engine.graph.addVertex(id, 'Document', metadata);
    engine.graph.addEdge(`c9:edge:${id}`, root, id, 'LINK');
    engine.rtree.insert(document.bbox, { id, ...metadata });
  }

  const eligible = new Set([...documents].filter(([, document]) => document.active
    && document.group !== 2 && document.bbox[0] <= 24 && document.bbox[2] >= -12
    && document.bbox[1] <= 5 && document.bbox[3] >= -5).map(([id]) => id));
  assert.ok(eligible.size >= 6);
  const query = [1.25, -0.5, 0.375];
  const vectorModel = [...documents].filter(([id]) => eligible.has(id)).map(([id, document]) => ({
    id, distance: euclideanDistance(query, Float32Array.from(document.vector)),
  }));
  const exactVectorIds = [...vectorModel].sort((left, right) => left.distance - right.distance || compareIds(left.id, right.id)).map((entry) => entry.id);
  assert.deepEqual(engine.vectors.search(query, {
    k: engine.vectors.size, efSearch: 512, filter: (_metadata, id) => eligible.has(id),
  }).map((entry) => entry.id), exactVectorIds);
  const hybrid = new HybridQuery({
    bm25: engine.search, vector: engine.vectors, geo: engine.rtree, graph: engine.graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 13, weights: { text: 3, vector: 1 },
  });
  const request = {
    text: 'shared', vector: query,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    predicate: (metadata) => metadata.active && metadata.group !== 2,
    geo: { bbox: [-12, -5, 24, 5] },
    graph: { start: root, hops: 1, edgeLabels: ['LINK'] },
  };
  const actual = hybrid.query(request);
  const expected = naiveFusion(engine.search.search('shared', { limit: Number.POSITIVE_INFINITY })
    .filter((entry) => eligible.has(entry.id)), vectorModel);
  assert.deepEqual(actual.results.map((entry) => entry.id), expected.map((entry) => entry.id));
  for (const [index, entry] of actual.results.entries()) {
    assert.ok(Math.abs(entry.score - expected[index].score) <= 1e-12);
    assert.equal(entry.textRank, expected[index].textRank);
    assert.equal(entry.vectorRank, expected[index].vectorRank);
    assert.equal(entry.hops, 1);
  }

  const rows = [...documents].map(([id, document]) => ({
    id, active: document.active, score: document.vector[0], text: document.text, group: document.group,
  })).sort((left, right) => left.id.localeCompare(right.id));
  await engine.writeColumnFile('c9-hybrid.agcf', {
    id: 'string', active: 'bool', score: 'float64', text: 'string', group: 'int32',
  }, rows, { rowGroupSize: 13, pageSize: 4, bloomFilters: true });
  const reader = await engine.openColumnFile('c9-hybrid.agcf');
  assert.ok(reader instanceof ColumnFileReader);
  const sql = new QueryExecutor(engine.store, { batchSize: 4 });
  await sql.execute('CREATE TABLE c9_hybrid_rows (id TEXT PRIMARY KEY, active INT, score DOUBLE, text TEXT)');
  for (const row of rows) {
    await sql.execute('INSERT INTO c9_hybrid_rows (id, active, score, text) VALUES ($1, $2, $3, $4)', [
      row.id, row.active ? 1 : 0, row.score, row.text,
    ]);
  }
  const scans = Array.from({ length: 48 }, (_, index) => reader.scan({
    predicate: { column: 'group', op: '=', value: index % 4 }, columns: ['id', 'text'], offset: 1, limit: 7,
  }).then((selected) => assert.deepEqual(selected, rows.filter((row) => row.group === index % 4)
    .slice(1, 8).map(({ id, text }) => ({ id, text })))));
  await Promise.all([engine.store.compact({ full: true }), ...scans]);
  assert.equal(await reader.verifyChecksum(), true);
  const checkpoint = await engine.checkpoint(join(directory, 'checkpoint'));
  assert.ok(checkpoint.files.includes('columns/c9-hybrid.agcf'));
  assert.equal(reader.closed, false);
  await reader.close();
  await engine.close();

  checkpointEngine = await AegisEngine.open(join(directory, 'checkpoint'), {
    lsm: QUIET_LSM, tsdb: QUIET_TSDB, cdc: true,
  });
  const restoredHybrid = new HybridQuery({
    bm25: checkpointEngine.search, vector: checkpointEngine.vectors,
    geo: checkpointEngine.rtree, graph: checkpointEngine.graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 13, weights: { text: 3, vector: 1 },
  });
  assert.deepEqual(restoredHybrid.query(request).results, actual.results);
  const restoredColumns = await checkpointEngine.openColumnFile('c9-hybrid.agcf');
  assert.deepEqual(await restoredColumns.scan(), rows);
  assert.equal(await restoredColumns.verifyChecksum(), true);
  assert.equal((await new QueryExecutor(checkpointEngine.store).execute('SELECT count(id) n FROM c9_hybrid_rows')).rows[0].n, rows.length);
  assert.ok(checkpointEngine.cdc.read().filter((event) => String(event.key).startsWith('c9:hybrid:')).length >= documents.size);
  await restoredColumns.close();
  assert.equal(checkpointEngine.columns.stats().readers, 0);
});
