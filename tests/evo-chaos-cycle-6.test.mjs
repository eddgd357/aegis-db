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
import { createFullBackup, createIncrementalBackup, restoreBackup, verifyBackup } from '../src/ops/backup.mjs';
import { HybridQuery, expandGraph } from '../src/query/hybrid-query.mjs';
import { QueryExecutor } from '../src/query/executor.mjs';
import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import RaftSimulator, { Mulberry32, checkLinearizability } from '../src/raft/simulator.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';

const SEED = 203182;
const QUIET_LSM = Object.freeze({ backgroundFlush: false, backgroundCompaction: false });
const QUIET_TSDB = Object.freeze({
  syncOnWrite: false,
  maxHeadSamples: 1000,
  blockDurationMs: 100_000,
  outOfOrderWindowMs: 100_000,
  lookbackMs: 100_000,
});
const MAX_UNICODE = '\u{10ffff}';
const SURROGATE_PAIR = '😀';

/** @returns {Mulberry32} */
function freshRandom() {
  return new Mulberry32(SEED);
}

/** @param {import('node:test').TestContext} t @param {string} name */
async function temporaryDirectory(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c6-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {AsyncIterable<unknown>} iterable */
function collect(iterable) {
  return Array.fromAsync(iterable);
}

/** @param {Map<string, { key: Buffer, value: Buffer }>} model */
function modelEntries(model) {
  return [...model.values()]
    .sort((left, right) => Buffer.compare(left.key, right.key))
    .map(({ key, value }) => [Buffer.from(key), Buffer.from(value)]);
}

/** @param {Map<string, { key: Buffer, value: Buffer }>} model @param {Buffer} key @param {Buffer} value */
function modelPut(model, key, value) {
  model.set(key.toString('hex'), { key: Buffer.from(key), value: Buffer.from(value) });
}

/** @param {Map<string, { key: Buffer, value: Buffer }>} model @param {Buffer} key */
function modelGet(model, key) {
  const entry = model.get(key.toString('hex'));
  return entry === undefined ? null : Buffer.from(entry.value);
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

class Cycle6RESPClient {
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
        waiter.reject(new Error('Cycle 6 RESP socket closed'));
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
    return new Cycle6RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 6 RESP reply'));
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
      waiter.reject(new Error('Cycle 6 RESP client closed'));
    }
  }
}

test('seed 203182 concurrent B+Tree readers stay within a one-page cache while LSM snapshots survive rotation', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'reader-eviction');
  const options = {
    ...QUIET_LSM,
    writeBufferSize: 420,
    maxWalSize: 700,
    blockCacheSize: 2048,
    l0FileTrigger: 2,
    l1MaxBytes: 1800,
    targetFileSizeBase: 1400,
  };
  let store = await LSMStore.open(join(directory, 'lsm'), options);
  let tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 1 });
  t.after(async () => {
    await store.close().catch(() => undefined);
    await tree.close().catch(() => undefined);
  });
  const random = freshRandom();
  const model = new Map();
  const keys = Array.from({ length: 360 }, (_, index) => Buffer.from(`c6:reader:${String(index).padStart(4, '0')}`));
  for (const [index, key] of keys.entries()) {
    const value = Buffer.concat([
      Buffer.from(`initial:${index}:${MAX_UNICODE}:`),
      Buffer.from([index % 256, 0, 255, random.int(256)]),
    ]);
    await Promise.all([store.put(key, value), tree.put(key, value)]);
    modelPut(model, key, value);
  }
  for (let index = 0; index < keys.length; index += 6) {
    const key = keys[index];
    const value = Buffer.from(`updated:${index}:${SURROGATE_PAIR}`);
    await Promise.all([store.put(key, value), tree.put(key, value)]);
    modelPut(model, key, value);
  }
  for (let index = 3; index < keys.length; index += 29) {
    await Promise.all([store.delete(keys[index]), tree.delete(keys[index])]);
    model.delete(keys[index].toString('hex'));
  }
  const liveKeys = keys.filter((key) => model.has(key.toString('hex')));
  const snapshot = store.createSnapshot();
  t.after(() => {
    if (!snapshot.released && !store.closed) store.releaseSnapshot(snapshot);
  });

  for (let round = 0; round < 18; round += 1) {
    const maintenance = round % 3 === 0
      ? store.compact({ full: round % 6 === 0 })
      : round % 3 === 1 ? store.flush() : Promise.resolve();
    const readers = Array.from({ length: 96 }, async (_, reader) => {
      const key = liveKeys[(reader * 97 + round * 31 + random.int(liveKeys.length)) % liveKeys.length];
      const expected = modelGet(model, key);
      const [treeValue, storeValue] = await Promise.all([tree.get(key), store.get(key, { snapshot })]);
      assert.deepEqual(treeValue, expected, `B+Tree reader ${round}:${reader}`);
      assert.deepEqual(storeValue, expected, `LSM reader ${round}:${reader}`);
    });
    await Promise.all([maintenance, ...readers]);
    assert.ok(tree.stats().bufferPool.size <= 1, 'concurrent misses must not overfill the buffer pool');
    assert.equal(store.stats().backgroundError, null);
  }
  assert.ok(tree.stats().bufferPool.evictions > 100, 'the campaign must exercise real evictions');
  assert.deepEqual(await collect(tree.scan()), modelEntries(model));
  assert.deepEqual(await collect(store.scan(undefined, undefined, { snapshot })), modelEntries(model));
  store.releaseSnapshot(snapshot);

  await Promise.all([store.close(), tree.close()]);
  store = await LSMStore.open(join(directory, 'lsm'), options);
  tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 1 });
  assert.deepEqual(await collect(tree.scan(undefined, undefined, { reverse: true, limit: 37 })), modelEntries(model).reverse().slice(0, 37));
  assert.deepEqual(await collect(store.scan()), modelEntries(model));
  assert.ok(tree.stats().bufferPool.size <= 1);
});

