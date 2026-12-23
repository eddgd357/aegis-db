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
import { HybridQuery, compareDocumentIds } from '../src/query/hybrid-query.mjs';
import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import RaftSimulator, { Mulberry32, checkLinearizability } from '../src/raft/simulator.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { BM25Index } from '../src/search/bm25-index.mjs';
import { RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import { euclideanDistance } from '../src/vector/distance.mjs';
import { HNSWIndex } from '../src/vector/hnsw.mjs';

const SEED = 203570;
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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c10-${name}-`));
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

class Cycle10RESPClient {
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
        waiter.reject(new Error('Cycle 10 RESP socket closed'));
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
    return new Cycle10RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 10 RESP reply'));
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
      waiter.reject(new Error('Cycle 10 RESP client closed'));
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
  const names = await fs.readdir(directory);
  assert.equal(names.some((name) => name.includes('.backup-tmp')
    || name.includes('.checkpoint-tmp') || name.endsWith('.tmp')), false, names.join(', '));
}

test('seed 203570 engine shutdown drains direct writes into CDC after protocol maintenance', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'shutdown-cdc-drain');
  const engineDirectory = join(directory, 'engine');
  let engine = await AegisEngine.open(engineDirectory, {
    lsm: { ...QUIET_LSM, writeBufferSize: 340, maxWalSize: 680, l0FileTrigger: 2 },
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
  resp = await Cycle10RESPClient.connect(engine.resp.port);
  const base = `http://127.0.0.1:${http.port}`;
  const random = freshRandom();
  const model = new Map();
  let expectedProtocolEvents = 0;

  for (let batchIndex = 0; batchIndex < 10; batchIndex += 1) {
    const operations = Array.from({ length: 3 }, (_, offset) => {
      const key = `c10:protocol:${String((batchIndex * 7 + offset) % 17).padStart(2, '0')}`;
      return (batchIndex + offset) % 13 === 12 ? { type: 'delete', key } : {
        type: 'put', key, value: Buffer.from([batchIndex, offset, 0, 255, random.int(256)]),
      };
    });
    await rpc.batch(operations);
    expectedProtocolEvents += operations.length;
    for (const operation of operations) {
      if (operation.type === 'delete') {
        model.delete(operation.key);
        await engine.btree.delete(operation.key);
      } else {
        model.set(operation.key, operation.value);
        await engine.btree.put(operation.key, operation.value);
      }
    }
  }
  assert.equal(await resp.call('MSET', 'c10:protocol:resp:a', Buffer.alloc(0),
    'c10:protocol:resp:b', Buffer.from([13, 10, 0, 255])), 'OK');
  expectedProtocolEvents += 2;
  for (const key of ['c10:protocol:resp:a', 'c10:protocol:resp:b']) {
    const value = await engine.store.get(key);
    model.set(key, value);
    await engine.btree.put(key, value);
  }
  const httpValue = Buffer.from([255, 0, 10, 13, random.int(256)]);
  assert.equal((await jsonRequest(base, 'PUT', '/api/v1/kv/c10:protocol:http', {
    valueBase64: httpValue.toString('base64'),
  })).status, 200);
  expectedProtocolEvents += 1;
  model.set('c10:protocol:http', httpValue);
  await engine.btree.put('c10:protocol:http', httpValue);

  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c10_shutdown_audit (id INT PRIMARY KEY, source TEXT)');
  await sql.execute('INSERT INTO c10_shutdown_audit (id, source) VALUES ($1, $2)', [1, 'rpc']);
  await sql.execute('INSERT INTO c10_shutdown_audit (id, source) VALUES ($1, $2)', [2, 'resp-http']);
  const latest = new Map();
  for (let index = 0; index < 18; index += 1) {
    const host = `host:${index % 3}`;
    const value = index / 6;
    latest.set(host, value);
    await engine.ingest('c10_shutdown_metric', { host }, index * 100, value);
  }
  const expectedSum = [...latest.values()].reduce((sum, value) => sum + value, 0);
  assert.equal(Number((await new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 })
    .executeInstant('sum(c10_shutdown_metric)', { time: 1700 })).result[0].value[1]), expectedSum);

  const historical = engine.store.createSnapshot();
  const historicalModel = cloneModel(model);
  for (let index = 0; index < 12; index += 1) {
    const key = `c10:protocol:${String(index % 17).padStart(2, '0')}`;
    const value = Buffer.from(`shadow:${index}:${SEED}`);
    await engine.store.put(key, value);
    expectedProtocolEvents += 1;
    model.set(key, value);
    await engine.btree.put(key, value);
  }
  for (let round = 0; round < 5; round += 1) {
    const readers = Array.from({ length: 48 }, (_, reader) => {
      const key = [...model.keys()][(reader * 7 + round * 11) % model.size];
      return Promise.all([engine.store.get(key), engine.btree.get(key)]).then(([stored, tree]) => {
        assert.deepEqual(stored, model.get(key));
        assert.deepEqual(tree, model.get(key));
      });
    });
    await Promise.all([engine.store.compact({ full: round % 2 === 0 }), ...readers]);
    assert.ok(engine.btree.stats().bufferPool.size <= 1);
  }
  for (const [key, value] of historicalModel) {
    assert.deepEqual(await engine.store.get(key, { snapshot: historical }), value);
  }
  engine.store.releaseSnapshot(historical);
  assert.deepEqual(await collect(engine.store.scan(undefined, undefined, { prefix: 'c10:protocol:' })), sortedModel(model));

  await rpc.close();
  rpc = null;
  resp.close();
  resp = null;
  const append = engine.store.wal.append;
  const entered = deferred();
  const release = deferred();
  engine.store.wal.append = async function holdClosingWrite(payload) {
    entered.resolve();
    await release.promise;
    return append.call(this, payload);
  };
  const drainStarted = deferred();
  const closeTransactions = engine.store.transactions.close;
  engine.store.transactions.close = function signalDrainStart() {
    drainStarted.resolve();
    return closeTransactions.call(this);
  };
  const closingValue = Buffer.from([0, 255, SEED & 255]);
  const write = engine.store.put('c10:closing:drained', closingValue);
  await entered.promise;
  let closing;
  try {
    closing = engine.close();
    await drainStarted.promise;
    assert.equal(engine.cdc.closed, false, 'CDC must remain open until the store write queue drains');
  } finally {
    release.resolve();
  }
  const sequence = await write;
  await closing;
  expectedProtocolEvents += 1;
  model.set('c10:closing:drained', closingValue);

  engine = await AegisEngine.open(engineDirectory, {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
  });
  assert.deepEqual(await collect(engine.store.scan(undefined, undefined, { prefix: 'c10:protocol:' })),
    sortedModel(new Map([...model].filter(([key]) => key.startsWith('c10:protocol:')))));
  assert.deepEqual(await engine.store.get('c10:closing:drained'), closingValue);
  assert.deepEqual(await engine.btree.get('c10:closing:drained'), null);
  for (const [key, value] of model) {
    if (key.startsWith('c10:protocol:')) assert.deepEqual(await engine.btree.get(key), value);
  }
  const mirrored = engine.cdc.read().filter((event) => String(event.key).startsWith('c10:protocol:')
    || String(event.key).startsWith('c10:closing:'));
  assert.equal(mirrored.length, expectedProtocolEvents);
  const drained = mirrored.find((event) => event.key === 'c10:closing:drained');
  assert.equal(drained.metadata.sequence, sequence);
  assert.equal(drained.value, closingValue.toString('base64'));
  assert.equal(drained.metadata.valueEncoding, 'base64');
  assert.equal((await new QueryExecutor(engine.store).execute('SELECT count(id) n FROM c10_shutdown_audit')).rows[0].n, 2);
  assert.equal(Number((await new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 })
    .executeInstant('sum(c10_shutdown_metric)', { time: 1700 })).result[0].value[1]), expectedSum);
  await assertNoStaging(directory);
});

