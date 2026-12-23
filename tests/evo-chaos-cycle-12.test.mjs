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

const SEED = 203764;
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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c12-${name}-`));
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

class Cycle12RESPClient {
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
        waiter.reject(new Error('Cycle 12 RESP socket closed'));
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
    return new Cycle12RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 12 RESP reply'));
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
      waiter.reject(new Error('Cycle 12 RESP client closed'));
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

test('seed 203764 rejected protocol and batch writes preserve snapshots while listeners restart independently', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'protocol-isolation');
  const engineDirectory = join(directory, 'engine');
  let engine = await AegisEngine.open(engineDirectory, {
    lsm: { ...QUIET_LSM, writeBufferSize: 340, maxWalSize: 690, l0FileTrigger: 2 },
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
  resp = await Cycle12RESPClient.connect(engine.resp.port);
  const base = `http://127.0.0.1:${http.port}`;
  const random = freshRandom();
  const model = new Map();

  for (let batchIndex = 0; batchIndex < 14; batchIndex += 1) {
    const operations = Array.from({ length: 4 }, (_, offset) => {
      const key = `c12:protocol:${String((batchIndex * 3 + offset) % 19).padStart(2, '0')}`;
      return (batchIndex + offset) % 12 === 11 ? { type: 'delete', key } : {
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
    await engine.ingest('c12_protocol_metric', { host: `host:${batchIndex % 3}` }, batchIndex * 100, batchIndex / 4);
  }
  assert.equal(await resp.call('MSET', 'c12:protocol:resp:a', Buffer.alloc(0),
    'c12:protocol:resp:b', Buffer.from([13, 10, 0, 255])), 'OK');
  for (const key of ['c12:protocol:resp:a', 'c12:protocol:resp:b']) {
    const value = await engine.store.get(key);
    model.set(key, value);
    await engine.btree.put(key, value);
  }
  const httpValue = Buffer.from([255, 0, 13, 10, random.int(256)]);
  assert.equal((await jsonRequest(base, 'PUT', '/api/v1/kv/c12:protocol:http', {
    valueBase64: httpValue.toString('base64'),
  })).status, 200);
  model.set('c12:protocol:http', httpValue);
  await engine.btree.put('c12:protocol:http', httpValue);

  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c12_protocol_audit (id INT PRIMARY KEY, source TEXT)');
  await sql.execute('INSERT INTO c12_protocol_audit (id, source) VALUES ($1, $2)', [1, 'initial']);
  const historical = engine.store.createSnapshot();
  const historicalModel = cloneModel(model);
  const historicalSeries = flattenSeries(engine.tsdb.query([], 0, 5000));
  const previousSequence = engine.store.lastSequence;
  const previousCDCSize = engine.cdc.size;

  await assert.rejects(rpc.batch([
    { type: 'put', key: 'c12:protocol:rejected:rpc:a', value: Buffer.from([1]) },
    { type: 'invalid', key: 'c12:protocol:rejected:rpc:b' },
  ]), /put or delete/iu);
  const malformedMset = await resp.call('MSET', 'c12:protocol:rejected:resp', Buffer.from([2]), 'orphan');
  assert.ok(malformedMset instanceof Error);
  assert.match(malformedMset.message, /argument|arity|number/iu);
  assert.equal((await jsonRequest(base, 'PUT', '/api/v1/kv/c12:protocol:rejected:http', {
    valueBase64: 'not-base64',
  })).status, 400);
  await assert.rejects(sql.execute('INSERT INTO c12_protocol_audit (id, source) VALUES ($1, $2)', [1, 'duplicate']), /primary|unique|duplicate/iu);
  await assert.rejects(engine.tsdb.ingestBatch([
    { metric: 'c12_protocol_metric', labels: { host: 'rejected' }, timestamp: 1400, value: 100 },
    { metric: 'c12_protocol_metric', labels: { host: 'invalid' }, timestamp: 1401, value: Number.NaN },
  ]), /finite|value/iu);

  assert.equal(engine.store.lastSequence, previousSequence);
  assert.equal(engine.cdc.size, previousCDCSize);
  for (const key of ['c12:protocol:rejected:rpc:a', 'c12:protocol:rejected:rpc:b',
    'c12:protocol:rejected:resp', 'c12:protocol:rejected:http']) {
    assert.equal(await engine.store.get(key), null);
    assert.equal(await engine.btree.get(key), null);
  }
  assert.deepEqual(flattenSeries(engine.tsdb.query([], 0, 5000)), historicalSeries);
  assert.equal((await sql.execute('SELECT count(id) n FROM c12_protocol_audit')).rows[0].n, 1);
  for (const [key, value] of historicalModel) {
    assert.deepEqual(await engine.store.get(key, { snapshot: historical }), value);
  }

  const retryValue = Buffer.from([0, 255, 12, random.int(256)]);
  await rpc.batch([{ type: 'put', key: 'c12:protocol:rejected:rpc:a', value: retryValue }]);
  model.set('c12:protocol:rejected:rpc:a', retryValue);
  await engine.btree.put('c12:protocol:rejected:rpc:a', retryValue);
  assert.equal(await resp.call('SET', 'c12:protocol:rejected:resp', Buffer.from([3, 0, 255])), 'OK');
  const respValue = await engine.store.get('c12:protocol:rejected:resp');
  model.set('c12:protocol:rejected:resp', respValue);
  await engine.btree.put('c12:protocol:rejected:resp', respValue);
  assert.equal((await jsonRequest(base, 'PUT', '/api/v1/kv/c12:protocol:rejected:http', {
    valueBase64: Buffer.from([4, 0, 255]).toString('base64'),
  })).status, 200);
  model.set('c12:protocol:rejected:http', Buffer.from([4, 0, 255]));
  await engine.btree.put('c12:protocol:rejected:http', Buffer.from([4, 0, 255]));
  await engine.ingest('c12_protocol_metric', { host: 'rejected' }, 1400, -2.5);
  await sql.execute('INSERT INTO c12_protocol_audit (id, source) VALUES ($1, $2)', [2, 'retry']);
  engine.store.releaseSnapshot(historical);

  resp.close();
  await engine.stopRESP();
  resp = null;
  assert.deepEqual(await rpc.get('c12:protocol:rejected:rpc:a'), retryValue);
  assert.equal((await jsonRequest(base, 'GET', '/api/v1/kv/c12:protocol:rejected:http')).status, 200);
  await engine.startRESP({ port: 0 });
  resp = await Cycle12RESPClient.connect(engine.resp.port);
  assert.deepEqual(await resp.call('GET', 'c12:protocol:rejected:resp'), Buffer.from([3, 0, 255]));

  for (let round = 0; round < 6; round += 1) {
    const readers = Array.from({ length: 56 }, (_, reader) => {
      const key = [...model.keys()][(reader * 13 + round * 7) % model.size];
      return Promise.all([engine.store.get(key), engine.btree.get(key)]).then(([stored, tree]) => {
        assert.deepEqual(stored, model.get(key));
        assert.deepEqual(tree, model.get(key));
      });
    });
    await Promise.all([round % 2 === 0 ? engine.store.flush() : engine.store.compact({ full: true }), ...readers]);
    assert.ok(engine.btree.stats().bufferPool.size <= 1);
  }
  assert.deepEqual(await collect(engine.store.scan(undefined, undefined, { prefix: 'c12:protocol:' })), sortedModel(model));
  assert.deepEqual(await rpc.scan({ prefix: 'c12:protocol:', limit: 1000 }), sortedModel(model));
  assert.equal(engine.cdc.read().filter((event) => String(event.key).startsWith('c12:protocol:rejected:')).length, 3);
  const latest = new Map();
  for (const series of flattenSeries(engine.tsdb.query([], 0, 5000))) {
    latest.set(JSON.stringify(series.labels), series.samples.at(-1)[1]);
  }
  const expectedSum = [...latest.values()].reduce((sum, value) => sum + value, 0);
  assert.equal(Number((await new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 })
    .executeInstant('sum(c12_protocol_metric)', { time: 1400 })).result[0].value[1]), expectedSum);

  await rpc.close();
  rpc = null;
  resp.close();
  resp = null;
  await engine.close();
  engine = await AegisEngine.open(engineDirectory, {
    lsm: QUIET_LSM, tsdb: QUIET_TSDB, btree: { bufferCapacity: 1 }, cdc: true,
  });
  assert.deepEqual(await collect(engine.store.scan(undefined, undefined, { prefix: 'c12:protocol:' })), sortedModel(model));
  for (const [key, value] of model) assert.deepEqual(await engine.btree.get(key), value);
  assert.equal((await new QueryExecutor(engine.store).execute('SELECT count(id) n FROM c12_protocol_audit')).rows[0].n, 2);
  assert.equal(Number((await new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 })
    .executeInstant('sum(c12_protocol_metric)', { time: 1400 })).result[0].value[1]), expectedSum);
  await assertNoStaging(directory);
});