test('interrupted TSDB compaction drops superseded parents before PromQL and backup restore', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'interrupted-compaction');
  const sourceDirectory = join(directory, 'source-tsdb');
  let db = await TSDB.open(sourceDirectory, QUIET_TSDB);
  let restoredDb = null;
  t.after(async () => {
    await db.close().catch(() => undefined);
    await restoredDb?.close().catch(() => undefined);
  });
  const expectedSamples = new Map();
  for (let generation = 0; generation < 5; generation += 1) {
    for (const host of ['a', 'b', MAX_UNICODE]) {
      for (const [offset, timestamp] of [10, 20, 30, 40].entries()) {
        const value = generation * 100 + offset + (host === 'a' ? 0.25 : host === 'b' ? 0.5 : 0.75);
        await db.ingest('c6_cpu', { host, zone: host === 'a' ? 'west' : 'east' }, timestamp, value);
        expectedSamples.set(`${host}:${timestamp}`, value);
      }
    }
    await db.flush();
  }
  const expected = flattenSeries(db.query([], 0, 100));
  const track = db._trackBlock;
  db._trackBlock = function injectInterruptedCompaction(block) {
    track.call(this, block);
    throw new Error('Cycle 6 injected crash after durable compaction replacement');
  };
  await assert.rejects(db.compact(), /Cycle 6 injected crash/u);
  db._trackBlock = track;
  const interruptedDirectories = (await fs.readdir(sourceDirectory)).filter((name) => name.startsWith('block-'));
  assert.ok(interruptedDirectories.length > 1, 'the crash must leave both parents and a durable replacement');
  await db.close();

  db = await TSDB.open(sourceDirectory, QUIET_TSDB);
  assert.deepEqual(flattenSeries(db.query([], 0, 100)), expected);
  assert.equal(db.stats().blockCount, 1);
  assert.equal((await fs.readdir(sourceDirectory)).filter((name) => name.startsWith('block-')).length, 1);
  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const instant = await promql.executeInstant('c6_cpu', { time: 100 });
  assert.deepEqual(new Map(instant.result.map((entry) => [entry.metric.host, Number(entry.value[1])])), new Map([
    ['a', expectedSamples.get('a:40')],
    ['b', expectedSamples.get('b:40')],
    [MAX_UNICODE, expectedSamples.get(`${MAX_UNICODE}:40`)],
  ]));
  const average = await promql.executeInstant('avg_over_time(c6_cpu{host="a"}[100ms])', { time: 100 });
  const hostA = [10, 20, 30, 40].map((timestamp) => expectedSamples.get(`a:${timestamp}`));
  assert.equal(Number(average.result[0].value[1]), hostA.reduce((sum, value) => sum + value, 0) / hostA.length);

  const store = await LSMStore.open(join(directory, 'source-lsm'), QUIET_LSM);
  t.after(() => store.close().catch(() => undefined));
  await store.put('c6:compaction', Buffer.from([0, 255, 1]));
  const backup = await createFullBackup(store, db, join(directory, 'full'));
  assert.equal((await verifyBackup(backup.directory)).valid, true);
  const restored = await restoreBackup(backup.directory, join(directory, 'restored'));
  restoredDb = await TSDB.open(restored.tsdbDir, QUIET_TSDB);
  assert.deepEqual(flattenSeries(restoredDb.query([], 0, 100)), expected);
  assert.equal(restoredDb.stats().blockCount, 1);
});

