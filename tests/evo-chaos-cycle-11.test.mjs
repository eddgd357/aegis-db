import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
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

const SEED = 203667;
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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c11-${name}-`));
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

class Cycle11RESPClient {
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
        waiter.reject(new Error('Cycle 11 RESP socket closed'));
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
    return new Cycle11RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 11 RESP reply'));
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
      waiter.reject(new Error('Cycle 11 RESP client closed'));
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

test('seed 203667 CDC state-write failures roll back every event type before exact replica replay', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'cdc-insert-atomicity');
  const cdcPath = join(directory, 'changes.jsonl');
  let log = new CDCLog({ filePath: cdcPath, syncOnWrite: true });
  let store = await LSMStore.open(join(directory, 'replica-lsm'), {
    ...QUIET_LSM, writeBufferSize: 280, maxWalSize: 640, l0FileTrigger: 2,
  });
  let tree = await BPlusTree.open(join(directory, 'replica-tree.agb'), { bufferCapacity: 1 });
  t.after(async () => {
    log.close();
    await tree.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = freshRandom();
  const model = new Map();
  for (let operation = 0; operation < 54; operation += 1) {
    const key = `key:${operation % 13}`;
    if (operation % 12 === 11) {
      log.delete(key, { timestamp: operation });
      model.delete(key);
    } else {
      const value = { operation, payload: `value:${operation}`, bytes: [0, 255, random.int(256)] };
      log.put(key, value, { timestamp: operation });
      model.set(key, value);
    }
  }

  const writeState = log._writeState;
  const cases = [
    {
      apply: () => log.put('c11:atomic:put', { seed: SEED, bytes: [0, 255] }, { timestamp: 100 }),
      commit: () => { model.set('c11:atomic:put', { seed: SEED, bytes: [0, 255] }); },
    },
    {
      apply: () => log.delete('key:3', { timestamp: 101 }),
      commit: () => { model.delete('key:3'); },
    },
    {
      apply: () => log.commitTransaction('c11:atomic:tx', { timestamp: 102, metadata: { seed: SEED } }),
      commit: () => undefined,
    },
  ];
  for (const [index, scenario] of cases.entries()) {
    const beforeEntries = log.entries;
    const beforeBytes = await fs.readFile(cdcPath);
    const beforeState = await fs.readFile(log.statePath);
    const beforeMetrics = log.metrics;
    const beforeLSN = log.lastLSN;
    log._writeState = function injectStateFailure() {
      throw new Error(`Cycle 11 injected CDC state failure ${index}`);
    };
    assert.throws(scenario.apply, new RegExp(`Cycle 11 injected CDC state failure ${index}`, 'u'));
    log._writeState = writeState;
    assert.deepEqual(log.entries, beforeEntries);
    assert.equal(log.lastLSN, beforeLSN);
    assert.deepEqual(log.metrics, beforeMetrics);
    assert.deepEqual(await fs.readFile(cdcPath), beforeBytes);
    assert.deepEqual(await fs.readFile(log.statePath), beforeState);
    const observer = new CDCLog(cdcPath);
    assert.deepEqual(observer.entries, beforeEntries);
    assert.equal(observer.lastLSN, beforeLSN);
    observer.close();
    const event = scenario.apply();
    assert.equal(event.lsn, beforeLSN + 1, 'a retry must reuse the rejected LSN');
    scenario.commit();
  }

  const keyFor = (key) => `c11:replica:${key}`;
  const apply = async (event) => {
    if (event.type === 'TX_COMMIT') return;
    const key = keyFor(event.key);
    if (event.type === 'DELETE') {
      await Promise.all([store.delete(key), tree.delete(key)]);
    } else {
      const value = Buffer.from(JSON.stringify(event.value));
      await Promise.all([store.put(key, value), tree.put(key, value)]);
    }
  };
  while (await log.consume('c11:consumer', apply, { limit: 6 }) > 0) {
  }
  assert.equal(log.offset('c11:consumer'), log.lastLSN);
  const expected = new Map([...model].map(([key, value]) => [keyFor(key), Buffer.from(JSON.stringify(value))]));
  const readers = Array.from({ length: 64 }, (_, index) => {
    const key = [...expected.keys()][index % expected.size];
    return Promise.all([store.get(key), tree.get(key)]).then(([stored, btree]) => {
      assert.deepEqual(stored, expected.get(key));
      assert.deepEqual(btree, expected.get(key));
    });
  });
  await Promise.all([store.compact({ full: true }), ...readers]);
  assert.deepEqual(await collect(store.scan()), sortedModel(expected));
  assert.deepEqual(await collect(tree.scan()), sortedModel(expected));
  assert.ok(tree.stats().bufferPool.size <= 1);

  const durableOffset = log.offset('c11:consumer');
  log.close();
  await Promise.all([store.close(), tree.close()]);
  log = new CDCLog({ filePath: cdcPath, syncOnWrite: true });
  store = await LSMStore.open(join(directory, 'replica-lsm'), QUIET_LSM);
  tree = await BPlusTree.open(join(directory, 'replica-tree.agb'), { bufferCapacity: 1 });
  assert.equal(log.offset('c11:consumer'), durableOffset);
  assert.equal(await log.consume('c11:consumer', apply), 0);
  assert.deepEqual(await collect(store.scan()), sortedModel(expected));
  assert.deepEqual(await collect(tree.scan()), sortedModel(expected));
  await assertNoStaging(directory);
});

test('pre-commit RPC and TSDB faults leave snapshots unchanged while readers survive eviction and rotation', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'precommit-protocol-recovery');
  const engineDirectory = join(directory, 'engine');
  let engine = await AegisEngine.open(engineDirectory, {
    lsm: { ...QUIET_LSM, writeBufferSize: 330, maxWalSize: 670, l0FileTrigger: 2 },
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
  resp = await Cycle11RESPClient.connect(engine.resp.port);
  const base = `http://127.0.0.1:${http.port}`;
  const random = freshRandom();
  const model = new Map();
  const latest = new Map();

  for (let batchIndex = 0; batchIndex < 12; batchIndex += 1) {
    const operations = Array.from({ length: 3 }, (_, offset) => {
      const key = `c11:protocol:${String((batchIndex * 5 + offset) % 17).padStart(2, '0')}`;
      return (batchIndex + offset) % 10 === 9 ? { type: 'delete', key } : {
        type: 'put', key, value: Buffer.from([batchIndex, offset, 0, 255, random.int(256)]),
      };
    });
    await rpc.batch(operations);
    for (const operation of operations) {
      if (operation.type === 'delete') {
        model.delete(operation.key);
        await engine.btree.delete(operation.key);
      } else {
        model.set(operation.key, operation.value);
        await engine.btree.put(operation.key, operation.value);
      }
    }
    const host = `host:${batchIndex % 3}`;
    const value = batchIndex / 5;
    latest.set(host, value);
    await engine.ingest('c11_protocol_metric', { host }, batchIndex * 100, value);
  }
  assert.equal(await resp.call('MSET', 'c11:protocol:resp:a', Buffer.alloc(0),
    'c11:protocol:resp:b', Buffer.from([13, 10, 0, 255])), 'OK');
  for (const key of ['c11:protocol:resp:a', 'c11:protocol:resp:b']) {
    const value = await engine.store.get(key);
    model.set(key, value);
    await engine.btree.put(key, value);
  }
  const httpValue = Buffer.from([255, 0, 13, 10, random.int(256)]);
  assert.equal((await jsonRequest(base, 'PUT', '/api/v1/kv/c11:protocol:http', {
    valueBase64: httpValue.toString('base64'),
  })).status, 200);
  model.set('c11:protocol:http', httpValue);
  await engine.btree.put('c11:protocol:http', httpValue);

  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c11_protocol_audit (id INT PRIMARY KEY, source TEXT)');
  await sql.execute('INSERT INTO c11_protocol_audit (id, source) VALUES ($1, $2)', [1, 'initial']);
  const historical = engine.store.createSnapshot();
  const historicalModel = cloneModel(model);
  const historicalSeries = flattenSeries(engine.tsdb.query([], 0, 5000));
  const failedOperations = [
    { type: 'put', key: 'c11:protocol:failed:a', value: Buffer.from([1, 2, 3]) },
    { type: 'put', key: 'c11:protocol:failed:b', value: Buffer.from([4, 5, 6]) },
    { type: 'delete', key: 'c11:protocol:00' },
  ];
  const previousSequence = engine.store.lastSequence;
  const previousCDCSize = engine.cdc.size;
  const append = engine.store.wal.append;
  engine.store.wal.append = async function rejectPreCommitBatch() {
    throw new Error('Cycle 11 injected pre-commit RPC WAL failure');
  };
  await assert.rejects(rpc.batch(failedOperations), /Cycle 11 injected pre-commit RPC WAL failure/u);
  engine.store.wal.append = append;
  assert.equal(engine.store.lastSequence, previousSequence);
  assert.equal(engine.cdc.size, previousCDCSize);
  for (const key of ['c11:protocol:failed:a', 'c11:protocol:failed:b']) {
    assert.equal(await engine.store.get(key), null);
    assert.equal(await engine.btree.get(key), null);
  }
  assert.deepEqual(await engine.store.get('c11:protocol:00', { snapshot: historical }),
    historicalModel.get('c11:protocol:00') ?? null);

  await rpc.batch(failedOperations);
  model.set('c11:protocol:failed:a', failedOperations[0].value);
  model.set('c11:protocol:failed:b', failedOperations[1].value);
  model.delete('c11:protocol:00');
  await engine.btree.put('c11:protocol:failed:a', failedOperations[0].value);
  await engine.btree.put('c11:protocol:failed:b', failedOperations[1].value);
  await engine.btree.delete('c11:protocol:00');

  const writeSamples = engine.tsdb._wal._write;
  engine.tsdb._wal._write = async function rejectPreCommitSample() {
    throw new Error('Cycle 11 injected pre-commit TSDB WAL failure');
  };
  await assert.rejects(engine.ingest('c11_protocol_metric', { host: 'failed' }, 1200, 999),
    /Cycle 11 injected pre-commit TSDB WAL failure/u);
  engine.tsdb._wal._write = writeSamples;
  assert.deepEqual(flattenSeries(engine.tsdb.query([], 0, 5000)), historicalSeries);
  latest.set('failed', -7.5);
  await engine.ingest('c11_protocol_metric', { host: 'failed' }, 1200, -7.5);

  const earlyStore = engine.store.scan(undefined, undefined, { prefix: 'c11:protocol:' });
  assert.equal((await earlyStore.next()).done, false);
  await earlyStore.return();
  const earlyTree = engine.btree.scan(undefined, undefined, { prefix: 'c11:protocol:' });
  assert.equal((await earlyTree.next()).done, false);
  await earlyTree.return();
  for (let index = 0; index < 14; index += 1) {
    const key = `c11:protocol:${String(index % 17).padStart(2, '0')}`;
    const value = Buffer.from(`shadow:${index}:${SEED}`);
    await engine.store.put(key, value);
    await engine.btree.put(key, value);
    model.set(key, value);
  }
  for (let round = 0; round < 6; round += 1) {
    const readers = Array.from({ length: 56 }, (_, reader) => {
      const key = [...model.keys()][(reader * 11 + round * 7) % model.size];
      return Promise.all([engine.store.get(key), engine.btree.get(key)]).then(([stored, btree]) => {
        assert.deepEqual(stored, model.get(key));
        assert.deepEqual(btree, model.get(key));
      });
    });
    await Promise.all([engine.store.compact({ full: round % 2 === 0 }), ...readers]);
    assert.ok(engine.btree.stats().bufferPool.size <= 1);
  }
  for (const [key, value] of historicalModel) {
    assert.deepEqual(await engine.store.get(key, { snapshot: historical }), value);
  }
  assert.deepEqual(await engine.store.get('c11:protocol:failed:a', { snapshot: historical }), null);
  engine.store.releaseSnapshot(historical);
  assert.deepEqual(await collect(engine.store.scan(undefined, undefined, { prefix: 'c11:protocol:' })), sortedModel(model));
  assert.deepEqual(await rpc.scan({ prefix: 'c11:protocol:', limit: 1000 }), sortedModel(model));
  const expectedSum = [...latest.values()].reduce((sum, value) => sum + value, 0);
  const promql = new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 });
  assert.equal(Number((await promql.executeInstant('sum(c11_protocol_metric)', { time: 1200 })).result[0].value[1]), expectedSum);
  assert.equal((await sql.execute('SELECT count(id) n FROM c11_protocol_audit')).rows[0].n, 1);
  const cdcSize = engine.cdc.size;

  await rpc.close();
  rpc = null;
  resp.close();
  resp = null;
  await engine.close();
  engine = await AegisEngine.open(engineDirectory, {
    lsm: QUIET_LSM, tsdb: QUIET_TSDB, btree: { bufferCapacity: 1 }, cdc: true,
  });
  assert.deepEqual(await collect(engine.store.scan(undefined, undefined, { prefix: 'c11:protocol:' })), sortedModel(model));
  for (const [key, value] of model) assert.deepEqual(await engine.btree.get(key), value);
  assert.equal(engine.cdc.size, cdcSize);
  assert.equal((await new QueryExecutor(engine.store).execute('SELECT count(id) n FROM c11_protocol_audit')).rows[0].n, 1);
  assert.equal(Number((await new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 })
    .executeInstant('sum(c11_protocol_metric)', { time: 1200 })).result[0].value[1]), expectedSum);
  await assertNoStaging(directory);
});