test('automatic CDC retention failures roll back durable insertions before exact replica replay', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'cdc-auto-retention');
  const cdcPath = join(directory, 'changes.jsonl');
  let log = new CDCLog({ filePath: cdcPath, syncOnWrite: true, maxEntries: 48 });
  let store = await LSMStore.open(join(directory, 'replica-lsm'), {
    ...QUIET_LSM, writeBufferSize: 290, maxWalSize: 650, l0FileTrigger: 2,
  });
  let tree = await BPlusTree.open(join(directory, 'replica-tree.agb'), { bufferCapacity: 1 });
  t.after(async () => {
    log.close();
    await tree.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = freshRandom();
  const model = new Map();
  const keyFor = (key) => `c12:retained:${key}`;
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

  for (let operation = 0; operation < 48; operation += 1) {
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
  while (await log.consume('c12:consumer', apply, { limit: 7 }) > 0) {
  }
  assert.equal(log.offset('c12:consumer'), log.lastLSN);

  const cases = [
    {
      apply: () => log.put('c12:auto:put', { seed: SEED, bytes: [0, 255] }, { timestamp: 100 }),
      commit: () => { model.set('c12:auto:put', { seed: SEED, bytes: [0, 255] }); },
    },
    {
      apply: () => log.delete('key:3', { timestamp: 101 }),
      commit: () => { model.delete('key:3'); },
    },
    {
      apply: () => log.commitTransaction('c12:auto:tx', { timestamp: 102, metadata: { seed: SEED } }),
      commit: () => undefined,
    },
  ];
  const rewrite = log._rewriteEvents;
  for (const [index, scenario] of cases.entries()) {
    const beforeEntries = log.entries;
    const beforeBytes = await fs.readFile(cdcPath);
    const beforeState = await fs.readFile(log.statePath);
    const beforeMetrics = log.metrics;
    const beforeLSN = log.lastLSN;
    log._rewriteEvents = function injectAutomaticRetentionFailure() {
      throw new Error(`Cycle 12 injected automatic retention failure ${index}`);
    };
    assert.throws(scenario.apply, new RegExp(`Cycle 12 injected automatic retention failure ${index}`, 'u'));
    log._rewriteEvents = rewrite;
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
    assert.equal(await log.consume('c12:consumer', apply), 1);
  }

  for (let operation = 51; operation < 96; operation += 1) {
    const key = `key:${operation % 17}`;
    if (operation % 10 === 9) {
      log.delete(key, { timestamp: operation });
      model.delete(key);
    } else {
      const value = { operation, payload: `later:${operation}`, bytes: [255, 0, random.int(256)] };
      log.put(key, value, { timestamp: operation });
      model.set(key, value);
    }
    if (operation % 3 === 0) await log.consume('c12:consumer', apply, { limit: 3 });
  }
  while (await log.consume('c12:consumer', apply, { limit: 5 }) > 0) {
  }
  assert.equal(log.offset('c12:consumer'), log.lastLSN);
  assert.ok(log.size <= 48);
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

  const retained = log.entries;
  const durableOffset = log.offset('c12:consumer');
  log.close();
  await Promise.all([store.close(), tree.close()]);
  log = new CDCLog({ filePath: cdcPath, syncOnWrite: true, maxEntries: 48 });
  store = await LSMStore.open(join(directory, 'replica-lsm'), QUIET_LSM);
  tree = await BPlusTree.open(join(directory, 'replica-tree.agb'), { bufferCapacity: 1 });
  assert.deepEqual(log.entries, retained);
  assert.equal(log.offset('c12:consumer'), durableOffset);
  assert.equal(await log.consume('c12:consumer', apply), 0);
  assert.deepEqual(await collect(store.scan()), sortedModel(expected));
  assert.deepEqual(await collect(tree.scan()), sortedModel(expected));
  await assertNoStaging(directory);
});

test('interrupted incremental append restores clean destinations and exact historical generations', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'append-restore-interruption');
  const store = await LSMStore.open(join(directory, 'source-lsm'), QUIET_LSM);
  const db = await TSDB.open(join(directory, 'source-tsdb'), QUIET_TSDB);
  const opened = new Set();
  t.after(async () => {
    for (const resource of opened) await resource.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = freshRandom();
  const sql = new QueryExecutor(store, { batchSize: 4 });
  await sql.execute('CREATE TABLE c12_append_rows (id INT PRIMARY KEY, phase INT, payload TEXT)');
  const model = new Map();
  const mutate = async (index, phase) => {
    const key = `c12:append:${String(index % 21).padStart(2, '0')}`;
    if (index > 0 && index % 12 === 0) {
      await store.delete(key);
      model.delete(key);
    } else {
      const value = Buffer.from([index & 255, phase, 0, 255, random.int(256)]);
      await store.put(key, value);
      model.set(key, value);
    }
    await sql.execute('INSERT INTO c12_append_rows (id, phase, payload) VALUES ($1, $2, $3)', [
      index, phase, `row:${index}:${SEED}`,
    ]);
    await db.ingest('c12_append_metric', { host: `host:${index % 4}`, phase: String(phase) }, index * 100, index / (phase + 4));
  };

  for (let index = 0; index < 28; index += 1) await mutate(index, 0);
  await db.flush();
  const fullModel = cloneModel(model);
  const fullSeries = flattenSeries(db.query([], 0, 10_000));
  const fullRows = (await sql.execute('SELECT id, phase, payload FROM c12_append_rows ORDER BY id')).rows;
  const full = await createFullBackup(store, db, join(directory, 'full'));
  assert.equal((await verifyBackup(full.directory)).valid, true);

  for (let index = 28; index < 55; index += 1) await mutate(index, 1);
  const firstModel = cloneModel(model);
  const firstSeries = flattenSeries(db.query([], 0, 10_000));
  const firstIncremental = await createIncrementalBackup(store, db, full.directory, join(directory, 'incremental-1'));
  assert.equal((await verifyBackup(firstIncremental.directory)).valid, true);
  assert.ok(firstIncremental.files.some((entry) => entry.mode === 'append' && entry.path === 'tsdb/head.wal'),
    'the first incremental must exercise TSDB WAL suffix replay');

  for (let index = 55; index < 82; index += 1) await mutate(index, 2);
  await db.flush();
  await store.flush();
  await Promise.all([store.compact({ full: true }), db.compact()]);
  const finalSeries = flattenSeries(db.query([], 0, 10_000));
  const finalRows = (await sql.execute('SELECT id, phase, payload FROM c12_append_rows ORDER BY id')).rows;
  const readers = Array.from({ length: 64 }, (_, index) => {
    const key = [...model.keys()][index % model.size];
    return store.get(key).then((value) => assert.deepEqual(value, model.get(key)));
  });
  const [secondIncremental] = await Promise.all([
    createIncrementalBackup(store, db, firstIncremental.directory, join(directory, 'incremental-2')),
    ...readers,
  ]);
  assert.equal((await verifyBackup(secondIncremental.directory)).valid, true);

  const rejectedDirectory = join(directory, 'restore-append-interrupted');
  let injected = false;
  const originalOpen = fs.open;
  const openMock = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    const handle = await originalOpen(path, flags, ...rest);
    if (!injected && flags === 'r+' && String(path).includes('.restore-append-interrupted.')
      && String(path).endsWith('.wal')) {
      const write = handle.write.bind(handle);
      handle.write = async (...args) => {
        if (!injected) {
          injected = true;
          const partial = Math.max(1, Math.floor(args[2] / 2));
          await write(args[0], args[1], partial, args[3]);
          throw new Error('Cycle 12 interrupted incremental WAL append');
        }
        return write(...args);
      };
    }
    return handle;
  });
  await assert.rejects(restoreBackup(firstIncremental.directory, rejectedDirectory),
    /Cycle 12 interrupted incremental WAL append/u);
  openMock.mock.restore();
  assert.equal(injected, true);
  await assert.rejects(fs.stat(rejectedDirectory), { code: 'ENOENT' });
  assert.equal((await fs.readdir(directory)).some((name) => name.includes('.backup-tmp')), false);
  assert.equal((await verifyBackup(firstIncremental.directory)).valid, true);

  const openRestore = async (backup, name) => {
    const restored = await restoreBackup(backup.directory, join(directory, name));
    const restoredStore = await LSMStore.open(restored.lsmDir, QUIET_LSM);
    const restoredDb = await TSDB.open(restored.tsdbDir, QUIET_TSDB);
    opened.add(restoredStore);
    opened.add(restoredDb);
    return { restored, restoredStore, restoredDb };
  };
  const fullPoint = await openRestore(full, 'restored-full');
  assert.deepEqual(await collect(fullPoint.restoredStore.scan(undefined, undefined, { prefix: 'c12:append:' })), sortedModel(fullModel));
  assert.deepEqual(flattenSeries(fullPoint.restoredDb.query([], 0, 10_000)), fullSeries);
  assert.deepEqual((await new QueryExecutor(fullPoint.restoredStore)
    .execute('SELECT id, phase, payload FROM c12_append_rows ORDER BY id')).rows, fullRows);

  const firstPoint = await openRestore(firstIncremental, 'restore-append-interrupted');
  assert.deepEqual(await collect(firstPoint.restoredStore.scan(undefined, undefined, { prefix: 'c12:append:' })), sortedModel(firstModel));
  assert.deepEqual(flattenSeries(firstPoint.restoredDb.query([], 0, 10_000)), firstSeries);
  assert.equal((await new QueryExecutor(firstPoint.restoredStore).execute('SELECT count(id) n FROM c12_append_rows')).rows[0].n, 55);

  const finalPoint = await openRestore(secondIncremental, 'restored-final');
  assert.deepEqual(await collect(finalPoint.restoredStore.scan(undefined, undefined, { prefix: 'c12:append:' })), sortedModel(model));
  assert.deepEqual(flattenSeries(finalPoint.restoredDb.query([], 0, 10_000)), finalSeries);
  assert.deepEqual((await new QueryExecutor(finalPoint.restoredStore)
    .execute('SELECT id, phase, payload FROM c12_append_rows ORDER BY id')).rows, finalRows);
  const latest = new Map();
  for (const series of finalSeries) {
    const sample = series.samples.filter(([timestamp]) => timestamp <= 8100).at(-1);
    if (sample !== undefined) latest.set(JSON.stringify(series.labels), sample[1]);
  }
  const expectedSum = [...latest.values()].reduce((sum, value) => sum + value, 0);
  assert.equal(Number((await new PromQLExecutor(finalPoint.restoredDb, { lookbackMs: 100_000 })
    .executeInstant('sum(c12_append_metric)', { time: 8100 })).result[0].value[1]), expectedSum);

  opened.delete(finalPoint.restoredStore);
  await finalPoint.restoredStore.close();
  const reopenedStore = await LSMStore.open(finalPoint.restored.lsmDir, QUIET_LSM);
  opened.add(reopenedStore);
  assert.deepEqual(await collect(reopenedStore.scan(undefined, undefined, { prefix: 'c12:append:' })), sortedModel(model));
  await reopenedStore.put('c12:append:independent', 'restored-only');
  assert.equal(await store.get('c12:append:independent'), null);
  await assertNoStaging(directory);
});

