import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { BPlusTree } from '../src/btree/btree.mjs';
import { AegisEngine } from '../src/engine/aegis-engine.mjs';
import {
  createFullBackup,
  createIncrementalBackup,
  restoreBackup,
  verifyBackup,
} from '../src/ops/backup.mjs';
import { QueryExecutor } from '../src/query/executor.mjs';
import { HybridQuery, compareDocumentIds } from '../src/query/hybrid-query.mjs';
import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import RaftSimulator, { Mulberry32, checkLinearizability } from '../src/raft/simulator.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import { euclideanDistance } from '../src/vector/distance.mjs';

const SEED = 203958;
const QUIET_LSM = Object.freeze({ backgroundFlush: false, backgroundCompaction: false });
const QUIET_TSDB = Object.freeze({
  syncOnWrite: false,
  maxHeadSamples: 1000,
  blockDurationMs: 100_000,
  outOfOrderWindowMs: 100_000,
  lookbackMs: 100_000,
});

/** @param {import('node:test').TestContext} t @param {string} name */
async function temporaryDirectory(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c14-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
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

class Cycle14RESPClient {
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
        waiter.reject(new Error('Cycle 14 RESP socket closed'));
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
    return new Cycle14RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 14 RESP reply'));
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
      waiter.reject(new Error('Cycle 14 RESP client closed'));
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

/** @param {string} directory */
async function assertNoStaging(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    assert.equal(entry.name.includes('.backup-tmp') || entry.name.includes('.checkpoint-tmp')
      || entry.name.endsWith('.tmp'), false, join(directory, entry.name));
    if (entry.isDirectory()) await assertNoStaging(join(directory, entry.name));
  }
}

/** @param {TSDB} db @param {number} time */
async function instantSum(db, time) {
  const result = await new PromQLExecutor(db, { lookbackMs: 100_000 })
    .executeInstant('sum(c14_checkpoint_metric)', { time });
  return result.result.length === 0 ? 0 : Number(result.result[0].value[1]);
}

test('seed 203958 checkpoints freeze TSDB and B+Tree capture barriers while protocols continue', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'capture-barriers');
  const engineDirectory = join(directory, 'engine');
  const checkpointDirectory = join(directory, 'checkpoint');
  let engine = await AegisEngine.open(engineDirectory, {
    lsm: { ...QUIET_LSM, writeBufferSize: 330, maxWalSize: 680, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
    vectors: { dimension: 3, metric: 'euclidean', seed: SEED },
  });
  let restored = null;
  let rpc = null;
  let resp = null;
  t.after(async () => {
    resp?.close();
    await rpc?.close();
    await restored?.close().catch(() => undefined);
    await engine.close().catch(() => undefined);
  });
  const http = await engine.startHTTP({ port: 0 });
  await engine.startRESP({ port: 0 });
  const rpcServer = await engine.startRPC({ port: 0 });
  rpc = new RPCClient({ port: rpcServer.port, poolSize: 3, retries: 0, requestTimeout: 5000 });
  resp = await Cycle14RESPClient.connect(engine.resp.port);
  const base = `http://127.0.0.1:${http.port}`;
  const random = new Mulberry32(SEED);
  const model = new Map();
  const treeModel = new Map();
  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c14_checkpoint_rows (id INT PRIMARY KEY, phase TEXT)');

  for (let index = 0; index < 18; index += 1) {
    const key = `c14:checkpoint:${String(index % 9).padStart(2, '0')}`;
    const value = Buffer.from([index, 0, 255, random.int(256)]);
    await engine.store.put(key, value);
    await engine.btree.put(key, value);
    model.set(key, value);
    treeModel.set(key, value);
    await engine.ingest('c14_checkpoint_metric', { host: `host:${index % 3}` }, index * 100, index / 4);
  }
  await sql.execute('INSERT INTO c14_checkpoint_rows (id, phase) VALUES ($1, $2)', [1, 'before']);
  engine.search.addDocument('c14:before', 'checkpoint shared before', { active: true });
  engine.vectors.upsert('c14:before', [0.25, 0.5, 0.75], { active: true });
  engine.graph.addVertex('c14:before', 'Document', { active: true });
  engine.rtree.insert([-2, -2, 2, 2], { id: 'c14:before' });
  const checkpointModel = cloneModel(model);
  const checkpointSeries = flattenSeries(engine.tsdb.query([], 0, 5000));

  const tsdbCopyEntered = deferred();
  const releaseTsdbCopy = deferred();
  const originalCp = fs.cp;
  const cpMock = t.mock.method(fs, 'cp', async (from, to, ...rest) => {
    if (String(from) === engine.tsdb.directory && basename(String(to)) === 'tsdb'
      && String(to).includes('.checkpoint-tmp')) {
      tsdbCopyEntered.resolve();
      await releaseTsdbCopy.promise;
    }
    return originalCp(from, to, ...rest);
  });
  const treeCopyEntered = deferred();
  const releaseTreeCopy = deferred();
  const originalCopyFile = fs.copyFile;
  const copyMock = t.mock.method(fs, 'copyFile', async (from, to, ...rest) => {
    if (String(from) === engine.btree.path && basename(String(to)) === 'btree.agb'
      && String(to).includes('.checkpoint-tmp')) {
      treeCopyEntered.resolve();
      await releaseTreeCopy.promise;
    }
    return originalCopyFile(from, to, ...rest);
  });

  const checkpointPromise = engine.checkpoint(checkpointDirectory);
  await tsdbCopyEntered.promise;
  const postValues = new Map([
    ['c14:post:rpc', Buffer.from([1, 0, 255, random.int(256)])],
    ['c14:post:resp', Buffer.from([2, 0, 255, random.int(256)])],
    ['c14:post:http', Buffer.from([3, 0, 255, random.int(256)])],
  ]);
  await rpc.put('c14:post:rpc', postValues.get('c14:post:rpc'));
  assert.equal(await resp.call('SET', 'c14:post:resp', postValues.get('c14:post:resp')), 'OK');
  postValues.set('c14:post:resp', await engine.store.get('c14:post:resp'));
  assert.equal((await jsonRequest(base, 'PUT', '/api/v1/kv/c14:post:http', {
    valueBase64: postValues.get('c14:post:http').toString('base64'),
  })).status, 200);
  for (const [key, value] of postValues) model.set(key, value);
  const postSample = engine.ingest('c14_checkpoint_metric', { host: 'host:post' }, 1800, 100.5);
  await sql.execute('INSERT INTO c14_checkpoint_rows (id, phase) VALUES ($1, $2)', [2, 'after-lsm']);
  const duringTreeValue = Buffer.from('before-btree-barrier');
  await engine.btree.put('c14:btree:during', duringTreeValue);
  treeModel.set('c14:btree:during', duringTreeValue);
  releaseTsdbCopy.resolve();

  await treeCopyEntered.promise;
  const lateTreeValue = Buffer.from('after-btree-barrier');
  const lateTreePut = engine.btree.put('c14:btree:late', lateTreeValue);
  releaseTreeCopy.resolve();
  const [checkpoint] = await Promise.all([checkpointPromise, postSample, lateTreePut]);
  treeModel.set('c14:btree:late', lateTreeValue);
  cpMock.mock.restore();
  copyMock.mock.restore();
  for (const [key, value] of postValues) await engine.btree.put(key, value);
  for (const [key, value] of postValues) treeModel.set(key, value);

  for (const [key, value] of model) assert.deepEqual(await engine.store.get(key), value);
  for (const [key, value] of treeModel) assert.deepEqual(await engine.btree.get(key), value);
  assert.equal((await sql.execute('SELECT count(id) n FROM c14_checkpoint_rows')).rows[0].n, 2);
  assert.equal(await instantSum(engine.tsdb, 1800), 112.5);
  const sourceSequence = engine.store.lastSequence;

  await rpc.close();
  rpc = null;
  resp.close();
  resp = null;
  await engine.close();
  restored = await AegisEngine.open(checkpointDirectory, {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
  });
  assert.ok(checkpoint.sequence < sourceSequence);
  assert.deepEqual(await collect(restored.store.scan(undefined, undefined, { prefix: 'c14:checkpoint:' })), sortedModel(checkpointModel));
  for (const key of postValues.keys()) assert.equal(await restored.store.get(key), null);
  assert.deepEqual(flattenSeries(restored.tsdb.query([], 0, 5000)), checkpointSeries);
  assert.equal(await instantSum(restored.tsdb, 1800), 12);
  assert.equal((await new QueryExecutor(restored.store)
    .execute('SELECT count(id) n FROM c14_checkpoint_rows')).rows[0].n, 1);
  assert.deepEqual(await restored.btree.get('c14:btree:during'), duringTreeValue);
  assert.equal(await restored.btree.get('c14:btree:late'), null);
  for (const [key, value] of checkpointModel) assert.deepEqual(await restored.btree.get(key), value);
  assert.equal(restored.cdc.read().some((event) => String(event.key).startsWith('c14:post:')), false);
  assert.ok(restored.cdc.read().every((event) => event.metadata.sequence <= checkpoint.sequence));
  assert.equal(restored.search.hasDocument('c14:before'), true);
  assert.equal(restored.vectors.has('c14:before'), true);
  assert.equal(restored.graph.hasVertex('c14:before'), true);
  assert.equal(restored.rtree.size, 1);
  await assertNoStaging(directory);
});