test('interrupted three-generation restore replays exact LSM SQL TSDB and PromQL state after compaction', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'chained-restore-interruption');
  const store = await LSMStore.open(join(directory, 'source-lsm'), {
    ...QUIET_LSM, writeBufferSize: 300, maxWalSize: 640, l0FileTrigger: 2,
  });
  const db = await TSDB.open(join(directory, 'source-tsdb'), QUIET_TSDB);
  const opened = new Set();
  t.after(async () => {
    for (const resource of opened) await resource.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = freshRandom();
  const sql = new QueryExecutor(store, { batchSize: 4 });
  await sql.execute('CREATE TABLE c11_restore_rows (id INT PRIMARY KEY, phase INT, payload TEXT)');
  const model = new Map();
  const mutate = async (index, phase) => {
    const key = `c11:restore:${String(index % 23).padStart(2, '0')}`;
    if (index > 0 && index % 11 === 0) {
      await store.delete(key);
      model.delete(key);
    } else {
      const value = Buffer.from([index & 255, phase, 0, 255, random.int(256)]);
      await store.put(key, value);
      model.set(key, value);
    }
    await sql.execute('INSERT INTO c11_restore_rows (id, phase, payload) VALUES ($1, $2, $3)', [
      index, phase, `row:${index}:${SEED}`,
    ]);
    await db.ingest('c11_restore_metric', { host: `host:${index % 4}`, phase: String(phase) }, index * 100, index / (phase + 3));
    if (index % 9 === 8) await db.flush();
  };

  for (let index = 0; index < 30; index += 1) await mutate(index, 0);
  await db.flush();
  const fullModel = cloneModel(model);
  const fullSeries = flattenSeries(db.query([], 0, 10_000));
  const fullRows = (await sql.execute('SELECT id, phase, payload FROM c11_restore_rows ORDER BY id')).rows;
  const full = await createFullBackup(store, db, join(directory, 'full'));
  assert.equal((await verifyBackup(full.directory)).valid, true);

  for (let index = 30; index < 58; index += 1) await mutate(index, 1);
  await db.flush();
  const firstModel = cloneModel(model);
  const firstSeries = flattenSeries(db.query([], 0, 10_000));
  const firstIncremental = await createIncrementalBackup(store, db, full.directory, join(directory, 'incremental-1'));
  assert.equal((await verifyBackup(firstIncremental.directory)).valid, true);

  for (let index = 58; index < 88; index += 1) await mutate(index, 2);
  await db.flush();
  await Promise.all([store.compact({ full: true }), db.compact()]);
  const finalSeries = flattenSeries(db.query([], 0, 10_000));
  const finalRows = (await sql.execute('SELECT id, phase, payload FROM c11_restore_rows ORDER BY id')).rows;
  const readers = Array.from({ length: 80 }, (_, index) => {
    const key = [...model.keys()][index % model.size];
    return store.get(key).then((value) => assert.deepEqual(value, model.get(key)));
  });
  const [secondIncremental] = await Promise.all([
    createIncrementalBackup(store, db, firstIncremental.directory, join(directory, 'incremental-2')),
    ...readers,
  ]);
  assert.equal((await verifyBackup(secondIncremental.directory)).valid, true);

  const rejectedDirectory = join(directory, 'restore-rejected');
  const originalRename = fs.rename;
  let injected = false;
  const renameMock = t.mock.method(fs, 'rename', async (from, to) => {
    if (!injected && basename(String(to)) === 'CURRENT' && String(to).includes('.restore-rejected.')) {
      injected = true;
      throw new Error('Cycle 11 interrupted restore after incremental replay began');
    }
    return originalRename(from, to);
  });
  await assert.rejects(restoreBackup(secondIncremental.directory, rejectedDirectory),
    /Cycle 11 interrupted restore/u);
  renameMock.mock.restore();
  assert.equal(injected, true);
  await assert.rejects(fs.stat(rejectedDirectory), { code: 'ENOENT' });
  assert.equal((await fs.readdir(directory)).some((name) => name.includes('.backup-tmp')), false);
  assert.equal((await verifyBackup(secondIncremental.directory)).valid, true, 'a failed restore must not consume its chain');

  const openRestore = async (backup, name) => {
    const restored = await restoreBackup(backup.directory, join(directory, name));
    const restoredStore = await LSMStore.open(restored.lsmDir, QUIET_LSM);
    const restoredDb = await TSDB.open(restored.tsdbDir, QUIET_TSDB);
    opened.add(restoredStore);
    opened.add(restoredDb);
    return { restored, restoredStore, restoredDb };
  };
  const fullPoint = await openRestore(full, 'restored-full');
  assert.deepEqual(await collect(fullPoint.restoredStore.scan(undefined, undefined, { prefix: 'c11:restore:' })), sortedModel(fullModel));
  assert.deepEqual(flattenSeries(fullPoint.restoredDb.query([], 0, 10_000)), fullSeries);
  assert.deepEqual((await new QueryExecutor(fullPoint.restoredStore)
    .execute('SELECT id, phase, payload FROM c11_restore_rows ORDER BY id')).rows, fullRows);

  const firstPoint = await openRestore(firstIncremental, 'restored-incremental-1');
  assert.deepEqual(await collect(firstPoint.restoredStore.scan(undefined, undefined, { prefix: 'c11:restore:' })), sortedModel(firstModel));
  assert.deepEqual(flattenSeries(firstPoint.restoredDb.query([], 0, 10_000)), firstSeries);
  assert.equal((await new QueryExecutor(firstPoint.restoredStore)
    .execute('SELECT count(id) n FROM c11_restore_rows')).rows[0].n, 58);

  const finalPoint = await openRestore(secondIncremental, 'restore-rejected');
  assert.deepEqual(await collect(finalPoint.restoredStore.scan(undefined, undefined, { prefix: 'c11:restore:' })), sortedModel(model));
  assert.deepEqual(flattenSeries(finalPoint.restoredDb.query([], 0, 10_000)), finalSeries);
  assert.deepEqual((await new QueryExecutor(finalPoint.restoredStore)
    .execute('SELECT id, phase, payload FROM c11_restore_rows ORDER BY id')).rows, finalRows);
  const latest = new Map();
  for (const series of finalSeries) {
    const sample = series.samples.filter(([timestamp]) => timestamp <= 8700).at(-1);
    if (sample !== undefined) latest.set(JSON.stringify(series.labels), sample[1]);
  }
  const expectedSum = [...latest.values()].reduce((sum, value) => sum + value, 0);
  assert.equal(Number((await new PromQLExecutor(finalPoint.restoredDb, { lookbackMs: 100_000 })
    .executeInstant('sum(c11_restore_metric)', { time: 8700 })).result[0].value[1]), expectedSum);
  await finalPoint.restoredStore.put('c11:restore:independent', 'restored-only');
  assert.equal(await store.get('c11:restore:independent'), null);
  await assertNoStaging(directory);
});