/** @param {Array<{ id: string, score: number }>} text @param {Array<{ id: string, distance: number }>} vector */
function naiveFusion(text, vector) {
  const fused = new Map();
  const add = (entry, source, rank) => {
    const current = fused.get(entry.id) ?? { id: entry.id, score: 0, textRank: null, vectorRank: null };
    current.score += (source === 'text' ? 3 : 2) / (23 + rank);
    current[`${source}Rank`] = rank;
    fused.set(entry.id, current);
  };
  [...text].sort((left, right) => right.score - left.score || compareDocumentIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'text', index + 1));
  [...vector].sort((left, right) => left.distance - right.distance || compareDocumentIds(left.id, right.id))
    .forEach((entry, index) => add(entry, 'vector', index + 1));
  return [...fused.values()].sort((left, right) => right.score - left.score || compareDocumentIds(left.id, right.id));
}

test('coordinated checkpoints freeze all hybrid indexes before concurrent mutations and column replacement', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'auxiliary-generations');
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
  const root = 'c12:hybrid:root';
  const documents = new Map();
  engine.graph.addVertex(root, 'Root', { seed: SEED });
  for (let index = 0; index < 54; index += 1) {
    const id = `c12:document:${String(index).padStart(2, '0')}`;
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
    engine.graph.addEdge(`c12:edge:${id}`, root, id, 'LINK');
    engine.rtree.insert(document.bbox, { id, ...metadata });
  }
  await engine.ingest('c12_auxiliary_metric', { host: 'base' }, 100, 3.5);

  const query = [1.4, -0.375, 0.625];
  const request = {
    text: 'shared', vector: query,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    predicate: (metadata) => metadata.active && metadata.group !== 3,
    geo: { bbox: [-12, -4, 20, 3] },
    graph: { start: root, hops: 1, edgeLabels: ['LINK'] },
  };
  const expectedFor = (model) => {
    const eligible = new Set([...model].filter(([id, document]) => document.active
      && document.group !== 3 && document.bbox[0] <= 20 && document.bbox[2] >= -12
      && document.bbox[1] <= 3 && document.bbox[3] >= -4).map(([id]) => id));
    const textModel = [...model].filter(([id, document]) => eligible.has(id) && document.text.includes('shared'))
      .map(([id, document]) => ({ id, score: document.text.length / 100 }));
    const vectorModel = [...model].filter(([id]) => eligible.has(id)).map(([id, document]) => ({
      id, distance: euclideanDistance(query, Float32Array.from(document.vector)),
    }));
    return naiveFusion(textModel, vectorModel);
  };
  const hybrid = new HybridQuery({
    bm25: engine.search, vector: engine.vectors, geo: engine.rtree, graph: engine.graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 23, weights: { text: 3, vector: 2 },
  });
  const actualFor = () => hybrid.query(request).results;
  const initialExpected = expectedFor(documents);
  const initialActual = actualFor();
  assert.deepEqual(initialActual.map((entry) => entry.id), initialExpected.map((entry) => entry.id));

  const rowsFor = (model, version) => [...model].map(([id, document]) => ({
    id, version, active: document.active, group: document.group,
    score: document.vector[0] + version * 1000, text: document.text,
  })).sort((left, right) => left.id.localeCompare(right.id));
  const schema = { id: 'string', version: 'int32', active: 'bool', group: 'int32', score: 'float64', text: 'string' };
  const initialRows = rowsFor(documents, 0);
  await engine.writeColumnFile('generations.agcf', schema, initialRows, {
    rowGroupSize: 11, pageSize: 3, bloomFilters: true,
  });
  const oldReader = await engine.openColumnFile('generations.agcf');
  assert.ok(oldReader instanceof ColumnFileReader);

  const entered = deferred();
  const release = deferred();
  const saveGraph = engine.graph.save.bind(engine.graph);
  engine.graph.save = async function holdAuxiliaryCheckpoint(path, options) {
    entered.resolve();
    await release.promise;
    return saveGraph(path, options);
  };
  const checkpointPromise = engine.checkpoint(join(directory, 'checkpoint'));
  await entered.promise;
  const mutatedDocuments = new Map([...documents].map(([id, document]) => [id, { ...document, vector: [...document.vector], bbox: [...document.bbox] }]));
  for (const [index, [id, previous]] of [...documents].entries()) {
    if (index % 6 !== 0) continue;
    const current = mutatedDocuments.get(id);
    current.active = !current.active;
    current.group = (current.group + 1) % 4;
    current.text = current.active ? `shared revised token${index}` : `unique revised token${index}`;
    current.vector = [current.vector[0] + 2, -current.vector[1], current.vector[2] + 0.5];
    const previousMetadata = { active: previous.active, group: previous.group };
    const metadata = { active: current.active, group: current.group };
    engine.search.addDocument(id, current.text, metadata);
    engine.vectors.upsert(id, current.vector, metadata);
    engine.graph.updateVertex(id, metadata);
    engine.rtree.remove({ id, ...previousMetadata }, previous.bbox);
    engine.rtree.insert(current.bbox, { id, ...metadata });
  }
  release.resolve();
  const checkpoint = await checkpointPromise;
  engine.graph.save = saveGraph;
  const mutatedExpected = expectedFor(mutatedDocuments);
  const mutatedActual = actualFor();
  assert.deepEqual(mutatedActual.map((entry) => entry.id), mutatedExpected.map((entry) => entry.id));
  assert.notDeepEqual(mutatedActual.map((entry) => entry.id), initialActual.map((entry) => entry.id));

  const replacementRows = rowsFor(mutatedDocuments, 1);
  const oldScans = Array.from({ length: 20 }, (_, index) => oldReader.scan({
    predicate: async (row) => {
      await delay(1);
      return row.group === index % 4;
    },
    columns: ['id', 'version', 'score'], offset: 1, limit: 4,
  }).then((rows) => assert.deepEqual(rows, initialRows.filter((row) => row.group === index % 4)
    .slice(1, 5).map(({ id, version, score }) => ({ id, version, score })))));
  await Promise.all([
    engine.writeColumnFile('generations.agcf', schema, replacementRows, {
      rowGroupSize: 13, pageSize: 4, bloomFilters: true,
    }),
    ...oldScans,
  ]);
  assert.deepEqual(await oldReader.scan({ columns: ['version'], limit: 4 }), Array.from({ length: 4 }, () => ({ version: 0 })));
  const currentReader = await engine.openColumnFile('generations.agcf');
  assert.deepEqual(await currentReader.scan(), replacementRows);

  const failedCheckpoint = join(directory, 'failed-checkpoint');
  const originalRename = fs.rename;
  let injected = false;
  const renameMock = t.mock.method(fs, 'rename', async (from, to) => {
    if (!injected && basename(String(to)) === 'rtree.json' && String(to).includes('.failed-checkpoint.')) {
      injected = true;
      throw new Error('Cycle 12 injected late auxiliary publication failure');
    }
    return originalRename(from, to);
  });
  await assert.rejects(engine.checkpoint(failedCheckpoint), /Cycle 12 injected late auxiliary publication failure/u);
  renameMock.mock.restore();
  assert.equal(injected, true);
  await assert.rejects(fs.stat(failedCheckpoint), { code: 'ENOENT' });
  assert.deepEqual(actualFor(), mutatedActual);
  await Promise.all([oldReader.close(), currentReader.close()]);

  await engine.close();
  restoredEngine = await AegisEngine.open(join(directory, 'checkpoint'), {
    lsm: QUIET_LSM, tsdb: QUIET_TSDB, cdc: true,
  });
  const restoredHybrid = new HybridQuery({
    bm25: restoredEngine.search, vector: restoredEngine.vectors,
    geo: restoredEngine.rtree, graph: restoredEngine.graph,
    candidateLimit: Number.POSITIVE_INFINITY, limit: Number.POSITIVE_INFINITY,
    rrfK: 23, weights: { text: 3, vector: 2 },
  });
  assert.deepEqual(restoredHybrid.query(request).results, initialActual);
  for (const [index, entry] of initialActual.entries()) {
    assert.equal(entry.textRank, initialExpected[index].textRank);
    assert.equal(entry.vectorRank, initialExpected[index].vectorRank);
    assert.ok(Math.abs(entry.score - initialExpected[index].score) <= 1e-12);
  }
  const restoredReader = await restoredEngine.openColumnFile('generations.agcf');
  assert.deepEqual(await restoredReader.scan(), initialRows);
  assert.equal(await restoredReader.verifyChecksum(), true);
  await restoredReader.close();
  assert.deepEqual(flattenSeries(restoredEngine.tsdb.query([], 0, 1000)), [{
    labels: { __name__: 'c12_auxiliary_metric', host: 'base' }, samples: [[100, 3.5]],
  }]);
  assert.equal(restoredEngine.cdc.read().every((event) => !Number.isSafeInteger(event.metadata?.sequence)
    || event.metadata.sequence <= checkpoint.sequence), true);

  const suppliedSearch = restoredEngine.search;
  const suppliedGraph = restoredEngine.graph;
  const suppliedVectors = restoredEngine.vectors;
  const customEngine = await AegisEngine.open(join(directory, 'custom-engine'), {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    rtree: false,
    search: {
      search: (...args) => suppliedSearch.search(...args),
      save: (path) => suppliedSearch.save(path),
    },
    graph: {
      addVertex: (...args) => suppliedGraph.addVertex(...args),
      save: (path) => suppliedGraph.save(path),
    },
    vectors: {
      add: (...args) => suppliedVectors.add(...args),
      save: (path) => suppliedVectors.save(path),
    },
  });
  const customCheckpoint = await customEngine.checkpoint(join(directory, 'custom-checkpoint'));
  assert.ok(customCheckpoint.files.includes('search.agbm'));
  assert.ok(customCheckpoint.files.includes('graph.agpg'));
  assert.ok(customCheckpoint.files.includes('vectors.aghw'));
  await customEngine.close();
  await assertNoStaging(directory);
});