test('CDC outbox delivery survives pre-append post-append and post-delete ambiguity exactly once', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'outbox-ambiguity');
  const engineDirectory = join(directory, 'engine');
  let engine = await AegisEngine.open(engineDirectory, {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    cdc: true,
    search: false,
    graph: false,
    vectors: false,
    rtree: false,
  });
  t.after(() => engine.close().catch(() => undefined));
  const replica = await LSMStore.open(join(directory, 'replica-lsm'), QUIET_LSM);
  const tree = await BPlusTree.open(join(directory, 'replica-tree.agb'), { bufferCapacity: 1 });
  t.after(async () => {
    await tree.close().catch(() => undefined);
    await replica.close().catch(() => undefined);
  });
  const sourceModel = new Map();
  const originalPut = engine.cdc.put;

  engine.cdc.put = function rejectBeforeAppend() {
    engine.cdc.put = originalPut;
    throw new Error('Cycle 14 injected pre-append outbox failure');
  };
  const first = Buffer.from([0, 255, 14, 1]);
  await engine.store.put('c14:outbox:first', first);
  sourceModel.set('c14:outbox:first', first);
  assert.equal(engine.cdc.size, 0);
  assert.equal(engine.stats().cdcPendingOutbox, 1);
  engine.cdc.put = originalPut;
  assert.equal((await engine.drainCDCOutbox()).drained, 1);
  assert.equal(engine.cdc.size, 1);

  engine.cdc.put = function failAfterDurableAppend(...args) {
    const event = originalPut.apply(this, args);
    engine.cdc.put = originalPut;
    throw new Error('Cycle 14 injected post-append outbox failure', { cause: event });
  };
  const second = Buffer.from([255, 0, 14, 2]);
  await engine.store.put('c14:outbox:second', second);
  sourceModel.set('c14:outbox:second', second);
  assert.equal(engine.cdc.size, 2);
  assert.equal(engine.stats().cdcPendingOutbox, 1);
  const duplicateDrain = await engine.drainCDCOutbox();
  assert.equal(duplicateDrain.duplicates, 1);
  assert.equal(duplicateDrain.pending, 0);
  assert.equal(engine.cdc.size, 2);

  const originalBatch = engine._cdcOriginalWriteBatch;
  let failDelete = true;
  engine._cdcOriginalWriteBatch = async function failAfterOutboxDelete(operations, ...args) {
    const result = await originalBatch.call(this, operations, ...args);
    if (failDelete && operations.length === 1 && operations[0].type === 'delete'
      && Buffer.from(operations[0].key).toString().startsWith('\0__aegis_cdc_outbox__:')) {
      failDelete = false;
      throw new Error('Cycle 14 injected post-delete outbox failure');
    }
    return result;
  };
  const third = Buffer.from([14, 0, 255, 3]);
  await engine.store.put('c14:outbox:third', third);
  sourceModel.set('c14:outbox:third', third);
  assert.equal(engine.cdc.size, 3);
  assert.equal(engine.stats().cdcPendingOutbox, 1);
  assert.equal((await engine.drainCDCOutbox()).pending, 0);
  assert.equal(engine.cdc.size, 3);
  assert.equal(failDelete, false);
  assert.equal(engine.stats().cdcDrainErrors, 3);

  const events = engine.cdc.read();
  assert.deepEqual(events.map((event) => event.key), [
    'c14:outbox:first', 'c14:outbox:second', 'c14:outbox:third',
  ]);
  assert.equal(new Set(events.map((event) => event.metadata.outboxId)).size, 3);
  const replicaModel = new Map();
  const apply = async (event) => {
    const key = `replica:${event.key}`;
    const value = event.metadata.valueEncoding === 'base64'
      ? Buffer.from(event.value, 'base64') : Buffer.from(event.value);
    await Promise.all([replica.put(key, value), tree.put(key, value)]);
    replicaModel.set(key, value);
  };
  while (await engine.cdc.consume('c14:replica', apply, { limit: 2 }) > 0) {
  }
  assert.equal(engine.cdc.offset('c14:replica'), engine.cdc.lastLSN);
  await engine.close();
  engine = await AegisEngine.open(engineDirectory, {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    cdc: true,
    search: false,
    graph: false,
    vectors: false,
    rtree: false,
  });
  assert.deepEqual(engine.cdc.read(), events);
  assert.equal(await engine.cdc.consume('c14:replica', apply), 0);
  assert.equal(engine.stats().cdcPendingOutbox, 0);
  assert.deepEqual(await collect(replica.scan()), sortedModel(replicaModel));
  assert.deepEqual(await collect(tree.scan()), sortedModel(replicaModel));
  for (const [key, value] of sourceModel) {
    assert.deepEqual(await engine.store.get(key), value);
    assert.deepEqual(replicaModel.get(`replica:${key}`), value);
  }
  assert.ok(tree.stats().bufferPool.size <= 1);
  await assertNoStaging(directory);
});

