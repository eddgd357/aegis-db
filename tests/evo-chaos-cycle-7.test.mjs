import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { CDCLog } from '../src/cdc/cdc-log.mjs';
import { AegisEngine } from '../src/engine/aegis-engine.mjs';
import {
  createFullBackup,
  createIncrementalBackup,
  restoreBackup,
  verifyBackup,
} from '../src/ops/backup.mjs';
import { QueryExecutor } from '../src/query/executor.mjs';
import { HybridQuery } from '../src/query/hybrid-query.mjs';
import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import { RPCClient } from '../src/rpc/rpc-client.mjs';
import { encodeFrame } from '../src/rpc/protocol.mjs';
import { EnvelopeCrypto } from '../src/security/envelope-crypto.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import RaftSimulator, { Mulberry32, checkLinearizability } from '../src/raft/simulator.mjs';
import { RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';

const SEED = 203279;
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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c7-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {AsyncIterable<unknown>} iterable */
function collect(iterable) {
  return Array.fromAsync(iterable);
}

/** @param {Array<{ labels: Record<string, string>, samples: Array<{ timestamp: number, value: number }> }>} series */
function flattenSeries(series) {
  return series.map((entry) => ({
    labels: entry.labels,
    samples: entry.samples.map((sample) => [sample.timestamp, sample.value]),
  }));
}

class Cycle7RESPClient {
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
        waiter.reject(new Error('Cycle 7 RESP socket closed'));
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
    return new Cycle7RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 7 RESP reply'));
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
      waiter.reject(new Error('Cycle 7 RESP client closed'));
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

/** @param {number} port */
async function rawSocket(port) {
  const socket = net.createConnection({ port, host: '127.0.0.1' });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.on('error', () => undefined);
  return socket;
}

/** @param {() => boolean} predicate */
async function waitUntil(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'condition must become true within five seconds');
    await delay(5);
  }
}

test('seed 203279 post-commit WAL rotation faults stay successful across RPC RESP HTTP and CDC', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'post-commit-rotation');
  const engineDirectory = join(directory, 'engine');
  let engine = await AegisEngine.open(engineDirectory, {
    lsm: { ...QUIET_LSM, writeBufferSize: 100_000, maxWalSize: 1 },
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
  });
  const clients = new Set();
  let resp = null;
  t.after(async () => {
    resp?.close();
    for (const client of clients) await client.close();
    await engine.close().catch(() => undefined);
  });

  const http = await engine.startHTTP({ port: 0 });
  await engine.startRESP({ port: 0 });
  const rpcServer = await engine.startRPC({ port: 0 });
  const rpc = new RPCClient({ port: rpcServer.port, poolSize: 2, retries: 0, requestTimeout: 5000 });
  clients.add(rpc);
  resp = await Cycle7RESPClient.connect(engine.resp.port);
  const base = `http://127.0.0.1:${http.port}`;
  const random = freshRandom();

  const logAndApply = engine.store.versions.logAndApply.bind(engine.store.versions);
  let injected = false;
  engine.store.versions.logAndApply = async (edit) => {
    if (!injected) {
      injected = true;
      throw new Error('Cycle 7 injected post-commit rotation failure');
    }
    return logAndApply(edit);
  };
  const batch = [
    { type: 'put', key: 'c7:rpc:a', value: Buffer.from([0, 255, random.int(256)]) },
    { type: 'put', key: 'c7:rpc:b', value: Buffer.from([255, 0, random.int(256)]) },
  ];
  const sequence = await rpc.batch(batch);
  assert.equal(injected, true);
  assert.ok(engine.store.lastSequence >= sequence);
  assert.equal((await engine.store.getEntry(batch[0].key)).seq, sequence);
  for (const operation of batch) {
    assert.deepEqual(await engine.store.get(operation.key), operation.value);
    await engine.btree.put(operation.key, operation.value);
  }
  const mirrored = engine.cdc.read().filter((event) => String(event.key).startsWith('c7:rpc:'));
  assert.equal(mirrored.length, 2);
  assert.equal(new Set(mirrored.map((event) => event.metadata.sequence)).size, 1);
  assert.deepEqual(mirrored.map((event) => event.metadata.batchIndex), [0, 1]);

  assert.equal(await resp.call('MSET', 'c7:resp:a', Buffer.alloc(0), 'c7:resp:b', Buffer.from([13, 10, 0, 255])), 'OK');
  assert.equal((await jsonRequest(base, 'PUT', '/api/v1/kv/c7:http', {
    valueBase64: Buffer.from([0, 255, 7]).toString('base64'),
  })).status, 200);
  const expected = new Map(batch.map((operation) => [operation.key, operation.value]));
  const readers = Array.from({ length: 96 }, async (_, index) => {
    const operation = batch[index % batch.length];
    const [stored, tree] = await Promise.all([
      engine.store.get(operation.key),
      engine.btree.get(operation.key),
    ]);
    assert.deepEqual(stored, expected.get(operation.key));
    assert.deepEqual(tree, expected.get(operation.key));
  });
  await Promise.all([engine.store.flush(), ...readers]);
  assert.ok(engine.btree.stats().bufferPool.size <= 1);
  assert.deepEqual(await resp.call('GET', 'c7:resp:a'), Buffer.alloc(0));
  assert.deepEqual(await resp.call('GET', 'c7:resp:b'), Buffer.from([13, 10, 0, 255]));
  assert.deepEqual(Buffer.from((await jsonRequest(base, 'GET', '/api/v1/kv/c7:http')).body.valueBase64, 'base64'), Buffer.from([0, 255, 7]));

  await engine.close();
  engine = await AegisEngine.open(engineDirectory, {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 1 },
    cdc: true,
  });
  for (const operation of batch) {
    assert.deepEqual(await engine.store.get(operation.key), operation.value);
    assert.deepEqual(await engine.btree.get(operation.key), operation.value);
  }
  assert.equal(engine.cdc.read().filter((event) => String(event.key).startsWith('c7:rpc:')).length, 2);
});