test('ambiguous Raft put and delete retries stay idempotent across snapshots before unified materialization', { timeout: 120000 }, async (t) => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 5,
    dropRate: 0.02,
    duplicateRate: 0.16,
    reorderProbability: 0.44,
    electionTimeoutMs: [30, 66],
    heartbeatIntervalMs: 7,
    snapshotThreshold: 2,
    maxEntriesPerAppend: 1,
  });
  let leader = simulator.waitForLeader({ timeoutMs: 4000 });
  const retry = async (operation) => {
    const id = simulator.propose(leader.id, operation);
    const deadline = simulator.time + 1000;
    while (!simulator.pendingOperations.has(id)) {
      assert.ok(simulator.time < deadline && simulator.queue.nextTime !== null);
      simulator.step();
    }
    const previousLeader = leader.id;
    simulator.crashNode(previousLeader);
    simulator.scheduleRestart(previousLeader, 38);
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
    const duplicate = leader.propose({ opId: id, ...operation });
    assert.equal(duplicate.ok, true);
    const result = simulator.waitForCommit(id, { timeoutMs: 6000 });
    assert.equal(result.ok, true);
    assert.equal(simulator.history.filter((entry) => entry.opId === id).length, 1);
    return { id, duplicate, result };
  };

  const putOperation = {
    clientId: 'c12:ambiguous-put', type: 'put', key: 'c12:raft:ambiguous',
    arg: { attempt: 1, seed: SEED },
  };
  const putRetry = await retry(putOperation);
  assert.deepEqual(putRetry.result.result, putOperation.arg);
  const setup = simulator.propose(leader.id, {
    clientId: 'c12:delete-setup', type: 'put', key: 'c12:raft:deleted', arg: { setup: true },
  });
  assert.equal(simulator.waitForCommit(setup, { timeoutMs: 6000 }).ok, true);
  const deleteOperation = { clientId: 'c12:ambiguous-delete', type: 'delete', key: 'c12:raft:deleted' };
  const deleteRetry = await retry(deleteOperation);
  assert.equal(deleteRetry.result.result, true);

  for (let index = 0; index < 28; index += 1) {
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
    if (index % 4 === 0) {
      const follower = simulator.nodeIds.filter((id) => id !== leader.id && simulator.running.has(id))[index % 2];
      simulator.crashNode(follower);
      simulator.scheduleRestart(follower, 25 + index);
    }
    const key = `c12:raft:${index % 9}`;
    const type = index % 11 === 10 ? 'get' : index % 9 === 8 ? 'delete' : index % 7 === 6 ? 'cas' : 'put';
    const current = simulator.stateMachines.get(leader.id).get(key);
    const arg = type === 'put' ? { index, payload: `value:${index}:${SEED}` }
      : type === 'cas' ? { expected: current ?? null, value: { index, payload: `cas:${index}:${SEED}` } } : undefined;
    const operation = simulator.propose(leader.id, {
      clientId: `c12:retry-client:${index % 5}`, type, key, arg,
    });
    assert.equal(simulator.waitForCommit(operation, { timeoutMs: 6000 }).ok, true, `operation ${index}`);
    simulator.healAll();
  }
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const duplicateDelete = leader.propose({ opId: deleteRetry.id, ...deleteOperation });
  assert.equal(duplicateDelete.ok, true);
  waitForAllApplied(simulator, duplicateDelete.index);
  assert.equal(simulator.stateMachines.get(leader.id).get('c12:raft:deleted'), null);
  assert.equal(simulator.stateMachines.get(leader.id).operations.get(deleteRetry.id).result, true);
  const final = simulator.propose(leader.id, {
    clientId: 'c12:retry-final', type: 'put', key: 'c12:raft:final', arg: { seed: SEED },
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
  assert.deepEqual(replicated['c12:raft:ambiguous'], putOperation.arg);
  assert.equal(Object.hasOwn(replicated, 'c12:raft:deleted'), false);
  for (const id of simulator.nodeIds) {
    const stateMachine = simulator.stateMachines.get(id);
    assert.deepEqual(stateMachine.getState(), replicated);
    assert.deepEqual(stateMachine.operations.get(putRetry.id).result, putOperation.arg);
    assert.equal(stateMachine.operations.get(deleteRetry.id).result, true);
  }

  const directory = await temporaryDirectory(t, 'ambiguous-raft-materialization');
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
  })), { transactionId: 'c12:ambiguous-raft' });
  const events = engine.cdc.read().filter((event) => event.transactionId === 'c12:ambiguous-raft');
  assert.equal(events.length, Object.keys(replicated).length);
  assert.ok(events.every((event) => event.metadata.sequence === sequence));
  for (const [key, value] of Object.entries(replicated)) await engine.btree.put(key, JSON.stringify(value));
  const sql = new QueryExecutor(engine.store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c12_ambiguous_raft (state_key TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  let row = 0;
  for (const [key, value] of Object.entries(replicated)) {
    await sql.execute('INSERT INTO c12_ambiguous_raft (state_key, payload) VALUES ($1, $2)', [key, JSON.stringify(value)]);
    await engine.ingest('c12_ambiguous_metric', { shard: `shard:${row % 3}` }, row * 100, Number(value.index ?? -1));
    row += 1;
  }
  const expectedRows = Object.entries(replicated).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({ state_key: key, payload: JSON.stringify(value) }));
  const expectedSeries = flattenSeries(engine.tsdb.query([], 0, 10_000));
  const readers = Array.from({ length: 64 }, (_, index) => {
    const key = Object.keys(replicated)[index % Object.keys(replicated).length];
    return Promise.all([engine.store.get(key), engine.btree.get(key)]).then(([stored, tree]) => {
      assert.deepEqual(JSON.parse(stored.toString()), replicated[key]);
      assert.deepEqual(JSON.parse(tree.toString()), replicated[key]);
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
    .execute('SELECT state_key, payload FROM c12_ambiguous_raft ORDER BY state_key')).rows, expectedRows);
  assert.deepEqual(flattenSeries(engine.tsdb.query([], 0, 10_000)), expectedSeries);
  assert.equal(engine.cdc.size, cdcSize);
  assert.equal(engine.cdc.read().filter((event) => event.transactionId === 'c12:ambiguous-raft').length, events.length);
  for (const [key, value] of Object.entries(replicated)) {
    assert.deepEqual(JSON.parse((await engine.store.get(key)).toString()), value);
    assert.deepEqual(JSON.parse((await engine.btree.get(key)).toString()), value);
  }
  await assertNoStaging(directory);
});