test('concurrent incremental publications remain independent through compaction and exact restore', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'backup-publication');
  const store = await LSMStore.open(join(directory, 'source-lsm'), {
    ...QUIET_LSM, writeBufferSize: 300, maxWalSize: 660, l0FileTrigger: 2,
  });
  const db = await TSDB.open(join(directory, 'source-tsdb'), QUIET_TSDB);
  const opened = new Set();
  t.after(async () => {
    for (const resource of opened) await resource.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = new Mulberry32(SEED);
  const model = new Map();
  const sql = new QueryExecutor(store, { batchSize: 4 });
  await sql.execute('CREATE TABLE c14_backup_rows (id INT PRIMARY KEY, payload TEXT)');
  for (let index = 0; index < 52; index += 1) {
    const key = `c14:backup:${String(index % 17).padStart(2, '0')}`;
    if (index > 0 && index % 13 === 0) {
      await store.delete(key);
      model.delete(key);
    } else {
      const value = Buffer.from([index, 0, 255, random.int(256)]);
      await store.put(key, value);
      model.set(key, value);
    }
    await sql.execute('INSERT INTO c14_backup_rows (id, payload) VALUES ($1, $2)', [index, `row:${index}`]);
    await db.ingest('c14_backup_metric', { host: `host:${index % 4}` }, index * 100, index / 5);
    if (index === 23) {
      await db.flush();
      await store.flush();
    }
  }
  const full = await createFullBackup(store, db, join(directory, 'full'));
  assert.equal((await verifyBackup(full.directory)).valid, true);
  for (let index = 52; index < 72; index += 1) {
    const key = `c14:backup:${String(index % 17).padStart(2, '0')}`;
    const value = Buffer.from(`incremental:${index}:${random.int(1000)}`);
    await store.put(key, value);
    model.set(key, value);
    await sql.execute('INSERT INTO c14_backup_rows (id, payload) VALUES ($1, $2)', [index, `row:${index}`]);
    await db.ingest('c14_backup_metric', { host: `host:${index % 4}` }, index * 100, -index / 7);
  }
  await db.flush();
  const finalSeries = flattenSeries(db.query([], 0, 10_000));
  const readers = Array.from({ length: 64 }, (_, index) => {
    const key = [...model.keys()][index % model.size];
    return store.get(key).then((value) => assert.deepEqual(value, model.get(key)));
  });
  const [first, second] = await Promise.all([
    createIncrementalBackup(store, db, full.directory, join(directory, 'incremental-a')),
    createIncrementalBackup(store, db, full.directory, join(directory, 'incremental-b')),
    store.compact({ full: true }),
    db.compact(),
    ...readers,
  ]);
  assert.notEqual(first.id, second.id);
  assert.equal(first.parentId, full.id);
  assert.equal(second.parentId, full.id);
  assert.equal((await verifyBackup(first.directory)).valid, true);
  assert.equal((await verifyBackup(second.directory)).valid, true);

  const destination = join(directory, 'incremental-contended');
  const contenders = await Promise.allSettled([
    createIncrementalBackup(store, db, full.directory, destination),
    createIncrementalBackup(store, db, full.directory, destination),
  ]);
  assert.equal(contenders.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(contenders.filter((result) => result.status === 'rejected').length, 1);
  const rejected = contenders.find((result) => result.status === 'rejected');
  assert.match(rejected.reason.message, /empty|exist|permitted/iu);
  assert.equal((await verifyBackup(destination)).valid, true);

  const verifyRestore = async (backupDirectory, name) => {
    const restored = await restoreBackup(backupDirectory, join(directory, name));
    const restoredStore = await LSMStore.open(restored.lsmDir, QUIET_LSM);
    const restoredDb = await TSDB.open(restored.tsdbDir, QUIET_TSDB);
    opened.add(restoredStore);
    opened.add(restoredDb);
    assert.deepEqual(await collect(restoredStore.scan(undefined, undefined, { prefix: 'c14:backup:' })), sortedModel(model));
    assert.deepEqual(flattenSeries(restoredDb.query([], 0, 10_000)), finalSeries);
    assert.equal((await new QueryExecutor(restoredStore)
      .execute('SELECT count(id) n FROM c14_backup_rows')).rows[0].n, 72);
    const sourcePromql = await new PromQLExecutor(db, { lookbackMs: 100_000 })
      .executeInstant('sum(c14_backup_metric)', { time: 7100 });
    const restoredPromql = await new PromQLExecutor(restoredDb, { lookbackMs: 100_000 })
      .executeInstant('sum(c14_backup_metric)', { time: 7100 });
    assert.deepEqual(restoredPromql.result, sourcePromql.result);
    await restoredStore.put('c14:backup:restore-only', name);
    assert.equal(await store.get('c14:backup:restore-only'), null);
    await restoredStore.delete('c14:backup:restore-only');
  };
  await verifyRestore(first.directory, 'restored-a');
  await verifyRestore(second.directory, 'restored-b');
  await verifyRestore(destination, 'restored-contended');
  assert.deepEqual(await collect(store.scan(undefined, undefined, { prefix: 'c14:backup:' })), sortedModel(model));
  await assertNoStaging(directory);
});

/** @param {Array<{ id: string|number, score: number }>} text @param {Array<{ id: string|number, distance: number }>} vector */
function naiveFusion(text, vector) {
  const fused = new Map();
  const add = (entry, source, rank) => {
    const current = fused.get(entry.id) ?? { id: entry.id, score: 0, textRank: null, vectorRank: null };
    current.score += (source === 'text' ? 2.5 : 1.25) / (29 + rank);
    current[`${source}Rank`] = rank;
    fused.set(entry.id, current);
  };
  [...text].sort((left, right) => right.score - left.score || compareDocumentIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'text', index + 1));
  [...vector].sort((left, right) => left.distance - right.distance || compareDocumentIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'vector', index + 1));
  return [...fused.values()].sort((left, right) => right.score - left.score || compareDocumentIds(left.id, right.id));
}