test('interrupted coordinated checkpoints clean staging and retry with every auxiliary engine intact', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'checkpoint-atomicity');
  const sourceDirectory = join(directory, 'source');
  let engine = await AegisEngine.open(sourceDirectory, {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 2 },
    cdc: true,
    search: { stem: false, stopwords: false },
    vectors: { dimension: 3, M: 5, efConstruction: 50, efSearch: 100, seed: SEED },
    rtree: { maxEntries: 3, minEntries: 1 },
  });
  const restoredStores = new Set();
  const restoredDbs = new Set();
  t.after(async () => {
    for (const db of restoredDbs) await db.close().catch(() => undefined);
    for (const store of restoredStores) await store.close().catch(() => undefined);
    await engine.close().catch(() => undefined);
  });
  const random = freshRandom();
  const sql = new QueryExecutor(engine.store, { batchSize: 4 });
  await sql.execute('CREATE TABLE c7_checkpoint_rows (id INT PRIMARY KEY, bucket TEXT, score DOUBLE)');
  const rows = Array.from({ length: 24 }, (_, id) => ({
    id,
    bucket: `bucket:${id % 3}`,
    score: id % 7 === 0 ? null : random.int(500) / 10,
  }));
  for (const row of rows) {
    await sql.execute('INSERT INTO c7_checkpoint_rows (id, bucket, score) VALUES ($1, $2, $3)', [
      row.id, row.bucket, row.score,
    ]);
  }
  await engine.btree.put('c7:checkpoint:btree', Buffer.from([0, 255, 7]));
  for (let index = 0; index < 18; index += 1) {
    await engine.ingest('c7_checkpoint_metric', { host: `host:${index % 2}` }, index * 100, index / 4);
    const id = `c7:document:${index}`;
    const vector = Float32Array.of(index / 10, index % 4, random.next());
    engine.search.addDocument(id, `shared checkpoint token${index % 4}`, { index, active: index % 5 !== 0 });
    engine.graph.addVertex(id, 'Document', { index, active: index % 5 !== 0 });
    engine.vectors.add(id, vector, { index, active: index % 5 !== 0 });
    engine.rtree.insert([index - 10, index % 6, index - 9, index % 6 + 1], { id, index });
    if (index > 0) engine.graph.addEdge(`c7:edge:${index}`, 'c7:document:0', id, 'LINK');
  }
  const columnRows = rows.map((row) => ({ id: row.id, bucket: row.bucket, score: row.score }));
  await engine.writeColumnFile('c7-checkpoint.agcf', { id: 'int32', bucket: 'string', score: 'float64' }, columnRows, {
    rowGroupSize: 7,
    pageSize: 3,
    bloomFilters: true,
  });
  const liveReader = await engine.openColumnFile('c7-checkpoint.agcf');
  assert.deepEqual(await liveReader.scan({ columns: ['id'], limit: 3 }), columnRows.slice(0, 3).map(({ id }) => ({ id })));
  const hybrid = new HybridQuery({
    bm25: engine.search,
    vector: engine.vectors,
    geo: engine.rtree,
    graph: engine.graph,
    candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY,
    rrfK: 9,
  });
  const hybridRequest = {
    text: 'shared',
    vector: [0.5, 1, 0.25],
    candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY,
    predicate: (metadata) => metadata.active,
    geo: { bbox: [-20, -1, 20, 10] },
    graph: { start: 'c7:document:0', hops: 1, edgeLabels: ['LINK'] },
  };
  const expectedHybrid = hybrid.query(hybridRequest).results.map((entry) => entry.id);
  const expectedSql = await sql.execute('SELECT id, bucket, score FROM c7_checkpoint_rows ORDER BY id');

  const checkpointDirectory = join(directory, 'checkpoint');
  const saveGraph = engine.graph.save.bind(engine.graph);
  engine.graph.save = async (path) => {
    await saveGraph(path);
    throw new Error('Cycle 7 injected auxiliary checkpoint failure');
  };
  await assert.rejects(engine.checkpoint(checkpointDirectory), /Cycle 7 injected auxiliary checkpoint failure/u);
  await assert.rejects(fs.stat(checkpointDirectory), { code: 'ENOENT' });
  assert.equal((await fs.readdir(directory)).some((name) => name.includes('.checkpoint-tmp')), false);
  engine.graph.save = saveGraph;

  const checkpoint = await engine.checkpoint(checkpointDirectory);
  assert.equal(checkpoint.sequence, engine.store.lastSequence);
  assert.ok(checkpoint.files.includes('engine.json'));
  assert.ok(checkpoint.files.includes('columns/c7-checkpoint.agcf'));
  assert.equal(liveReader.closed, false, 'checkpointing must not close a live source reader');
  await engine.close();
  engine = await AegisEngine.open(checkpointDirectory, {
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
    btree: { bufferCapacity: 2 },
    cdc: true,
  });
  assert.deepEqual(await engine.btree.get('c7:checkpoint:btree'), Buffer.from([0, 255, 7]));
  const restoredSql = new QueryExecutor(engine.store, { batchSize: 4 });
  assert.deepEqual((await restoredSql.execute('SELECT id, bucket, score FROM c7_checkpoint_rows ORDER BY id')).rows, expectedSql.rows);
  const promql = new PromQLExecutor(engine.tsdb, { lookbackMs: 100_000 });
  assert.equal((await promql.executeInstant('sum(c7_checkpoint_metric)', { time: 1700 })).result[0].value[1], String(8.25));
  const restoredHybrid = new HybridQuery({
    bm25: engine.search,
    vector: engine.vectors,
    geo: engine.rtree,
    graph: engine.graph,
    candidateLimit: Number.POSITIVE_INFINITY,
    limit: Number.POSITIVE_INFINITY,
    rrfK: 9,
  });
  assert.deepEqual(restoredHybrid.query(hybridRequest).results.map((entry) => entry.id), expectedHybrid);
  assert.ok(engine.cdc.read().some((event) => String(event.key).includes('c7_checkpoint_rows')));
  const columns = await engine.openColumnFile('c7-checkpoint.agcf');
  assert.deepEqual(await columns.scan(), columnRows);
  assert.equal(await columns.verifyChecksum(), true);

  const full = await createFullBackup(engine.store, engine.tsdb, join(directory, 'full'));
  for (let index = 24; index < 36; index += 1) {
    await engine.put(`c7:incremental:${index}`, Buffer.from([index, 0, 255]));
    await engine.ingest('c7_checkpoint_metric', { host: `host:${index % 2}` }, index * 100, index / 4);
  }
  const incremental = await createIncrementalBackup(engine.store, engine.tsdb, full.directory, join(directory, 'incremental'));
  assert.equal((await verifyBackup(incremental.directory)).valid, true);
  const restored = await restoreBackup(incremental.directory, join(directory, 'restored-backup'));
  const restoredStore = await LSMStore.open(restored.lsmDir, QUIET_LSM);
  const restoredDb = await TSDB.open(restored.tsdbDir, QUIET_TSDB);
  restoredStores.add(restoredStore);
  restoredDbs.add(restoredDb);
  for (let index = 24; index < 36; index += 1) {
    assert.deepEqual(await restoredStore.get(`c7:incremental:${index}`), Buffer.from([index, 0, 255]));
  }
  assert.equal(restoredDb.query([], 0, 4000).reduce((sum, series) => sum + series.samples.length, 0), 30);
  assert.equal((await new PromQLExecutor(restoredDb, { lookbackMs: 100_000 })
    .executeInstant('sum(c7_checkpoint_metric)', { time: 3500 })).result[0].value[1], String(17.25));
});