test('failed CDC retention rewrites preserve memory disk and exact replica cursors', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'cdc-retention-atomicity');
  const cdcPath = join(directory, 'changes.jsonl');
  let log = new CDCLog({ filePath: cdcPath, syncOnWrite: true });
  const store = await LSMStore.open(join(directory, 'replica-lsm'), {
    ...QUIET_LSM, writeBufferSize: 300, l0FileTrigger: 2,
  });
  const tree = await BPlusTree.open(join(directory, 'replica-tree.agb'), { bufferCapacity: 1 });
  let replayStore = null;
  let replayTree = null;
  t.after(async () => {
    log.close();
    await replayTree?.close().catch(() => undefined);
    await replayStore?.close().catch(() => undefined);
    await tree.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = freshRandom();
  const model = new Map();
  const keyFor = (key) => `c10:retention:${key}`;
  for (let operation = 0; operation < 72; operation += 1) {
    const key = `key:${operation % 11}`;
    if (operation % 10 === 9) {
      log.delete(key, { timestamp: operation });
      model.delete(key);
    } else {
      const value = { operation, payload: `value:${operation}`, binary: [0, 255, random.int(256)] };
      log.put(key, value, { timestamp: operation });
      model.set(key, value);
    }
  }
  const apply = async (event) => {
    const key = keyFor(event.key);
    if (event.type === 'DELETE') {
      await Promise.all([store.delete(key), tree.delete(key)]);
      if (replayStore !== null) await Promise.all([replayStore.delete(key), replayTree.delete(key)]);
    } else {
      const value = Buffer.from(JSON.stringify(event.value));
      await Promise.all([store.put(key, value), tree.put(key, value)]);
      if (replayStore !== null) await Promise.all([replayStore.put(key, value), replayTree.put(key, value)]);
    }
  };
  while (await log.consume('c10:consumer', apply, { limit: 7 }) > 0) {
  }
  assert.equal(log.offset('c10:consumer'), log.lastLSN);

  const rewrite = log._rewriteEvents;
  const beforeTrim = log.entries;
  const trimBytes = await fs.readFile(cdcPath);
  const trimMetrics = log.metrics;
  log._rewriteEvents = function injectTrimFailure() {
    throw new Error('Cycle 10 injected CDC trim rewrite failure');
  };
  assert.throws(() => log.trim({ beforeLsn: 36, preserveConsumers: true }),
    /Cycle 10 injected CDC trim rewrite failure/u);
  assert.deepEqual(log.entries, beforeTrim);
  assert.deepEqual(log.metrics, trimMetrics);
  assert.deepEqual(await fs.readFile(cdcPath), trimBytes);
  let observer = new CDCLog(cdcPath);
  assert.deepEqual(observer.entries, beforeTrim);
  assert.equal(observer.offset('c10:consumer'), log.lastLSN);
  observer.close();
  log._rewriteEvents = rewrite;
  assert.ok(log.trim({ beforeLsn: 36, preserveConsumers: true }).removed > 0);

  const beforeCompact = log.entries;
  const compactBytes = await fs.readFile(cdcPath);
  const compactMetrics = log.metrics;
  log._rewriteEvents = function injectCompactFailure() {
    throw new Error('Cycle 10 injected CDC compaction rewrite failure');
  };
  assert.throws(() => log.compact(), /Cycle 10 injected CDC compaction rewrite failure/u);
  assert.deepEqual(log.entries, beforeCompact);
  assert.deepEqual(log.metrics, compactMetrics);
  assert.deepEqual(await fs.readFile(cdcPath), compactBytes);
  observer = new CDCLog(cdcPath);
  assert.deepEqual(observer.entries, beforeCompact);
  observer.close();
  log._rewriteEvents = rewrite;
  assert.ok(log.compact().removed > 0);

  replayStore = await LSMStore.open(join(directory, 'replayed-lsm'), QUIET_LSM);
  replayTree = await BPlusTree.open(join(directory, 'replayed-tree.agb'), { bufferCapacity: 1 });
  log.resetConsumer('c10:consumer', log.earliestLSN - 1);
  while (await log.consume('c10:consumer', apply, { limit: 5 }) > 0) {
  }
  assert.equal(log.offset('c10:consumer'), log.lastLSN);
  const expected = new Map([...model].map(([key, value]) => [keyFor(key), Buffer.from(JSON.stringify(value))]));
  assert.deepEqual(await collect(store.scan()), sortedModel(expected));
  assert.deepEqual(await collect(tree.scan()), sortedModel(expected));
  assert.deepEqual(await collect(replayStore.scan()), sortedModel(expected));
  assert.deepEqual(await collect(replayTree.scan()), sortedModel(expected));
  assert.ok(tree.stats().bufferPool.size <= 1);
  assert.ok(replayTree.stats().bufferPool.size <= 1);

  const retained = log.entries;
  const finalOffset = log.offset('c10:consumer');
  log.close();
  log = new CDCLog({ filePath: cdcPath, syncOnWrite: true });
  assert.deepEqual(log.entries, retained);
  assert.equal(log.offset('c10:consumer'), finalOffset);
  assert.equal(await log.consume('c10:consumer', apply), 0);
  await assertNoStaging(directory);
});