test('random hybrid post-filter mutations match exact fusion before and after coordinated reopen', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'hybrid-post-filter');
  let engine = await AegisEngine.open(join(directory, 'engine'), {
    lsm: { ...QUIET_LSM, writeBufferSize: 390, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB,
    cdc: true,
    search: { stem: false, stopwords: false },
    vectors: { dimension: 3, metric: 'euclidean', M: 6, efConstruction: 80, efSearch: 512, seed: SEED },
    rtree: { maxEntries: 4, minEntries: 2 },
  });
  let restored = null;
  t.after(async () => {
    await restored?.close().catch(() => undefined);
    await engine.close().catch(() => undefined);
  });
  const random = new Mulberry32(SEED);
  const documents = new Map();
  const root = 'c14:hybrid:root';
  engine.graph.addVertex(root, 'Root', { seed: SEED });
  for (let group = 0; group < 4; group += 1) {
    engine.graph.addVertex(`c14:group:${group}`, 'Group', { group });
    engine.graph.addEdge(`c14:root-edge:${group}`, root, `c14:group:${group}`, 'CONTAINS');
  }
  const idFor = (index) => index % 2 === 0 ? index : `c14:document:${index}`;
  const keyFor = (index) => `c14:canonical:${String(index).padStart(2, '0')}`;
  const metadataFor = (document) => ({ active: document.active, group: document.group });
  const insert = async (index) => {
    const id = idFor(index);
    const document = {
      index,
      text: index % 9 === 0 ? `unique token${index}` : `shared token${index % 7}`,
      vector: [index / 13 + random.next(), index % 5 - 2, random.next() * 2 - 1],
      active: index % 4 !== 0,
      group: index % 4,
      bbox: [index - 20, index % 6 - 3, index - 19, index % 6 - 2],
      version: 0,
    };
    documents.set(id, document);
    await engine.store.put(keyFor(index), JSON.stringify({ id, ...document }));
    engine.search.addDocument(id, document.text, metadataFor(document));
    engine.vectors.upsert(id, document.vector, metadataFor(document));
    engine.graph.addVertex(id, 'Document', metadataFor(document));
    engine.graph.addEdge(`c14:edge:${index}`, `c14:group:${document.group}`, id, 'LINK');
    engine.rtree.insert(document.bbox, { id, ...metadataFor(document) });
  };
  for (let index = 0; index < 44; index += 1) await insert(index);

  for (let mutation = 0; mutation < 40; mutation += 1) {
    const index = (mutation * 17 + 5) % 44;
    const id = idFor(index);
    const previous = documents.get(id);
    if (mutation % 10 === 9 && previous !== undefined) {
      documents.delete(id);
      await engine.store.delete(keyFor(index));
      engine.search.deleteDocument(id);
      engine.vectors.delete(id);
      engine.graph.deleteVertex(id);
      engine.rtree.remove({ id, ...metadataFor(previous) }, previous.bbox);
      continue;
    }
    if (previous === undefined) {
      await insert(index);
      documents.get(id).version = mutation + 1;
      continue;
    }
    const current = {
      ...previous,
      text: mutation % 8 === 0 ? `unique revised${mutation}` : `shared revised token${mutation % 5}`,
      vector: [previous.vector[0] + random.next() - 0.5, -previous.vector[1], previous.vector[2] + random.next()],
      active: mutation % 3 === 0 ? !previous.active : previous.active,
      group: (previous.group + (mutation % 5 === 0 ? 1 : 0)) % 4,
      bbox: [previous.bbox[0] + 0.25, previous.bbox[1], previous.bbox[2] + 0.25, previous.bbox[3]],
      version: mutation + 1,
    };
    documents.set(id, current);
    await engine.store.put(keyFor(index), JSON.stringify({ id, ...current }));
    engine.search.addDocument(id, current.text, metadataFor(current));
    engine.vectors.upsert(id, current.vector, metadataFor(current));
    engine.graph.updateVertex(id, metadataFor(current));
    if (current.group !== previous.group) {
      engine.graph.deleteEdge(`c14:edge:${index}`);
      engine.graph.addEdge(`c14:edge:${index}`, `c14:group:${current.group}`, id, 'LINK');
    }
    engine.rtree.remove({ id, ...metadataFor(previous) }, previous.bbox);
    engine.rtree.insert(current.bbox, { id, ...metadataFor(current) });
  }

  const query = [1.1, -0.4, 0.65];
  const request = {
    text: 'shared',
    vector: query,
    candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY,
    filterMode: 'post',
    predicate: (metadata) => metadata.active && metadata.group !== 3,
    geo: { bbox: [-12, -3, 22, 3] },
    graph: { start: root, hops: 2, edgeLabels: ['CONTAINS', 'LINK'] },
  };
  const hybridFor = (target) => new HybridQuery({
    bm25: target.search,
    vector: target.vectors,
    geo: target.rtree,
    graph: target.graph,
    candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY,
    rrfK: 29,
    weights: { text: 2.5, vector: 1.25 },
  });
  const expectedFor = (target) => {
    const eligible = new Set([...documents].filter(([, document]) => document.active
      && document.group !== 3 && document.bbox[0] <= 22 && document.bbox[2] >= -12
      && document.bbox[1] <= 3 && document.bbox[3] >= -3).map(([id]) => id));
    const text = target.search.search('shared', { limit: Number.POSITIVE_INFINITY });
    const vector = [...documents].map(([id, document]) => ({
      id,
      distance: euclideanDistance(query, Float32Array.from(document.vector)),
    }));
    return naiveFusion(text, vector).filter((entry) => eligible.has(entry.id));
  };
  const actual = hybridFor(engine).query(request);
  const expected = expectedFor(engine);
  assert.ok(expected.length >= 4);
  assert.deepEqual(actual.results.map((entry) => entry.id), expected.map((entry) => entry.id));
  for (const [index, entry] of actual.results.entries()) {
    assert.equal(entry.textRank, expected[index].textRank);
    assert.equal(entry.vectorRank, expected[index].vectorRank);
    assert.ok(Math.abs(entry.score - expected[index].score) <= 1e-12);
    assert.equal(entry.hops, 2);
  }
  assert.deepEqual(engine.vectors.search(query, {
    k: engine.vectors.size,
    efSearch: 512,
    filter: (_metadata, id) => documents.has(id),
  }).map((entry) => entry.id), [...documents].map(([id, document]) => ({
    id,
    distance: euclideanDistance(query, Float32Array.from(document.vector)),
  })).sort((left, right) => left.distance - right.distance || compareDocumentIds(left.id, right.id))
    .map((entry) => entry.id));

  const rows = [...documents].map(([id, document]) => ({
    id: String(id),
    version: document.version,
    active: document.active,
    group: document.group,
    score: document.vector[0],
    text: document.text,
  })).sort((left, right) => left.id.localeCompare(right.id));
  const schema = { id: 'string', version: 'int32', active: 'bool', group: 'int32', score: 'float64', text: 'string' };
  await engine.writeColumnFile('post-filter.agcf', schema, rows, {
    rowGroupSize: 9,
    pageSize: 3,
    bloomFilters: true,
  });
  const reader = await engine.openColumnFile('post-filter.agcf');
  const scans = Array.from({ length: 32 }, (_, index) => reader.scan({
    predicate: { column: 'group', op: '=', value: index % 4 },
    columns: ['id', 'version'],
    offset: 1,
    limit: 5,
  }).then((selected) => assert.deepEqual(selected, rows.filter((row) => row.group === index % 4)
    .slice(1, 6).map(({ id, version }) => ({ id, version })))));
  await Promise.all([engine.store.compact({ full: true }), ...scans]);
  assert.equal(await reader.verifyChecksum(), true);
  await reader.close();
  const checkpoint = await engine.checkpoint(join(directory, 'checkpoint'));
  assert.ok(checkpoint.files.includes('columns/post-filter.agcf'));
  await engine.close();
  restored = await AegisEngine.open(join(directory, 'checkpoint'), {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    cdc: true,
  });
  const reopened = hybridFor(restored).query(request);
  assert.deepEqual(reopened.results, actual.results);
  const restoredReader = await restored.openColumnFile('post-filter.agcf');
  assert.deepEqual(await restoredReader.scan(), rows);
  assert.equal(await restoredReader.verifyChecksum(), true);
  await restoredReader.close();
  assert.equal(restored.columns.stats().readers, 0);
  await assertNoStaging(directory);
});