test('multi-block compaction and mid-archive failures preserve encrypted restore points and CDC sequence', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'compaction-archive-cdc');
  const store = await LSMStore.open(join(directory, 'source-lsm'), {
    ...QUIET_LSM,
    writeBufferSize: 320,
    l0FileTrigger: 2,
  });
  const tsdbDirectory = join(directory, 'source-tsdb');
  let db = await TSDB.open(tsdbDirectory, QUIET_TSDB);
  let log = new CDCLog({ directory: join(directory, 'cdc'), syncOnWrite: true });
  const opened = new Set();
  t.after(async () => {
    log.close();
    for (const resource of opened) await resource.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = freshRandom();
  for (let generation = 0; generation < 8; generation += 1) {
    for (const host of ['a', 'b', 'c']) {
      for (let offset = 0; offset < 4; offset += 1) {
        await db.ingest('c7_compaction_metric', { host, shard: `s${offset % 2}` },
          generation % 2 * 1000 + offset * 100, generation * 10 + offset + random.next() / 10);
      }
    }
    await db.flush();
    for (let index = 0; index < 12; index += 1) {
      const key = `c7:archive:${index}`;
      const value = Buffer.from(`generation:${generation}:index:${index}`);
      await store.put(key, value);
      log.put(key, value.toString('base64'), { timestamp: generation * 100 + index });
    }
  }
  const fullSeries = flattenSeries(db.query([], 0, 2000));
  const fullEntries = await collect(store.scan());
  const fullCdc = log.entries;
  const crypto = new EnvelopeCrypto({ key: Buffer.alloc(32, 0x37), keyId: 'cycle-7' });
  let encryptions = 0;
  const failingCrypto = {
    activeKeyId: crypto.activeKeyId,
    encrypt(payload, options) {
      encryptions += 1;
      const result = crypto.encrypt(payload, options);
      if (encryptions === 2) throw new Error('Cycle 7 injected mid-archive encryption failure');
      return result;
    },
    decrypt(payload, options) {
      return crypto.decrypt(payload, options);
    },
  };
  const failedFull = join(directory, 'failed-full');
  await assert.rejects(createFullBackup(store, db, failedFull, { crypto: failingCrypto }),
    /Cycle 7 injected mid-archive encryption failure/u);
  await assert.rejects(fs.stat(failedFull), { code: 'ENOENT' });
  assert.equal((await fs.readdir(directory)).some((name) => name.includes('.backup-tmp')), false);
  const full = await createFullBackup(store, db, join(directory, 'full'), { crypto });
  assert.equal((await verifyBackup(full.directory, { crypto })).valid, true);

  const trackBlock = db._trackBlock;
  let interrupted = false;
  db._trackBlock = function injectMultiGroupInterruption(block) {
    trackBlock.call(this, block);
    if (!interrupted) {
      interrupted = true;
      throw new Error('Cycle 7 injected interruption after first compacted group');
    }
  };
  await assert.rejects(db.compact(), /Cycle 7 injected interruption after first compacted group/u);
  db._trackBlock = trackBlock;
  assert.equal(interrupted, true);
  const expectedAfterCompaction = flattenSeries(db.query([], 0, 2000));
  assert.deepEqual(expectedAfterCompaction, fullSeries);
  await db.close();
  db = await TSDB.open(tsdbDirectory, QUIET_TSDB);
  assert.deepEqual(flattenSeries(db.query([], 0, 2000)), fullSeries);
  assert.ok(db.stats().blockCount < 8, 'reopen must discard the first superseded parent group');

  for (let index = 0; index < 12; index += 1) {
    const key = `c7:archive:${index}`;
    if (index % 4 === 0) {
      await store.delete(key);
      log.delete(key, { timestamp: 900 + index });
    } else {
      const value = Buffer.from([index, 0, 255, random.int(256)]);
      await store.put(key, value);
      log.put(key, value.toString('base64'), { timestamp: 900 + index });
    }
    await db.ingest('c7_compaction_metric', { host: `host:${index % 3}`, shard: `s${index % 2}` }, 2000 + index, index / 3);
  }
  await db.flush();
  const incrementalEntries = await collect(store.scan());
  const incrementalSeries = flattenSeries(db.query([], 0, 3000));
  const incremental = await createIncrementalBackup(store, db, full.directory, join(directory, 'incremental'), { crypto });
  assert.equal((await verifyBackup(incremental.directory, { crypto })).valid, true);

  const cdcPath = log.filePath;
  const finalLsn = log.lastLSN;
  await fs.appendFile(cdcPath, '{"lsn":999,"type":"PUT","key":"torn');
  log = new CDCLog({ directory: join(directory, 'cdc'), syncOnWrite: true });
  assert.equal(log.lastLSN, finalLsn);
  assert.deepEqual(log.entries.slice(0, fullCdc.length), fullCdc);
  const afterTorn = log.put('c7:after-torn', { ok: true }, { timestamp: 1000 });
  assert.equal(afterTorn.lsn, finalLsn + 1);
  assert.equal(log.read().at(-2).lsn, finalLsn);

  const fullRestore = await restoreBackup(full.directory, join(directory, 'restored-full'), { crypto });
  const fullStore = await LSMStore.open(fullRestore.lsmDir, QUIET_LSM);
  const fullDb = await TSDB.open(fullRestore.tsdbDir, QUIET_TSDB);
  opened.add(fullStore);
  opened.add(fullDb);
  assert.deepEqual(await collect(fullStore.scan()), fullEntries);
  assert.deepEqual(flattenSeries(fullDb.query([], 0, 3000)), fullSeries);
  assert.equal((await new PromQLExecutor(fullDb, { lookbackMs: 100_000 })
    .executeInstant('count_over_time(c7_compaction_metric{host="a",shard="s0"}[2s])', { time: 1900 }))
    .result[0].value[1], '4');

  const incrementalRestore = await restoreBackup(incremental.directory, join(directory, 'restored-incremental'), { crypto });
  const incrementalStore = await LSMStore.open(incrementalRestore.lsmDir, QUIET_LSM);
  const incrementalDb = await TSDB.open(incrementalRestore.tsdbDir, QUIET_TSDB);
  opened.add(incrementalStore);
  opened.add(incrementalDb);
  assert.deepEqual(await collect(incrementalStore.scan()), incrementalEntries);
  assert.deepEqual(flattenSeries(incrementalDb.query([], 0, 3000)), incrementalSeries);
  await incrementalStore.put('c7:restored-only', 'independent');
  assert.equal(await store.get('c7:restored-only'), null);
});