test('failed full and incremental backups clean staging and retry without losing either restore point', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'backup-interruption');
  const store = await LSMStore.open(join(directory, 'source-lsm'), {
    ...QUIET_LSM, writeBufferSize: 300, maxWalSize: 650, l0FileTrigger: 2,
  });
  const db = await TSDB.open(join(directory, 'source-tsdb'), QUIET_TSDB);
  const restoredStores = new Set();
  const restoredDbs = new Set();
  t.after(async () => {
    for (const restored of restoredDbs) await restored.close().catch(() => undefined);
    for (const restored of restoredStores) await restored.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = freshRandom();
  for (let index = 0; index < 36; index += 1) {
    await store.put(`c6:backup:${index % 13}`, Buffer.from([index, 0, 255, random.int(256)]));
    if (index % 9 === 8) await store.flush();
    await db.ingest('c6_backup_metric', { host: `host:${index % 3}` }, index * 10, index / 4);
  }
  const failedFull = join(directory, 'failed-full');
  const checkpoint = store.checkpoint;
  store.checkpoint = async function injectFullFailure(destination) {
    await checkpoint.call(this, destination);
    throw new Error('Cycle 6 injected full-backup failure');
  };
  await assert.rejects(createFullBackup(store, db, failedFull), /Cycle 6 injected full-backup failure/u);
  store.checkpoint = checkpoint;
  await assert.rejects(fs.stat(failedFull), { code: 'ENOENT' });
  assert.equal((await fs.readdir(directory)).some((name) => name.includes('.backup-tmp')), false);

  const full = await createFullBackup(store, db, join(directory, 'full'));
  const fullEntries = await collect(store.scan());
  const fullSeries = flattenSeries(db.query([], 0, 1000));
  for (let index = 36; index < 78; index += 1) {
    if (index % 7 === 0) await store.delete(`c6:backup:${index % 13}`);
    else await store.put(`c6:backup:${index % 13}`, `incremental:${index}:${SURROGATE_PAIR}`);
    await db.ingest('c6_backup_metric', { host: `host:${index % 3}` }, index * 10, -index / 7);
    if (index % 11 === 0) await store.compact({ full: index % 22 === 0 });
  }
  await db.flush();
  const incrementalEntries = await collect(store.scan());
  const incrementalSeries = flattenSeries(db.query([], 0, 1000));
  const failedIncremental = join(directory, 'failed-incremental');
  const enqueueWrite = store._enqueueWrite;
  store._enqueueWrite = function injectIncrementalFailure(operation, allowClosing = false) {
    return enqueueWrite.call(this, async () => {
      await operation();
      throw new Error('Cycle 6 injected incremental-backup failure');
    }, allowClosing);
  };
  await assert.rejects(createIncrementalBackup(store, db, failedIncremental, {
    parent: full.directory,
  }), /Cycle 6 injected incremental-backup failure/u);
  store._enqueueWrite = enqueueWrite;
  await assert.rejects(fs.stat(failedIncremental), { code: 'ENOENT' });
  assert.equal((await fs.readdir(directory)).some((name) => name.includes('.backup-tmp')), false);
  assert.equal((await verifyBackup(full.directory)).valid, true);

  const incremental = await createIncrementalBackup(store, db, full.directory, join(directory, 'incremental'));
  assert.equal((await verifyBackup(incremental.directory)).valid, true);
  const fullRestore = await restoreBackup(full.directory, join(directory, 'restored-full'));
  const fullStore = await LSMStore.open(fullRestore.lsmDir, QUIET_LSM);
  const fullDb = await TSDB.open(fullRestore.tsdbDir, QUIET_TSDB);
  restoredStores.add(fullStore);
  restoredDbs.add(fullDb);
  assert.deepEqual(await collect(fullStore.scan()), fullEntries);
  assert.deepEqual(flattenSeries(fullDb.query([], 0, 1000)), fullSeries);

  const incrementalRestore = await restoreBackup(incremental.directory, join(directory, 'restored-incremental'));
  const incrementalStore = await LSMStore.open(incrementalRestore.lsmDir, QUIET_LSM);
  const incrementalDb = await TSDB.open(incrementalRestore.tsdbDir, QUIET_TSDB);
  restoredStores.add(incrementalStore);
  restoredDbs.add(incrementalDb);
  assert.deepEqual(await collect(incrementalStore.scan()), incrementalEntries);
  assert.deepEqual(flattenSeries(incrementalDb.query([], 0, 1000)), incrementalSeries);
  await incrementalStore.put('c6:restored-independent', 'yes');
  assert.equal(await store.get('c6:restored-independent'), null);
});