/** @param {Array<{ id: string, score: number }>} text @param {Array<{ id: string, distance: number }>} vector */
function naiveFusion(text, vector) {
  const fused = new Map();
  const add = (entry, source, rank) => {
    const current = fused.get(entry.id) ?? { id: entry.id, score: 0, textRank: null, vectorRank: null };
    current.score += (source === 'text' ? 3 : 2) / (19 + rank);
    current[`${source}Rank`] = rank;
    fused.set(entry.id, current);
  };
  [...text].sort((left, right) => right.score - left.score || compareDocumentIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'text', index + 1));
  [...vector].sort((left, right) => left.distance - right.distance || compareDocumentIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'vector', index + 1));
  return [...fused.values()].sort((left, right) => right.score - left.score || compareDocumentIds(left.id, right.id));
}

test('active column publication checkpoints one CDC watermark while hybrid readers keep their generation', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'checkpoint-cdc-watermark');
  let engine = await AegisEngine.open(join(directory, 'engine'), {
    lsm: { ...QUIET_LSM, writeBufferSize: 390, l0FileTrigger: 2 },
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
  const root = 'c11:hybrid:root';
  const documents = new Map();
  engine.graph.addVertex(root, 'Root', { seed: SEED });
  for (let index = 0; index < 54; index += 1) {
    const id = `c11:document:${String(index).padStart(2, '0')}`;
    const document = {
      text: index % 13 === 0 ? `unique token${index}` : `shared token${index % 7}`,
      vector: [index / 14 + random.next(), index % 6 - 2.5, random.next() * 2 - 1],
      active: index % 5 !== 0,
      group: index % 4,
      bbox: [index - 22, index % 8 - 4, index - 21, index % 8 - 3],
    };
    documents.set(id, document);
    await engine.store.put(id, JSON.stringify(document));
    const metadata = { active: document.active, group: document.group };
    engine.search.addDocument(id, document.text, metadata);
    engine.vectors.upsert(id, document.vector, metadata);
    engine.graph.addVertex(id, 'Document', metadata);
    engine.graph.addEdge(`c11:edge:${id}`, root, id, 'LINK');
    engine.rtree.insert(document.bbox, { id, ...metadata });
  }
  await engine.ingest('c11_checkpoint_metric', { host: 'base' }, 100, 2.5);

  const eligible = new Set([...documents].filter(([id, document]) => document.active
    && document.group !== 3 && document.bbox[0] <= 20 && document.bbox[2] >= -12
    && document.bbox[1] <= 3 && document.bbox[3] >= -4).map(([id]) => id));
  assert.ok(eligible.size >= 6);
  const query = [1.4, -0.375, 0.625];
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
    rrfK: 19, weights: { text: 3, vector: 2 },
  });
  const request = {
    text: 'shared', vector: query,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    predicate: (metadata) => metadata.active && metadata.group !== 3,
    geo: { bbox: [-12, -4, 20, 3] },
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

  const rowsFor = (version) => [...documents].map(([id, document]) => ({
    id, version, active: document.active, group: document.group,
    score: document.vector[0] + version * 1000, text: document.text,
  })).sort((left, right) => left.id.localeCompare(right.id));
  const schema = { id: 'string', version: 'int32', active: 'bool', group: 'int32', score: 'float64', text: 'string' };
  const initialRows = rowsFor(0);
  const replacementRows = rowsFor(1);
  await engine.writeColumnFile('watermark.agcf', schema, initialRows, {
    rowGroupSize: 11, pageSize: 3, bloomFilters: true,
  });
  const oldReader = await engine.openColumnFile('watermark.agcf');
  assert.ok(oldReader instanceof ColumnFileReader);
  const writer = await engine.createColumnWriter('watermark.agcf', schema, {
    rowGroupSize: 13, pageSize: 4, bloomFilters: true,
  });
  writer.addRows(replacementRows);
  const entered = deferred();
  const release = deferred();
  const finish = writer.finish.bind(writer);
  writer.finish = async function holdCheckpointAtColumnPublication() {
    entered.resolve();
    await release.promise;
    return finish();
  };
  const checkpointPromise = engine.checkpoint(join(directory, 'checkpoint'));
  await entered.promise;
  const afterValue = Buffer.from([0, 255, SEED & 255]);
  const afterSequencePromise = engine.store.put('c11:checkpoint:after', afterValue);
  const afterSamplePromise = engine.ingest('c11_checkpoint_metric', { host: 'after' }, 200, 999);
  const oldScans = Array.from({ length: 20 }, (_, index) => oldReader.scan({
    predicate: async (row) => {
      await delay(1);
      return row.group === index % 4;
    },
    columns: ['id', 'version', 'score'], offset: 1, limit: 4,
  }).then((rows) => assert.deepEqual(rows, initialRows.filter((row) => row.group === index % 4)
    .slice(1, 5).map(({ id, version, score }) => ({ id, version, score })))));
  const afterSequence = await afterSequencePromise;
  await afterSamplePromise;
  release.resolve();
  const [checkpoint] = await Promise.all([checkpointPromise, ...oldScans]);
  assert.ok(checkpoint.sequence < afterSequence);
  assert.deepEqual(await engine.store.get('c11:checkpoint:after'), afterValue);
  assert.ok(engine.cdc.read().some((event) => event.key === 'c11:checkpoint:after'));
  assert.deepEqual(await oldReader.scan({ columns: ['version'], limit: 4 }), Array.from({ length: 4 }, () => ({ version: 0 })));
  const currentReader = await engine.openColumnFile('watermark.agcf');
  assert.deepEqual(await currentReader.scan(), replacementRows);
  assert.equal(await currentReader.verifyChecksum(), true);
  await Promise.all([oldReader.close(), currentReader.close()]);

  await engine.close();
  restoredEngine = await AegisEngine.open(join(directory, 'checkpoint'), {
    lsm: QUIET_LSM, tsdb: QUIET_TSDB, cdc: true,
  });
  assert.equal(await restoredEngine.store.get('c11:checkpoint:after'), null);
  assert.equal(restoredEngine.cdc.read().some((event) => event.key === 'c11:checkpoint:after'), false,
    'checkpoint CDC must not contain writes newer than its LSM snapshot');
  assert.ok(restoredEngine.cdc.read().every((event) => !Number.isSafeInteger(event.metadata?.sequence)
    || event.metadata.sequence <= checkpoint.sequence));
  assert.deepEqual(flattenSeries(restoredEngine.tsdb.query([], 0, 1000)), [{
    labels: { __name__: 'c11_checkpoint_metric', host: 'base' }, samples: [[100, 2.5]],
  }]);
  const restoredHybrid = new HybridQuery({
    bm25: restoredEngine.search, vector: restoredEngine.vectors,
    geo: restoredEngine.rtree, graph: restoredEngine.graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 19, weights: { text: 3, vector: 2 },
  });
  assert.deepEqual(restoredHybrid.query(request).results, actual.results);
  const restoredReader = await restoredEngine.openColumnFile('watermark.agcf');
  assert.deepEqual(await restoredReader.scan(), replacementRows);
  assert.equal(await restoredReader.verifyChecksum(), true);
  await restoredReader.close();
  assert.equal(restoredEngine.columns.stats().readers, 0);
  await assertNoStaging(directory);
});