test('isolated Raft proposals stay uncommitted and only replicated operations reach SQL and LSM', { timeout: 120000 }, async (t) => {
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 6,
    dropRate: 0.03,
    duplicateRate: 0.16,
    reorderProbability: 0.5,
    electionTimeoutMs: [32, 72],
    heartbeatIntervalMs: 8,
    snapshotThreshold: 2,
    maxEntriesPerAppend: 1,
  });
  const initialLeader = simulator.waitForLeader({ timeoutMs: 4000 });
  simulator.isolate(initialLeader.id);
  const minority = simulator.propose(initialLeader.id, {
    clientId: 'c7-minority-client',
    type: 'put',
    key: 'c7:minority',
    arg: 'must-not-commit',
  });
  simulator.runFor(240, { maxEvents: 100_000 });
  const minorityRecord = simulator.history.find((entry) => entry.opId === minority);
  assert.equal(minorityRecord.completeTime, null, 'a minority leader must not acknowledge its proposal');
  assert.equal(minorityRecord.ok, false);

  simulator.healAll();
  simulator.network.configure({
    dropRate: 0,
    duplicateRate: 0.08,
    reorderProbability: 0.25,
    minLatencyMs: 1,
    maxLatencyMs: 2,
  });
  let leader = simulator.waitForLeader({ timeoutMs: 6000 });
  for (let index = 0; index < 30; index += 1) {
    if (index === 15) {
      simulator.crashNode(leader.id);
      simulator.scheduleRestart(leader.id, 45);
      leader = simulator.waitForLeader({ timeoutMs: 6000 });
    }
    const operation = simulator.propose(leader.id, {
      clientId: `c7-raft-client:${index % 4}`,
      type: index % 10 === 9 ? 'delete' : 'put',
      key: `c7:consensus:${index % 9}`,
      arg: index % 10 === 9 ? undefined : { index, payload: `value:${index}` },
    });
    assert.equal(simulator.waitForCommit(operation, { timeoutMs: 6000 }).ok, true, `operation ${index}`);
    leader = simulator.waitForLeader({ timeoutMs: 6000 });
  }
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const final = simulator.propose(leader.id, {
    clientId: 'c7-raft-final', type: 'put', key: 'c7:consensus:final', arg: SEED,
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
  const replicated = simulator.stateMachines.get(leader.id).getState();
  assert.equal(Object.hasOwn(replicated, 'c7:minority'), false);
  for (const id of simulator.nodeIds) assert.deepEqual(simulator.stateMachines.get(id).getState(), replicated);
  assert.ok([...simulator.persistedStates.values()].some((state) => state.snapshot !== null));

  const directory = await temporaryDirectory(t, 'raft-materialization');
  const store = await LSMStore.open(join(directory, 'lsm'), QUIET_LSM);
  t.after(() => store.close().catch(() => undefined));
  await store.writeBatch(Object.entries(replicated).map(([key, value]) => ({
    type: 'put', key, value: JSON.stringify(value),
  })));
  for (const [key, value] of Object.entries(replicated)) {
    assert.deepEqual(JSON.parse((await store.get(key)).toString()), value);
  }
  assert.equal(await store.get('c7:minority'), null);
  const sql = new QueryExecutor(store, { batchSize: 3 });
  await sql.execute('CREATE TABLE c7_replicated_state (state_key TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  for (const [key, value] of Object.entries(replicated)) {
    await sql.execute('INSERT INTO c7_replicated_state (state_key, payload) VALUES ($1, $2)', [key, JSON.stringify(value)]);
  }
  const materialized = await sql.execute('SELECT state_key, payload FROM c7_replicated_state ORDER BY state_key');
  assert.deepEqual(materialized.rows, Object.entries(replicated).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({ state_key: key, payload: JSON.stringify(value) })));
  await store.compact({ full: true });
  assert.equal((await sql.execute('SELECT count(state_key) n FROM c7_replicated_state')).rows[0].n, Object.keys(replicated).length);
});