test('Aegis checkpoints preserve SQL CDC columns and auxiliary indexes across live protocol restarts', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'protocol-rotation');
  const engineDirectory = join(directory, 'engine');
  let engine = await AegisEngine.open(engineDirectory, {
    lsm: { ...QUIET_LSM, writeBufferSize: 360, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 2 },
    cdc: true,
    vectors: { dimension: 3, M: 5, efConstruction: 60, efSearch: 100, seed: SEED },
  });
  let checkpointEngine = null;
  const respClients = new Set();
  const rpcClients = new Set();
  t.after(async () => {
    for (const client of respClients) client.close();
    for (const client of rpcClients) await client.close();
    await checkpointEngine?.close().catch(() => undefined);
    await engine.close().catch(() => undefined);
  });
  const sql = new QueryExecutor(engine.store, { batchSize: 5 });
  await sql.execute('CREATE TABLE c6_services (id INT PRIMARY KEY, tier TEXT, latency DOUBLE)');
  await sql.createIndex('c6_services', 'tier');
  for (let id = 0; id < 18; id += 1) {
    await sql.execute('INSERT INTO c6_services (id, tier, latency) VALUES ($1, $2, $3)', [
      id, id % 3 === 0 ? null : `tier:${id % 3}`, id % 5 === 0 ? null : id / 8,
    ]);
  }
  await engine.btree.put('c6:btree', Buffer.from([0, 255, 42]));
  for (let index = 0; index < 16; index += 1) {
    await engine.ingest('c6_latency', { host: `host:${index % 2}` }, index * 100, index / 16);
  }
  engine.search.addDocument('c6:document', 'persistent cycle six search', { rank: 6 });
  engine.graph.addVertex('c6:user', 'User', { name: 'Ada' });
  engine.graph.addVertex('c6:document', 'Document', { name: 'Cycle 6' });
  engine.graph.addEdge('c6:likes', 'c6:user', 'c6:document', 'LIKES');
  engine.vectors.add('c6:document', [1, 0, 0], { rank: 6 });
  engine.rtree.insert([0, 51, 0, 51], { id: 'c6:greenwich' });
  const columnRows = Array.from({ length: 48 }, (_, id) => ({
    id, value: id % 9 === 0 ? null : id / 7, label: id % 8 === 0 ? MAX_UNICODE : `row:${id}`,
  }));
  await engine.writeColumnFile('c6.agcf', { id: 'int32', value: 'float64', label: 'string' }, columnRows, {
    rowGroupSize: 11, pageSize: 5,
  });

  let http = await engine.startHTTP({ port: 0 });
  let respServer = await engine.startRESP({ port: 0 });
  let rpcServer = await engine.startRPC({ port: 0, gracefulTimeout: 100 });
  const rpc = new RPCClient({
    port: rpcServer.port, poolSize: 4, retries: 20, retryDelay: 5, maxRetryDelay: 30,
    requestTimeout: 10_000, failureThreshold: 50,
  });
  rpcClients.add(rpc);
  let resp = await Cycle6RESPClient.connect(respServer.port);
  respClients.add(resp);
  assert.equal((await jsonRequest(`http://127.0.0.1:${http.port}`, 'PUT', '/api/v1/kv/c6:http', {
    valueBase64: Buffer.from([0, 255, 6]).toString('base64'),
  })).status, 200);
  await rpc.put('c6:rpc', Buffer.from([6, 0, 255]));
  assert.equal(await resp.call('SET', 'c6:resp', Buffer.from([255, 6, 0])), 'OK');
  assert.deepEqual(await resp.call('GET', 'c6:resp'), Buffer.from([255, 6, 0]));

  const rpcPort = rpcServer.port;
  await engine.stopRPC();
  const reconnectingRead = rpc.get('c6:rpc');
  await delay(25);
  rpcServer = await engine.startRPC({ port: rpcPort });
  assert.deepEqual(await reconnectingRead, Buffer.from([6, 0, 255]));
  assert.equal(rpc.inFlight, 0);

  const respPort = respServer.port;
  await engine.stopRESP();
  resp.close();
  respServer = await engine.startRESP({ port: respPort });
  resp = await Cycle6RESPClient.connect(respServer.port);
  respClients.add(resp);
  assert.equal(await resp.call('PING'), 'PONG');
  const httpPort = http.port;
  await engine.stopHTTP();
  http = await engine.startHTTP({ port: httpPort });
  const base = `http://127.0.0.1:${http.port}`;
  assert.deepEqual(Buffer.from((await jsonRequest(base, 'GET', '/api/v1/kv/c6:http')).body.valueBase64, 'base64'), Buffer.from([0, 255, 6]));

  const pending = [];
  for (let index = 0; index < 24; index += 1) {
    if (index % 3 === 0) {
      pending.push(jsonRequest(base, 'PUT', `/api/v1/kv/c6:concurrent:http:${index}`, { value: `http:${index}` }));
    } else if (index % 3 === 1) {
      pending.push(rpc.put(`c6:concurrent:rpc:${index}`, `rpc:${index}:${MAX_UNICODE}`));
    } else {
      pending.push(resp.call('SET', `c6:concurrent:resp:${index}`, `resp:${index}:${SURROGATE_PAIR}`));
    }
    if (index % 8 === 0) pending.push(engine.compact({ full: index === 0 }));
  }
  await Promise.all(pending);
  for (let index = 0; index < 24; index += 1) {
    const protocol = ['http', 'rpc', 'resp'][index % 3];
    const key = `c6:concurrent:${protocol}:${index}`;
    if (protocol === 'resp') assert.deepEqual(await resp.call('GET', key), Buffer.from(`resp:${index}:${SURROGATE_PAIR}`));
    else if (protocol === 'rpc') assert.deepEqual(await rpc.get(key), Buffer.from(`rpc:${index}:${MAX_UNICODE}`));
    else assert.equal((await jsonRequest(base, 'GET', `/api/v1/kv/${encodeURIComponent(key)}`)).body.value, `http:${index}`);
  }
  const concurrentEvents = engine.cdc.read().filter((event) => String(event.key).startsWith('c6:concurrent:'));
  assert.equal(concurrentEvents.length, 24);
  assert.equal(new Set(concurrentEvents.map((event) => event.key)).size, 24);
  assert.equal(new Set(concurrentEvents.map((event) => event.lsn)).size, 24);
  assert.deepEqual((await sql.execute('SELECT tier, count(id) n FROM c6_services GROUP BY tier ORDER BY tier NULLS LAST')).rows, [
    { tier: 'tier:1', n: 6 }, { tier: 'tier:2', n: 6 }, { tier: null, n: 6 },
  ]);
  const promql = new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 });
  assert.equal((await promql.executeInstant('sum(c6_latency)', { time: 1500 })).result[0].value[1], String(1.8125));

  const checkpointPath = join(directory, 'checkpoint');
  const checkpoint = await engine.checkpoint(checkpointPath);
  assert.equal(checkpoint.sequence, engine.store.lastSequence);
  assert.ok(checkpoint.files.includes('cdc/cdc.jsonl'));
  assert.ok(checkpoint.files.includes('columns/c6.agcf'));
  await engine.close();
  checkpointEngine = await AegisEngine.open(checkpointPath, { cdc: true, btree: { bufferCapacity: 2 } });
  assert.deepEqual(await checkpointEngine.store.get('c6:http'), Buffer.from([0, 255, 6]));
  assert.deepEqual(await checkpointEngine.store.get('c6:rpc'), Buffer.from([6, 0, 255]));
  assert.deepEqual(await checkpointEngine.btree.get('c6:btree'), Buffer.from([0, 255, 42]));
  const restoredSql = new QueryExecutor(checkpointEngine.store);
  assert.deepEqual((await restoredSql.execute('SELECT id FROM c6_services WHERE tier = $1 ORDER BY id DESC LIMIT 3', ['tier:2'])).values, [
    [17], [14], [11],
  ]);
  const restoredResp = JSON.parse((await checkpointEngine.store.get('c6:resp')).toString());
  assert.deepEqual(Buffer.from(restoredResp.d, 'base64'), Buffer.from([255, 6, 0]));
  assert.equal(checkpointEngine.cdc.read().filter((event) => String(event.key).startsWith('c6:concurrent:')).length, 24);
  assert.equal(checkpointEngine.search.search('persistent')[0].id, 'c6:document');
  assert.equal(checkpointEngine.graph.getVertex('c6:user').properties.name, 'Ada');
  assert.equal(checkpointEngine.vectors.search([1, 0, 0], 1)[0].id, 'c6:document');
  assert.equal(checkpointEngine.rtree.search([0, 51, 0, 51])[0].id, 'c6:greenwich');
  const columns = await checkpointEngine.openColumnFile('c6.agcf');
  assert.deepEqual(await columns.scan(), columnRows);
  const restoredPromql = new PromQLExecutor(checkpointEngine.tsdb, { lookbackMs: 100_000 });
  const restoredInstant = await restoredPromql.executeInstant('c6_latency', { time: 1500 });
  assert.deepEqual(new Map(restoredInstant.result.map((entry) => [entry.metric.host, entry.value[1]])), new Map([
    ['host:0', '0.875'], ['host:1', '0.9375'],
  ]));
});