test('interrupted checkpoints and contended backup publication retry from clean destinations', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'checkpoint-publication-races');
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
  const random = freshRandom();
  const model = new Map();
  const sql = new QueryExecutor(store, { batchSize: 4 });
  await sql.execute('CREATE TABLE c10_archive_rows (id INT PRIMARY KEY, phase TEXT, payload TEXT)');
  for (let index = 0; index < 32; index += 1) {
    const key = `c10:archive:${String(index % 19).padStart(2, '0')}`;
    const value = Buffer.from([index, 0, 255, random.int(256)]);
    await store.put(key, value);
    model.set(key, value);
    await sql.execute('INSERT INTO c10_archive_rows (id, phase, payload) VALUES ($1, $2, $3)', [index, 'full', `row:${index}`]);
    await db.ingest('c10_archive_metric', { host: `host:${index % 4}` }, index * 100, index / 8);
    if (index % 8 === 7) await db.flush();
  }
  await db.flush();

  const checkpointDirectory = join(directory, 'direct-checkpoint');
  let injected = false;
  const originalCopyFile = fs.copyFile;
  const copyMock = t.mock.method(fs, 'copyFile', async (...args) => {
    if (!injected && String(args[0]) === join(store.dir, 'CURRENT')) {
      injected = true;
      throw new Error('Cycle 10 interrupted checkpoint after manifest publication');
    }
    return originalCopyFile(...args);
  });
  await assert.rejects(store.checkpoint(checkpointDirectory), /Cycle 10 interrupted checkpoint/u);
  copyMock.mock.restore();
  assert.equal(injected, true);
  assert.deepEqual(await fs.readdir(checkpointDirectory), [], 'failed checkpoints must remove copied files');
  const checkpoint = await store.checkpoint(checkpointDirectory);
  assert.ok(checkpoint.files.includes('CURRENT'));
  const checkpointStore = await LSMStore.open(checkpointDirectory, QUIET_LSM);
  opened.add(checkpointStore);
  assert.deepEqual(await collect(checkpointStore.scan(undefined, undefined, { prefix: 'c10:archive:' })), sortedModel(model));
  assert.equal((await new QueryExecutor(checkpointStore).execute('SELECT count(id) n FROM c10_archive_rows')).rows[0].n, 32);

  const full = await createFullBackup(store, db, join(directory, 'full'));
  assert.equal((await verifyBackup(full.directory)).valid, true);
  const fullModel = cloneModel(model);
  const fullSeries = flattenSeries(db.query([], 0, 4000));
  for (let index = 32; index < 68; index += 1) {
    const key = `c10:archive:${String(index % 19).padStart(2, '0')}`;
    if (index % 8 === 0) {
      await store.delete(key);
      model.delete(key);
    } else {
      const value = Buffer.from(`incremental:${index}:${random.int(1000)}`);
      await store.put(key, value);
      model.set(key, value);
    }
    await sql.execute('INSERT INTO c10_archive_rows (id, phase, payload) VALUES ($1, $2, $3)', [index, 'incremental', `row:${index}`]);
    await db.ingest('c10_archive_metric', { host: `host:${index % 4}` }, index * 100, -index / 7);
  }
  await db.flush();
  await store.compact({ full: true });
  const finalSeries = flattenSeries(db.query([], 0, 8000));

  const incrementalDirectory = join(directory, 'incremental');
  let raced = false;
  const originalRename = fs.rename;
  const renameMock = t.mock.method(fs, 'rename', async (from, to) => {
    if (!raced && String(to) === incrementalDirectory && String(from).includes('.backup-tmp')) {
      raced = true;
      await fs.mkdir(to, { recursive: true });
      await fs.writeFile(join(to, 'intruder.txt'), 'preserve external publication');
    }
    return originalRename(from, to);
  });
  await assert.rejects(createIncrementalBackup(store, db, full.directory, incrementalDirectory),
    /no longer empty|operation not permitted/iu);
  renameMock.mock.restore();
  assert.equal(raced, true);
  assert.equal(await fs.readFile(join(incrementalDirectory, 'intruder.txt'), 'utf8'), 'preserve external publication');
  await assertNoStaging(directory);
  await fs.rm(incrementalDirectory, { recursive: true });
  const incremental = await createIncrementalBackup(store, db, full.directory, incrementalDirectory);
  assert.equal((await verifyBackup(incremental.directory)).valid, true);

  const fullRestore = await restoreBackup(full.directory, join(directory, 'restored-full'));
  const fullStore = await LSMStore.open(fullRestore.lsmDir, QUIET_LSM);
  const fullDb = await TSDB.open(fullRestore.tsdbDir, QUIET_TSDB);
  opened.add(fullStore);
  opened.add(fullDb);
  assert.deepEqual(await collect(fullStore.scan(undefined, undefined, { prefix: 'c10:archive:' })), sortedModel(fullModel));
  assert.deepEqual(flattenSeries(fullDb.query([], 0, 8000)), fullSeries);
  assert.equal((await new QueryExecutor(fullStore).execute('SELECT count(id) n FROM c10_archive_rows')).rows[0].n, 32);

  const finalRestore = await restoreBackup(incremental.directory, join(directory, 'restored-incremental'));
  const finalStore = await LSMStore.open(finalRestore.lsmDir, QUIET_LSM);
  const finalDb = await TSDB.open(finalRestore.tsdbDir, QUIET_TSDB);
  opened.add(finalStore);
  opened.add(finalDb);
  assert.deepEqual(await collect(finalStore.scan(undefined, undefined, { prefix: 'c10:archive:' })), sortedModel(model));
  assert.deepEqual(flattenSeries(finalDb.query([], 0, 8000)), finalSeries);
  assert.equal((await new QueryExecutor(finalStore).execute('SELECT count(id) n FROM c10_archive_rows')).rows[0].n, 68);
  const latest = new Map();
  for (const series of finalSeries) {
    const sample = series.samples.filter(([timestamp]) => timestamp <= 6700).at(-1);
    if (sample !== undefined) latest.set(JSON.stringify(series.labels), sample[1]);
  }
  const expectedSum = [...latest.values()].reduce((sum, value) => sum + value, 0);
  assert.equal(Number((await new PromQLExecutor(finalDb, { lookbackMs: 100_000 })
    .executeInstant('sum(c10_archive_metric)', { time: 6700 })).result[0].value[1]), expectedSum);
  await finalStore.put('c10:archive:restore-only', 'independent');
  assert.equal(await store.get('c10:archive:restore-only'), null);
  await assertNoStaging(directory);
});