test('conflicting Raft retries preserve original outcomes across snapshots before materialization', { timeout: 120000 }, async (t) => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 5,
    dropRate: 0.02,
    duplicateRate: 0.17,
    reorderProbability: 0.43,
    electionTimeoutMs: [30, 67],
    heartbeatIntervalMs: 7,
    snapshotThreshold: 2,
    maxEntriesPerAppend: 1,
  });
  let leader = simulator.waitForLeader({ timeoutMs: 4000 });
  const original = {
    clientId: 'c14:conflicting-client',
    type: 'cas',
    key: 'c14:raft:conflict',
    arg: { expected: null, value: { attempt: 'original', seed: SEED } },
  };
  const operationId = simulator.propose(leader.id, original);
  const deadline = simulator.time + 1000;
  while (!simulator.pendingOperations.has(operationId)) {
    assert.ok(simulator.time < deadline && simulator.queue.nextTime !== null);
    simulator.step();
  }
  simulator.crashNode(leader.id);
  simulator.scheduleRestart(leader.id, 37);
  leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const duplicate = leader.propose({
    opId: operationId,
    clientId: original.clientId,
    type: 'put',
    key: original.key,
    arg: { attempt: 'conflicting-retry', seed: -1 },
  });
  assert.equal(duplicate.ok, true);
  const committed = simulator.waitForCommit(operationId, { timeoutMs: 6000 });
  assert.equal(committed.ok, true);
  assert.equal(committed.result, true);
  assert.equal(simulator.history.filter((entry) => entry.opId === operationId).length, 1);

  for (let index = 0; index < 30; index += 1) {
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
    if (index % 5 === 0) {
      const follower = simulator.nodeIds.filter((id) => id !== leader.id && simulator.running.has(id))[index % 2];
      simulator.crashNode(follower);
      simulator.scheduleRestart(follower, 26 + index);
    }
    const key = `c14:raft:${index % 8}`;
    const type = index % 10 === 9 ? 'get' : index % 8 === 7 ? 'delete' : 'put';
    const id = simulator.propose(leader.id, {
      clientId: `c14:client:${index % 4}`,
      type,
      key,
      arg: type === 'put' ? { index, payload: `value:${index}:${SEED}` } : undefined,
    });
    assert.equal(simulator.waitForCommit(id, { timeoutMs: 6000 }).ok, true, `operation ${index}`);
    simulator.healAll();
  }
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  leader = simulator.waitForLeader({ timeoutMs: 6000 });
  waitForAllApplied(simulator, duplicate.index);
  assert.deepEqual(simulator.stateMachines.get(leader.id).get(original.key), original.arg.value);
  assert.equal(simulator.stateMachines.get(leader.id).operations.get(operationId).result, true);
  const final = simulator.propose(leader.id, {
    clientId: 'c14:final', type: 'put', key: 'c14:raft:final', arg: { seed: SEED },
  });
  assert.equal(simulator.waitForCommit(final, { timeoutMs: 6000 }).ok, true);
  waitForAllApplied(simulator, simulator.nodes.get(leader.id).commitIndex);
  assert.deepEqual(simulator.verifySafety(), {
    ok: true,
    electionSafety: true,
    logMatching: true,
    stateMachineSafety: true,
    leaderCompleteness: true,
  });
  assert.equal(checkLinearizability(simulator.history).ok, true);
  assert.ok(simulator.network.stats.duplicated > 0);
  assert.ok(simulator.network.stats.reordered > 0);
  assert.ok([...simulator.persistedStates.values()].some((state) => state.snapshot !== null));
  const replicated = simulator.stateMachines.get(leader.id).getState();
  for (const id of simulator.nodeIds) {
    assert.deepEqual(simulator.stateMachines.get(id).getState(), replicated);
    assert.deepEqual(simulator.stateMachines.get(id).get(original.key), original.arg.value);
  }

  const directory = await temporaryDirectory(t, 'conflicting-raft-materialization');
  let engine = await AegisEngine.open(join(directory, 'engine'), {
    lsm: { ...QUIET_LSM, writeBufferSize: 310, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
    search: false,
    graph: false,
    vectors: false,
    rtree: false,
  });
  t.after(() => engine.close().catch(() => undefined));
  const sequence = await engine.writeBatch(Object.entries(replicated).map(([key, value]) => ({
    type: 'put',
    key,
    value: JSON.stringify(value),
  })), { transactionId: 'c14:conflicting-raft' });
  const events = engine.cdc.read().filter((event) => event.transactionId === 'c14:conflicting-raft');
  assert.equal(events.length, Object.keys(replicated).length);
  assert.ok(events.every((event) => event.metadata.sequence === sequence));
  for (const [key, value] of Object.entries(replicated)) await engine.btree.put(key, JSON.stringify(value));
  await Promise.all([engine.store.compact({ full: true }), ...Array.from({ length: 48 }, (_, index) => {
    const key = Object.keys(replicated)[index % Object.keys(replicated).length];
    return engine.store.get(key).then((value) => assert.deepEqual(JSON.parse(value.toString()), replicated[key]));
  })]);
  await engine.close();
  engine = await AegisEngine.open(join(directory, 'engine'), {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
    search: false,
    graph: false,
    vectors: false,
    rtree: false,
  });
  for (const [key, value] of Object.entries(replicated)) {
    assert.deepEqual(JSON.parse((await engine.store.get(key)).toString()), value);
    assert.deepEqual(JSON.parse((await engine.btree.get(key)).toString()), value);
  }
  assert.equal(engine.cdc.read().filter((event) => event.transactionId === 'c14:conflicting-raft').length, events.length);
  await assertNoStaging(directory);
});