test('Raft preserves safety and linearizability through successive leader crashes partitions and snapshots', () => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 7,
    dropRate: 0.06,
    duplicateRate: 0.19,
    reorderProbability: 0.55,
    electionTimeoutMs: [34, 76],
    heartbeatIntervalMs: 9,
    snapshotThreshold: 2,
    maxEntriesPerAppend: 1,
  });
  const initialLeader = simulator.waitForLeader({ timeoutMs: 4000 });
  for (let index = 0; index < 48; index += 1) {
    simulator.submit({
      clientId: `c6-raft-client:${index % 7}`,
      type: index % 9 === 8 ? 'get' : 'put',
      key: `c6:raft:${index % 11}`,
      arg: index % 9 === 8 ? undefined : `${index}:${MAX_UNICODE}${SURROGATE_PAIR}`,
      atTime: 60 + index * 13,
    });
  }
  simulator.runUntil(170, { maxEvents: 100_000 });
  assert.equal(simulator.crashNode(initialLeader.id), true);
  simulator.runUntil(260, { maxEvents: 100_000 });
  assert.equal(simulator.restartNode(initialLeader.id), true);
  simulator.runUntil(340, { maxEvents: 100_000 });
  const secondLeader = simulator.waitForLeader({ timeoutMs: 3000 });
  simulator.crashNode(secondLeader.id);
  simulator.scheduleRestart(secondLeader.id, 95);
  simulator.partition(['n1', 'n4'], ['n2', 'n3', 'n5']);
  simulator.runUntil(720, { maxEvents: 160_000 });
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  const finalLeader = simulator.waitForLeader({ timeoutMs: 6000 });
  const final = simulator.propose(finalLeader.id, {
    clientId: 'c6-raft-final', type: 'put', key: 'c6:raft:final', arg: SEED,
  });
  assert.equal(simulator.waitForCommit(final, { timeoutMs: 6000 }).ok, true);
  waitForAllApplied(simulator, simulator.nodes.get(finalLeader.id).commitIndex);
  assert.deepEqual(simulator.verifySafety(), {
    ok: true, electionSafety: true, logMatching: true, stateMachineSafety: true, leaderCompleteness: true,
  });
  assert.equal(checkLinearizability(simulator.history).ok, true);
  const replicated = simulator.stateMachines.get(finalLeader.id).getState();
  for (const id of simulator.nodeIds) assert.deepEqual(simulator.stateMachines.get(id).getState(), replicated);
  assert.ok([...simulator.persistedStates.values()].some((state) => state.snapshot !== null));
});