/** @param {Array<{ id: string, score: number }>} text @param {Array<{ id: string, distance: number }>} vector */
function naiveFusion(text, vector) {
  const fused = new Map();
  const add = (entry, source, rank) => {
    const current = fused.get(entry.id) ?? { id: entry.id, score: 0, textRank: null, vectorRank: null };
    current.score += (source === 'text' ? 2 : 1) / (17 + rank);
    current[`${source}Rank`] = rank;
    fused.set(entry.id, current);
  };
  [...text].sort((left, right) => right.score - left.score || compareDocumentIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'text', index + 1));
  [...vector].sort((left, right) => left.distance - right.distance || compareDocumentIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'vector', index + 1));
  return [...fused.values()].sort((left, right) => right.score - left.score || compareDocumentIds(left.id, right.id));
}

test('live column replacement isolates readers while hybrid checkpoints retain the published generation', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'column-generations');
  let engine = await AegisEngine.open(join(directory, 'engine'), {
    lsm: { ...QUIET_LSM, writeBufferSize: 400, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB,
    cdc: true,
    search: { stem: false, stopwords: false },
    vectors: { dimension: 3, metric: 'euclidean', M: 6, efConstruction: 70, efSearch: 512, seed: SEED },
    rtree: { maxEntries: 4, minEntries: 2 },
  });
  let restoredEngine = null;
  t.after(async () => {
    await restoredEngine?.close().catch(() => undefined);
    await engine.close().catch(() => undefined);
  });
  assert.ok(engine.search instanceof BM25Index);
  assert.ok(engine.vectors instanceof HNSWIndex);
  assert.ok(engine.graph instanceof GraphStore);
  assert.ok(engine.rtree instanceof RTree);
  const random = freshRandom();
  const root = 'c10:hybrid:root';
  const documents = new Map();
  engine.graph.addVertex(root, 'Root', { seed: SEED });
  for (let index = 0; index < 48; index += 1) {
    const id = `c10:document:${String(index).padStart(2, '0')}`;
    const document = {
      text: index % 11 === 0 ? `unique token${index}` : `shared token${index % 6}`,
      vector: [index / 12 + random.next(), index % 5 - 2, random.next() * 2 - 1],
      active: index % 4 !== 0,
      group: index % 3,
      bbox: [index - 20, index % 7 - 3, index - 19, index % 7 - 2],
    };
    documents.set(id, document);
    await engine.store.put(id, JSON.stringify(document));
    const metadata = { active: document.active, group: document.group };
    engine.search.addDocument(id, document.text, metadata);
    engine.vectors.upsert(id, document.vector, metadata);
    engine.graph.addVertex(id, 'Document', metadata);
    engine.graph.addEdge(`c10:edge:${id}`, root, id, 'LINK');
    engine.rtree.insert(document.bbox, { id, ...metadata });
  }

  const rowsFor = (version) => [...documents].map(([id, document]) => ({
    id, version, active: document.active, group: document.group,
    score: document.vector[0] + version * 1000, text: document.text,
  })).sort((left, right) => left.id.localeCompare(right.id));
  const schema = { id: 'string', version: 'int32', active: 'bool', group: 'int32', score: 'float64', text: 'string' };
  const initialRows = rowsFor(0);
  await engine.writeColumnFile('generations.agcf', schema, initialRows, {
    rowGroupSize: 11, pageSize: 3, bloomFilters: true,
  });
  const oldReader = await engine.openColumnFile('generations.agcf');
  assert.ok(oldReader instanceof ColumnFileReader);
  const replacementRows = rowsFor(1);
  const oldScans = Array.from({ length: 24 }, (_, index) => oldReader.scan({
    predicate: async (row) => {
      await delay(1);
      return row.group === index % 3;
    },
    columns: ['id', 'version', 'score'], offset: 1, limit: 5,
  }).then((rows) => assert.deepEqual(rows, initialRows.filter((row) => row.group === index % 3)
    .slice(1, 6).map(({ id, version, score }) => ({ id, version, score })))));
  await Promise.all([
    engine.writeColumnFile('generations.agcf', schema, replacementRows, {
      rowGroupSize: 13, pageSize: 4, bloomFilters: true,
    }),
    ...oldScans,
  ]);
  assert.deepEqual(await oldReader.scan({ columns: ['id', 'version'], limit: 8 }),
    initialRows.slice(0, 8).map(({ id, version }) => ({ id, version })));
  const currentReader = await engine.openColumnFile('generations.agcf');
  assert.deepEqual(await currentReader.scan(), replacementRows);
  assert.equal(await currentReader.verifyChecksum(), true);

  const originalRename = fs.rename;
  let failedPublication = false;
  const renameMock = t.mock.method(fs, 'rename', async (from, to) => {
    if (!failedPublication && String(to) === oldReader.path) {
      failedPublication = true;
      throw new Error('Cycle 10 injected column publication failure');
    }
    return originalRename(from, to);
  });
  await assert.rejects(engine.writeColumnFile('generations.agcf', schema, rowsFor(2), {
    rowGroupSize: 7, pageSize: 2,
  }), /Cycle 10 injected column publication failure/u);
  renameMock.mock.restore();
  assert.equal(failedPublication, true);
  assert.deepEqual(await oldReader.scan({ columns: ['version'], limit: 3 }), [{ version: 0 }, { version: 0 }, { version: 0 }]);
  assert.deepEqual(await currentReader.scan({ columns: ['version'], limit: 3 }), [{ version: 1 }, { version: 1 }, { version: 1 }]);
  assert.equal(engine.columns.stats().writers, 0);
  await assertNoStaging(engine.paths.columns);

  const eligible = new Set([...documents].filter(([id, document]) => document.active
    && document.group !== 2 && document.bbox[0] <= 18 && document.bbox[2] >= -10
    && document.bbox[1] <= 3 && document.bbox[3] >= -3).map(([id]) => id));
  assert.ok(eligible.size >= 5);
  const query = [1.5, -0.25, 0.5];
  const vectorModel = [...documents].filter(([id]) => eligible.has(id)).map(([id, document]) => ({
    id, distance: euclideanDistance(query, Float32Array.from(document.vector)),
  }));
  assert.deepEqual(engine.vectors.search(query, {
    k: engine.vectors.size, efSearch: 512, filter: (_metadata, id) => eligible.has(id),
  }).map((entry) => entry.id), [...vectorModel].sort((left, right) => left.distance - right.distance
    || compareDocumentIds(left.id, right.id)).map((entry) => entry.id));
  const hybrid = new HybridQuery({
    bm25: engine.search, vector: engine.vectors, geo: engine.rtree, graph: engine.graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 17, weights: { text: 2, vector: 1 },
  });
  const request = {
    text: 'shared', vector: query,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    predicate: (metadata) => metadata.active && metadata.group !== 2,
    geo: { bbox: [-10, -3, 18, 3] },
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
  }

  const checkpoint = await engine.checkpoint(join(directory, 'checkpoint'));
  assert.ok(checkpoint.files.includes('columns/generations.agcf'));
  await engine.close();
  restoredEngine = await AegisEngine.open(join(directory, 'checkpoint'), {
    lsm: QUIET_LSM, tsdb: QUIET_TSDB, cdc: true,
  });
  const restoredHybrid = new HybridQuery({
    bm25: restoredEngine.search, vector: restoredEngine.vectors,
    geo: restoredEngine.rtree, graph: restoredEngine.graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 17, weights: { text: 2, vector: 1 },
  });
  assert.deepEqual(restoredHybrid.query(request).results, actual.results);
  const restoredReader = await restoredEngine.openColumnFile('generations.agcf');
  assert.deepEqual(await restoredReader.scan(), replacementRows);
  assert.equal(await restoredReader.verifyChecksum(), true);
  assert.ok(restoredEngine.cdc.read().some((event) => String(event.key).startsWith('c10:document:')));
  await restoredReader.close();
  assert.equal(restoredEngine.columns.stats().readers, 0);
});