test('aborted protocol frames and disconnected clients leave no partial writes or in-flight leaks', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'protocol-abort-cleanup');
  const engineDirectory = join(directory, 'engine');
  let engine = await AegisEngine.open(engineDirectory, {
    lsm: { ...QUIET_LSM, writeBufferSize: 600, l0FileTrigger: 2 },
    tsdb: QUIET_TSDB,
    cdc: true,
  });
  let rpc = null;
  t.after(async () => {
    await rpc?.close();
    await engine.close().catch(() => undefined);
  });
  const http = await engine.startHTTP({ port: 0 });
  await engine.startRESP({ port: 0 });
  const rpcServer = await engine.startRPC({ port: 0, gracefulTimeout: 100 });
  rpc = new RPCClient({ port: rpcServer.port, poolSize: 3, retries: 0, requestTimeout: 5000 });
  for (let index = 0; index < 90; index += 1) {
    await rpc.put(`c7:network:${String(index).padStart(3, '0')}`, Buffer.from([index, 0, 255]));
  }

  let requestStarted;
  let requestAborted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  const aborted = new Promise((resolve) => { requestAborted = resolve; });
  rpcServer.registerHandler(99, async (_payload, { signal }) => {
    requestStarted();
    await new Promise((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => {
        requestAborted();
        resolve();
      }, { once: true });
    });
    return Buffer.from('late-response');
  });
  const baselineClients = rpcServer.stats().clients;
  const rpcSocket = await rawSocket(rpcServer.port);
  rpcSocket.write(encodeFrame({ streamId: 77, opCode: 99, payload: Buffer.alloc(0) }));
  await started;
  rpcSocket.destroy();
  await aborted;
  await waitUntil(() => rpcServer.stats().clients === baselineClients && rpcServer.stats().inFlight === 0);
  assert.equal(rpcServer.stats().cancelled, 0, 'disconnect cleanup is distinct from explicit cancellation');
  assert.equal((await rpc.ping('after-disconnect')).toString(), 'after-disconnect');

  const partialResp = await rawSocket(engine.resp.port);
  const mset = encodeCommand(['MSET', 'c7:partial:resp:a', 'a', 'c7:partial:resp:b', 'b']);
  partialResp.write(mset.subarray(0, mset.length - 5));
  await delay(10);
  partialResp.destroy();
  await waitUntil(() => engine.resp.clients.size === 0);
  assert.equal(await engine.store.get('c7:partial:resp:a'), null);
  assert.equal(await engine.store.get('c7:partial:resp:b'), null);

  const abortedBody = JSON.stringify({
    samples: [{ metric: 'c7_aborted_http', labels: { host: 'partial' }, timestamp: 100, value: 99 }],
  });
  const httpSocket = await rawSocket(http.port);
  httpSocket.write(`POST /api/v1/tsdb/ingest HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(abortedBody)}\r\nConnection: close\r\n\r\n${abortedBody.slice(0, 37)}`);
  await delay(10);
  httpSocket.destroy();
  await delay(25);
  assert.deepEqual(engine.tsdb.query([{ label: '__name__', operator: '=', value: 'c7_aborted_http' }], 0, 1000), []);

  const maintenance = [];
  for (let round = 0; round < 8; round += 1) {
    maintenance.push(engine.store.compact({ full: round % 2 === 0 }));
    for (let reader = 0; reader < 8; reader += 1) {
      maintenance.push(rpc.scan({ prefix: 'c7:network:', limit: 100 }).then((entries) => {
        assert.equal(entries.length, 90);
        for (const [key, value] of entries) {
          const index = Number(String(key).slice(-3));
          assert.deepEqual(value, Buffer.from([index, 0, 255]));
        }
      }));
    }
  }
  await Promise.all(maintenance);
  assert.equal(rpc.inFlight, 0);
  assert.equal(rpcServer.stats().inFlight, 0);
  const validIngest = await jsonRequest(`http://127.0.0.1:${http.port}`, 'POST', '/api/v1/tsdb/ingest', {
    samples: [
      { metric: 'c7_valid_http', labels: { host: 'a' }, timestamp: 100, value: 1.5 },
      { metric: 'c7_valid_http', labels: { host: 'a' }, timestamp: 200, value: 2.5 },
    ],
  });
  assert.equal(validIngest.status, 201);
  const promql = new PromQLExecutor(engine.tsdb, { lookbackMs: 1000 });
  assert.equal((await promql.executeInstant('sum_over_time(c7_valid_http[1s])', { time: 200 })).result[0].value[1], '4');
  const networkEvents = engine.cdc.read().filter((event) => String(event.key).startsWith('c7:network:'));
  assert.equal(networkEvents.length, 90);
  assert.equal(engine.cdc.read().some((event) => String(event.key).startsWith('c7:partial:')), false);

  await engine.close();
  engine = await AegisEngine.open(engineDirectory, { lsm: QUIET_LSM, tsdb: QUIET_TSDB, cdc: true });
  assert.equal(await engine.store.get('c7:partial:resp:a'), null);
  assert.equal(await engine.store.get('c7:partial:resp:b'), null);
  assert.equal(engine.cdc.read().filter((event) => String(event.key).startsWith('c7:network:')).length, 90);
  assert.deepEqual(engine.tsdb.query([], 0, 200).flatMap((series) => series.samples), [
    { timestamp: 100, value: 1.5 },
    { timestamp: 200, value: 2.5 },
  ]);
});