/** @param {Map<string, string[]>} adjacency @param {string} start @param {number} maximumDepth */
function naiveGraphReachable(adjacency, start, maximumDepth) {
  const distances = new Map([[start, 0]]);
  let frontier = [start];
  for (let depth = 0; depth < maximumDepth && frontier.length > 0; depth += 1) {
    const next = new Set();
    for (const current of frontier) {
      for (const target of adjacency.get(current) ?? []) {
        if (!distances.has(target)) next.add(target);
      }
    }
    const ordered = [...next].sort();
    for (const id of ordered) distances.set(id, depth + 1);
    frontier = ordered;
  }
  distances.delete(start);
  return distances;
}

/** @param {Array<{ id: string, score: number }>} text @param {Array<{ id: string, distance: number }>} vector */
function naiveReciprocalRankFusion(text, vector) {
  const sortedText = [...text].sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
  const sortedVector = [...vector].sort((left, right) => left.distance - right.distance || left.id.localeCompare(right.id));
  const fused = new Map();
  const add = (entry, source, rank) => {
    const contribution = (source === 'text' ? 2 : 1) / (7 + rank);
    const current = fused.get(entry.id) ?? { id: entry.id, score: 0, textRank: null, vectorRank: null };
    current.score += contribution;
    current[`${source}Rank`] = rank;
    fused.set(entry.id, current);
  };
  sortedText.forEach((entry, index) => add(entry, 'text', index + 1));
  sortedVector.forEach((entry, index) => add(entry, 'vector', index + 1));
  return [...fused.values()].sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
}