test('Raft CAS retry after leader crash is idempotent before SQL LSM and CDC materialization', { timeout: 120000 }, async (t) => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 5,
    dropRate: 0.02,
    duplicateRate: 0.16,
    reorderProbability: 0.4,
    electionTimeoutMs: [30, 65],
    heartbeatIntervalMs: 7,
    snapshotThreshold: 3,
    maxEntriesPerAppend: 1,
  });
  let leader = simulator.waitForLeader({ timeoutMs: 4000 });
  const retryOperation = {
    clientId: 'c10:ambiguous-client', type: 'cas', key: 'c10:raft:ambiguous',
    arg: { expected: null, value: { attempt: 1, seed: SEED } },
  };
  const retryId = simulator.propose(leader.id, retryOperation);
  const proposalDeadline = simulator.time + 1000;
  while (!simulator.pendingOperations.has(retryId)) {
    assert.ok(simulator.time < proposalDeadline && simulator.queue.nextTime !== null);
    simulator.step();
  }
  simulator.crashNode(leader.id);
  simulator.scheduleRestart(leader.id, 35);
  leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const duplicate = leader.propose({ opId: retryId, ...retryOperation });
  assert.equal(duplicate.ok, true);
  const retryResult = simulator.waitForCommit(retryId, { timeoutMs: 6000 });
  assert.equal(retryResult.ok, true);
  assert.equal(retryResult.result, true, 'a retried CAS must return its original successful outcome');

  for (let index = 0; index < 24; index += 1) {
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
    const key = `c10:raft:${index % 9}`;
    const type = index % 10 === 9 ? 'delete' : 'put';
    const operation = simulator.propose(leader.id, {
      clientId: `c10:client:${index % 4}`, type, key,
      arg: type === 'put' ? { index, payload: `value:${index}:${SEED}` } : undefined,
    });
    assert.equal(simulator.waitForCommit(operation, { timeoutMs: 6000 }).ok, true);
  }
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  leader = simulator.waitForLeader({ timeoutMs: 6000 });
  waitForAllApplied(simulator, simulator.nodes.get(leader.id).commitIndex);
  assert.deepEqual(simulator.verifySafety(), {
    ok: true, electionSafety: true, logMatching: true, stateMachineSafety: true, leaderCompleteness: true,
  });
  assert.equal(checkLinearizability(simulator.history).ok, true);
  assert.ok(simulator.network.stats.duplicated > 0);
  assert.ok(simulator.network.stats.reordered > 0);
  const replicated = simulator.stateMachines.get(leader.id).getState();
  for (const id of simulator.nodeIds) {
    const stateMachine = simulator.stateMachines.get(id);
    assert.deepEqual(stateMachine.getState(), replicated);
    assert.equal(stateMachine.operations.get(retryId).result, true);
  }
  assert.ok([...simulator.persistedStates.values()].some((state) => state.snapshot !== null));

  const directory = await temporaryDirectory(t, 'raft-retry-materialization');
  let engine = await AegisEngine.open(join(directory, 'engine'), {
    lsm: { ...QUIET_LSM, writeBufferSize: 320, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB,
    cdc: true,
    search: false,
    graph: false,
    vectors: false,
    rtree: false,
  });
  t.after(() => engine.close().catch(() => undefined));
  const sequence = await engine.writeBatch(Object.entries(replicated).map(([key, value]) => ({
    type: 'put', key, value: JSON.stringify(value),
  })), { transactionId: 'c10:raft:retry' });
  const events = engine.cdc.read().filter((event) => event.transactionId === 'c10:raft:retry');
  assert.equal(events.length, Object.keys(replicated).length);
  assert.ok(events.every((event) => event.metadata.sequence === sequence));
  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c10_raft_retry (state_key TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  for (const [key, value] of Object.entries(replicated)) {
    await sql.execute('INSERT INTO c10_raft_retry (state_key, payload) VALUES ($1, $2)', [key, JSON.stringify(value)]);
  }
  const expectedRows = Object.entries(replicated).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({ state_key: key, payload: JSON.stringify(value) }));
  await Promise.all([engine.store.compact({ full: true }), ...Array.from({ length: 32 }, (_, index) => {
    const key = Object.keys(replicated)[index % Object.keys(replicated).length];
    return engine.store.get(key).then((value) => assert.deepEqual(JSON.parse(value.toString()), replicated[key]));
  })]);
  await engine.close();
  engine = await AegisEngine.open(join(directory, 'engine'), {
    lsm: QUIET_LSM, tsdb: QUIET_TSDB, cdc: true,
    search: false, graph: false, vectors: false, rtree: false,
  });
  assert.deepEqual((await new QueryExecutor(engine.store).execute('SELECT state_key, payload FROM c10_raft_retry ORDER BY state_key')).rows, expectedRows);
  for (const [key, value] of Object.entries(replicated)) {
    assert.deepEqual(JSON.parse((await engine.store.get(key)).toString()), value);
  }
  assert.equal(engine.cdc.read().filter((event) => event.transactionId === 'c10:raft:retry').length, events.length);
  await assertNoStaging(directory);
});