test('rolling Raft restarts preserve linearizable mixed reads before atomic CDC SQL and LSM materialization', { timeout: 120000 }, async (t) => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 5,
    dropRate: 0.02,
    duplicateRate: 0.15,
    reorderProbability: 0.42,
    electionTimeoutMs: [31, 68],
    heartbeatIntervalMs: 7,
    snapshotThreshold: 2,
    maxEntriesPerAppend: 1,
  });
  let leader = simulator.waitForLeader({ timeoutMs: 4000 });
  let readCount = 0;
  let casCount = 0;
  for (let index = 0; index < 34; index += 1) {
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
    if (index % 3 === 0) {
      const follower = simulator.nodeIds.filter((id) => id !== leader.id && simulator.running.has(id))[index % 2];
      simulator.crashNode(follower);
      simulator.scheduleRestart(follower, 24 + index);
    }
    if (index === 12 || index === 27) {
      simulator.crashNode(leader.id);
      simulator.scheduleRestart(leader.id, 42);
      leader = simulator.waitForLeader({ timeoutMs: 6000 });
    }
    const followers = simulator.nodeIds.filter((id) => id !== leader.id && simulator.running.has(id));
    if (followers.length > 0 && index % 4 === 1) simulator.dropLink(leader.id, followers[index % followers.length]);
    const key = `c11:raft:${index % 11}`;
    const type = index % 11 === 10 ? 'get' : index % 9 === 8 ? 'delete' : index % 7 === 6 ? 'cas' : 'put';
    const current = simulator.stateMachines.get(leader.id).get(key);
    const arg = type === 'put' ? { index, payload: `value:${index}:${SEED}` }
      : type === 'cas' ? { expected: current ?? null, value: { index, payload: `cas:${index}:${SEED}` } } : undefined;
    const operation = simulator.propose(leader.id, {
      clientId: `c11:rolling-client:${index % 5}`, type, key, arg,
    });
    const result = simulator.waitForCommit(operation, { timeoutMs: 6000 });
    assert.equal(result.ok, true, `operation ${index}`);
    if (type === 'get') readCount += 1;
    if (type === 'cas') casCount += 1;
    simulator.healAll();
  }
  assert.ok(readCount >= 2);
  assert.ok(casCount >= 3);
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const final = simulator.propose(leader.id, {
    clientId: 'c11:rolling-final', type: 'put', key: 'c11:raft:final', arg: { seed: SEED },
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
  for (const id of simulator.nodeIds) {
    assert.deepEqual(simulator.stateMachines.get(id).getState(), replicated);
  }

  const directory = await temporaryDirectory(t, 'rolling-raft-materialization');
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
    type: 'put', key, value: JSON.stringify(value),
  })), { transactionId: 'c11:rolling-raft' });
  const events = engine.cdc.read().filter((event) => event.transactionId === 'c11:rolling-raft');
  assert.equal(events.length, Object.keys(replicated).length);
  assert.ok(events.every((event) => event.metadata.sequence === sequence));
  for (const [key, value] of Object.entries(replicated)) {
    await engine.btree.put(key, JSON.stringify(value));
  }
  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c11_rolling_raft (state_key TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  let row = 0;
  for (const [key, value] of Object.entries(replicated)) {
    await sql.execute('INSERT INTO c11_rolling_raft (state_key, payload) VALUES ($1, $2)', [key, JSON.stringify(value)]);
    await engine.ingest('c11_raft_metric', { shard: `shard:${row % 3}` }, row * 100, Number(value.index ?? -1));
    row += 1;
  }
  const expectedRows = Object.entries(replicated).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({ state_key: key, payload: JSON.stringify(value) }));
  const expectedSeries = flattenSeries(engine.tsdb.query([], 0, 10_000));
  const readers = Array.from({ length: 64 }, (_, index) => {
    const key = Object.keys(replicated)[index % Object.keys(replicated).length];
    return Promise.all([engine.store.get(key), engine.btree.get(key)]).then(([stored, btree]) => {
      assert.deepEqual(JSON.parse(stored.toString()), replicated[key]);
      assert.deepEqual(JSON.parse(btree.toString()), replicated[key]);
    });
  });
  await Promise.all([engine.store.compact({ full: true }), ...readers]);
  assert.ok(engine.btree.stats().bufferPool.size <= 1);
  const cdcSize = engine.cdc.size;
  await engine.close();
  engine = await AegisEngine.open(join(directory, 'engine'), {
    lsm: QUIET_LSM, tsdb: QUIET_TSDB, btree: { bufferCapacity: 1 }, cdc: true,
    search: false, graph: false, vectors: false, rtree: false,
  });
  assert.deepEqual((await new QueryExecutor(engine.store)
    .execute('SELECT state_key, payload FROM c11_rolling_raft ORDER BY state_key')).rows, expectedRows);
  assert.deepEqual(flattenSeries(engine.tsdb.query([], 0, 10_000)), expectedSeries);
  assert.equal(engine.cdc.size, cdcSize);
  assert.equal(engine.cdc.read().filter((event) => event.transactionId === 'c11:rolling-raft').length, events.length);
  for (const [key, value] of Object.entries(replicated)) {
    assert.deepEqual(JSON.parse((await engine.store.get(key)).toString()), value);
    assert.deepEqual(JSON.parse((await engine.btree.get(key)).toString()), value);
  }
  await assertNoStaging(directory);
});