test('reopened hybrid queries match brute-force vector graph geo and weighted-fusion models', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'restored-hybrid');
  const engineDirectory = join(directory, 'engine');
  let engine = await AegisEngine.open(engineDirectory, {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    search: { stem: false, stopwords: false },
    vectors: { dimension: 3, metric: 'euclidean', M: 7, efConstruction: 90, efSearch: 512, seed: SEED },
    rtree: { maxEntries: 4, minEntries: 2 },
  });
  t.after(() => engine.close().catch(() => undefined));
  const random = freshRandom();
  const documents = new Map();
  const adjacency = new Map([['c6:user', []]]);
  const point = new Map();
  engine.graph.addVertex('c6:user', 'User', { seed: SEED });
  for (let id = 0; id < 72; id += 1) {
    const key = `c6:doc:${String(id).padStart(3, '0')}`;
    const metadata = { id, active: id % 4 !== 0, group: id % 5 };
    const text = `common token${id % 9} cycle${id}`;
    const vector = Float32Array.of(id / 10, id % 7 - 3, random.next() * 2 - 1);
    const lon = -30 + id % 60;
    const lat = id % 9 - 4;
    const bbox = [lon, lat, lon, lat];
    const geo = { ...metadata, id: key };
    engine.search.addDocument(key, text, metadata);
    engine.vectors.add(key, vector, metadata);
    engine.rtree.insert(bbox, geo);
    engine.graph.addVertex(key, 'Document', metadata);
    documents.set(key, { text, vector, metadata });
    point.set(key, { lon, lat, geo });
    adjacency.set(key, []);
    if (id % 3 === 0) {
      engine.graph.addEdge(`c6:user-edge:${id}`, 'c6:user', key, 'LINK');
      adjacency.get('c6:user').push(key);
    }
    if (id > 0) {
      engine.graph.addEdge(`c6:next:${id}`, `c6:doc:${String(id - 1).padStart(3, '0')}`, key, 'LINK');
      adjacency.get(`c6:doc:${String(id - 1).padStart(3, '0')}`).push(key);
    }
  }
  for (let id = 0; id < 72; id += 13) {
    const key = `c6:doc:${String(id).padStart(3, '0')}`;
    engine.search.deleteDocument(key);
    engine.vectors.delete(key);
    const { geo, lon, lat } = point.get(key);
    engine.rtree.remove(geo, [lon, lat, lon, lat]);
    engine.graph.deleteVertex(key);
    documents.delete(key);
    point.delete(key);
    adjacency.delete(key);
    for (const targets of adjacency.values()) {
      const index = targets.indexOf(key);
      if (index >= 0) targets.splice(index, 1);
    }
  }
  for (let id = 1; id < 72; id += 11) {
    const key = `c6:doc:${String(id).padStart(3, '0')}`;
    if (!documents.has(key)) continue;
    const document = documents.get(key);
    document.text = `rare token${id} without the shared term`;
    engine.search.updateDocument(key, document.text, document.metadata);
  }
  for (let id = 2; id < 72; id += 17) {
    const key = `c6:doc:${String(id).padStart(3, '0')}`;
    if (!documents.has(key)) continue;
    const document = documents.get(key);
    document.vector = Float32Array.of(-id / 8, id % 3, 0.25);
    engine.vectors.upsert(key, document.vector, document.metadata);
  }
  await engine.close();
  engine = await AegisEngine.open(engineDirectory, { lsm: QUIET_LSM, tsdb: QUIET_TSDB });

  const reachable = naiveGraphReachable(adjacency, 'c6:user', 2);
  const eligible = new Set([...documents.keys()].filter((key) => {
    const document = documents.get(key);
    const coordinates = point.get(key);
    return reachable.has(key) && document.metadata.active && document.metadata.group !== 2
      && coordinates.lon >= -5 && coordinates.lon <= 20 && coordinates.lat >= -10 && coordinates.lat <= 10;
  }));
  assert.ok(eligible.size >= 4, 'the deterministic filters must leave a meaningful candidate set');
  const text = engine.search.search('common', { limit: Number.POSITIVE_INFINITY })
    .filter((entry) => eligible.has(entry.id)).map(({ id, score }) => ({ id, score }));
  const query = [1.5, -0.5, 0.25];
  const vector = [...documents].filter(([key]) => eligible.has(key)).map(([key, document]) => ({
    id: key,
    distance: Math.hypot(...query.map((value, dimension) => value - document.vector[dimension])),
  }));
  const exactVectorIds = [...vector].sort((left, right) => left.distance - right.distance || left.id.localeCompare(right.id)).map((entry) => entry.id);
  const actualVectorIds = engine.vectors.search(query, {
    k: engine.vectors.size,
    efSearch: 512,
    filter: (_metadata, id) => eligible.has(id),
  }).map((entry) => entry.id);
  assert.deepEqual(actualVectorIds, exactVectorIds);

  const persistedGeoIds = new Set(engine.rtree.search([-5, -10, 20, 10]).map((entry) => entry.id));
  const persistedGraphIds = new Set(expandGraph(engine.graph, 'c6:user', {
    hops: 2, edgeLabels: ['LINK'],
  }).map((entry) => entry.id));
  const persistedEligible = [...persistedGeoIds].filter((key) => persistedGraphIds.has(key)
    && documents.get(key)?.metadata.active && documents.get(key)?.metadata.group !== 2);
  assert.deepEqual(persistedEligible.sort(), [...eligible].sort());

  const hybrid = new HybridQuery({
    bm25: engine.search,
    vector: engine.vectors,
    geo: engine.rtree,
    graph: engine.graph,
    candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY,
    rrfK: 7,
    weights: { text: 2, vector: 1 },
  });
  const actual = hybrid.query({
    text: 'common',
    vector: query,
    candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY,
    predicate: (metadata) => metadata.active && metadata.group !== 2,
    geo: { bbox: [-5, -10, 20, 10] },
    graph: { start: 'c6:user', hops: 2, edgeLabels: ['LINK'] },
  });
  const expected = naiveReciprocalRankFusion(text, vector);
  assert.deepEqual(actual.results.map((entry) => entry.id), expected.map((entry) => entry.id), JSON.stringify(actual.explain));
  for (const [index, entry] of actual.results.entries()) {
    assert.ok(Math.abs(entry.score - expected[index].score) <= 1e-12);
    assert.equal(entry.textRank, expected[index].textRank);
    assert.equal(entry.vectorRank, expected[index].vectorRank);
    assert.equal(entry.hops, reachable.get(entry.id));
    assert.equal(entry.graphDistance, reachable.get(entry.id));
  }
  assert.equal(actual.explain.candidateCounts.geo, new Set(engine.rtree.search([-5, -10, 20, 10]).map((entry) => entry.id)).size);
  assert.equal(actual.explain.candidateCounts.graph, reachable.size);
});
