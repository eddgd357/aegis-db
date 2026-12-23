import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BPlusTree } from '../src/btree/btree.mjs';
import { CDCLog } from '../src/cdc/cdc-log.mjs';
import { MaterializedView } from '../src/cdc/materialized-view.mjs';
import { ColumnFileReader, ColumnFileWriter } from '../src/columnar/column-file.mjs';
import { decodeGeohash, distanceToBoundingBox, encodeGeohash, haversineDistance } from '../src/geo/geohash.mjs';
import { RTree, bboxIntersects } from '../src/geo/rtree.mjs';
import { dijkstra } from '../src/graph/algorithms.mjs';
import { GraphStore } from '../src/graph/graph-store.mjs';
import { executePattern } from '../src/graph/pattern-query.mjs';
import { QueryExecutor } from '../src/query/executor.mjs';
import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import RaftSimulator, { Mulberry32, checkLinearizability } from '../src/raft/simulator.mjs';
import { HTTPServer } from '../src/server/http-server.mjs';
import {
  RESPError,
  RESPParser,
  RESPProtocolError,
  encodeCommand,
  encodeRESP,
  simpleString,
} from '../src/server/resp-codec.mjs';
import { RESPServer } from '../src/server/resp-server.mjs';
import { BM25Index } from '../src/search/bm25-index.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { canonicalSeriesKey } from '../src/tsdb/index.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import { euclideanDistance } from '../src/vector/distance.mjs';
import { HNSWIndex } from '../src/vector/hnsw.mjs';

const SEED = 202697;
const QUIET_LSM = Object.freeze({ backgroundFlush: false, backgroundCompaction: false });
const MAX_UNICODE = '\u{10ffff}';
const SURROGATE_PAIR = '😀';

/** @returns {Mulberry32} */
function freshRandom() {
  return new Mulberry32(SEED);
}

/** @param {import('node:test').TestContext} t @param {string} name */
async function temporaryDirectory(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c1-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {AsyncIterable<unknown>} iterable */
function collect(iterable) {
  return Array.fromAsync(iterable);
}

/** @param {Mulberry32} random @param {number} maximum */
function randomBytes(random, maximum = 32) {
  const bytes = Buffer.alloc(random.int(maximum + 1));
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = random.int(256);
  return bytes;
}

/** @param {Map<string, { key: Buffer, value: Buffer }>} model */
function modelEntries(model) {
  return [...model.values()]
    .sort((left, right) => Buffer.compare(left.key, right.key))
    .map(({ key, value }) => [Buffer.from(key), Buffer.from(value)]);
}

/** @param {{ scan: Function }} engine @param {Map<string, { key: Buffer, value: Buffer }>} model @param {object} [options] */
async function assertBinaryEngine(engine, model, options = {}) {
  assert.deepEqual(await collect(engine.scan(undefined, undefined, options)), modelEntries(model));
}

/** @param {Map<string, { key: Buffer, value: Buffer }>} model @param {Buffer} key @param {Buffer} value */
function modelPut(model, key, value) {
  model.set(key.toString('hex'), { key: Buffer.from(key), value: Buffer.from(value) });
}

/** @param {Map<string, { key: Buffer, value: Buffer }>} model @param {Buffer} key */
function modelDelete(model, key) {
  model.delete(key.toString('hex'));
}

/** @param {Map<string, { key: Buffer, value: Buffer }>} model @param {Buffer} key */
function modelGet(model, key) {
  const entry = model.get(key.toString('hex'));
  return entry === undefined ? null : Buffer.from(entry.value);
}

/** @param {Map<string, { key: Buffer, value: Buffer }>} model @param {Buffer} start @param {Buffer} end @param {object} options */
function modelRange(model, start, end, options) {
  const inclusiveStart = options.inclusiveStart ?? true;
  const inclusiveEnd = options.inclusiveEnd ?? false;
  const entries = modelEntries(model).filter(([key]) => {
    const first = Buffer.compare(key, start);
    const last = Buffer.compare(key, end);
    return (first > 0 || inclusiveStart && first === 0)
      && (last < 0 || inclusiveEnd && last === 0);
  });
  if (options.reverse) entries.reverse();
  return entries.slice(0, options.limit);
}

class ChaosRESPClient {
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
  }

  /** @param {number} port */
  static async connect(port) {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return new ChaosRESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a differential RESP reply'));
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
    for (const waiter of this.waiters) clearTimeout(waiter.timer);
    this.waiters.length = 0;
  }
}

/** @param {string} base @param {string} method @param {string} path @param {unknown} [body] */
async function jsonRequest(base, method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) };
}

/** @param {RaftSimulator} simulator @param {number} commitIndex */
function waitForAllApplied(simulator, commitIndex) {
  const deadline = simulator.time + 10_000;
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

/** @param {Map<string, { labels: Record<string, string>, samples: Map<number, number> }>} model @param {Array<{ key: string, startTs: number, endTs: number }>} tombstones */
function expectedSeries(model, tombstones = []) {
  return [...model.entries()].map(([key, series]) => ({
    key,
    labels: { ...series.labels },
    samples: [...series.samples.entries()]
      .filter(([timestamp]) => !tombstones.some((tombstone) => tombstone.key === key
        && timestamp >= tombstone.startTs && timestamp <= tombstone.endTs))
      .sort((left, right) => left[0] - right[0])
      .map(([timestamp, value]) => ({ timestamp, value })),
  })).filter((series) => series.samples.length > 0)
    .sort((left, right) => left.key.localeCompare(right.key))
    .map(({ labels, samples }) => ({ labels, samples }));
}

/** @param {ReturnType<typeof expectedSeries>} series */
function flattenSeries(series) {
  return series.map((entry) => ({
    labels: entry.labels,
    samples: entry.samples.map((sample) => [sample.timestamp, sample.value]),
  }));
}

test('seed 202697 LSM differential campaign preserves binary state, ranges, snapshots, and compactions', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'lsm-differential');
  const options = {
    ...QUIET_LSM,
    writeBufferSize: 384,
    l0FileTrigger: 2,
    l1MaxBytes: 2048,
    targetFileSizeBase: 2048,
    maxGrandparentOverlapBytes: 4096,
  };
  let store = await LSMStore.open(directory, options);
  t.after(() => store.close().catch(() => undefined));
  const random = freshRandom();
  const model = new Map();
  const keys = [
    Buffer.alloc(0),
    Buffer.from([0]),
    Buffer.from([0, 255, 0]),
    Buffer.from([255, 255]),
    Buffer.from(MAX_UNICODE),
    Buffer.from(SURROGATE_PAIR),
    ...Array.from({ length: 26 }, (_, index) => Buffer.from(`key:${String(index).padStart(2, '0')}`)),
  ];
  const boundaryValues = [
    Buffer.alloc(0),
    Buffer.from([0, 13, 10, 255]),
    Buffer.from(MAX_UNICODE),
    Buffer.from(SURROGATE_PAIR),
    Buffer.from(String(Number.MAX_SAFE_INTEGER)),
    Buffer.from(String(Number.MAX_VALUE)),
  ];

  for (let operation = 0; operation < 420; operation += 1) {
    const choice = random.next();
    const key = random.pick(keys);
    if (choice < 0.43) {
      const value = random.chance(0.16) ? random.pick(boundaryValues) : randomBytes(random, 48);
      await store.put(key, value);
      modelPut(model, key, value);
    } else if (choice < 0.55) {
      await store.delete(key);
      modelDelete(model, key);
    } else if (choice < 0.64) {
      const batch = [];
      for (let index = 0; index < random.int(1, 5); index += 1) {
        const batchKey = random.pick(keys);
        if (random.chance(0.3)) batch.push({ type: 'delete', key: batchKey });
        else batch.push({ type: 'put', key: batchKey, value: Buffer.from(`batch:${operation}:${index}`) });
      }
      await store.writeBatch(batch);
      for (const entry of batch) {
        if (entry.type === 'delete') modelDelete(model, entry.key);
        else modelPut(model, entry.key, entry.value);
      }
    } else if (choice < 0.73) {
      assert.deepEqual(await store.get(key), modelGet(model, key), `point read at operation ${operation}`);
    } else if (choice < 0.84) {
      const other = random.pick(keys);
      const [start, end] = Buffer.compare(key, other) <= 0 ? [key, other] : [other, key];
      const scanOptions = {
        inclusiveStart: random.chance(0.5),
        inclusiveEnd: random.chance(0.5),
        reverse: random.chance(0.5),
        limit: random.chance(0.5) ? random.int(12) : undefined,
      };
      assert.deepEqual(await collect(store.scan(start, end, scanOptions)), modelRange(model, start, end, scanOptions),
        `range at operation ${operation}`);
    } else if (choice < 0.9) {
      const snapshot = store.createSnapshot();
      const historical = new Map([...model].map(([id, entry]) => [id, {
        key: Buffer.from(entry.key), value: Buffer.from(entry.value),
      }]));
      for (let index = 0; index < 3; index += 1) {
        const shadowKey = random.pick(keys);
        const value = Buffer.from(`shadow:${operation}:${index}`);
        await store.put(shadowKey, value);
        modelPut(model, shadowKey, value);
      }
      await store.flush();
      await store.compact({ full: random.chance(0.5) });
      await assertBinaryEngine(store, historical, { snapshot });
      store.releaseSnapshot(snapshot);
    } else if (choice < 0.95) await store.flush();
    else await store.compact({ full: true });
  }

  const historicalSnapshots = [];
  const concurrent = [];
  for (let operation = 0; operation < 90; operation += 1) {
    const key = Buffer.from(`concurrent:${operation % 18}`);
    const value = Buffer.from(`writer:${operation}:${MAX_UNICODE}`);
    if (operation % 15 === 0) {
      await Promise.all(concurrent);
      const snapshot = store.createSnapshot();
      historicalSnapshots.push({ snapshot, model: new Map([...model].map(([id, entry]) => [id, {
        key: Buffer.from(entry.key), value: Buffer.from(entry.value),
      }])) });
    }
    concurrent.push(store.put(key, value));
    modelPut(model, key, value);
    if (operation % 11 === 0) concurrent.push(store.compact({ full: operation % 22 === 0 }));
  }
  await Promise.all(concurrent);
  for (const { snapshot, model: historical } of historicalSnapshots) {
    await assertBinaryEngine(store, historical, { snapshot });
    store.releaseSnapshot(snapshot);
  }
  await assertBinaryEngine(store, model);
  assert.equal(store.stats().backgroundError, null);
  assert.equal(store.stats().mvcc.activeSnapshots, 0);

  await store.close();
  store = await LSMStore.open(directory, options);
  await assertBinaryEngine(store, model);
});

test('rapid torn-WAL crash and reopen loops recover only complete differential history', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'crash-loops');
  const options = { ...QUIET_LSM, syncOnWrite: true, closeFlush: false, writeBufferSize: 4096 };
  let store = await LSMStore.open(directory, options);
  t.after(() => store.close().catch(() => undefined));
  const model = new Map();

  for (let cycle = 0; cycle < 5; cycle += 1) {
    const intactKey = Buffer.from(`cycle:${cycle}:${SURROGATE_PAIR}`);
    const intactValue = cycle % 2 === 0 ? Buffer.alloc(0) : Buffer.from([cycle, 0, 255]);
    await store.put(intactKey, intactValue);
    modelPut(model, intactKey, intactValue);
    await store.put(`torn:${cycle}`, 'incomplete-tail');
    const activePath = store.wal.path;
    const bytes = await fs.readFile(activePath);
    await fs.writeFile(activePath, bytes.subarray(0, bytes.length - (cycle + 1)));

    store = await LSMStore.open(directory, options);
    await assertBinaryEngine(store, model);
    assert.equal(await store.get(`torn:${cycle}`), null);
    assert.ok(store.stats().wal.recovery.some((entry) => entry.reason !== null));
  }

  await store.close();
  store = await LSMStore.open(directory, options);
  await assertBinaryEngine(store, model);
});

test('TSDB and PromQL match an independent sample oracle through flushes, deletes, compaction, and reopen', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'tsdb-differential');
  const options = {
    syncOnWrite: false,
    maxHeadSamples: 31,
    blockDurationMs: 100_000,
    outOfOrderWindowMs: 100_000,
    lookbackMs: 100_000,
  };
  let db = await TSDB.open(directory, options);
  t.after(() => db.close().catch(() => undefined));
  const random = freshRandom();
  const model = new Map();
  const tombstones = [];
  const hosts = ['a', 'b', 'empty', MAX_UNICODE, SURROGATE_PAIR, 'zone'];
  const values = [-0, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, Number.MAX_VALUE, -Number.MAX_VALUE];

  for (let operation = 0; operation < 360; operation += 1) {
    const host = random.pick(hosts);
    const labels = { __name__: 'chaos_samples', host, empty: '', glyph: MAX_UNICODE };
    const key = canonicalSeriesKey(labels);
    let series = model.get(key);
    if (series === undefined) {
      series = { labels, samples: new Map() };
      model.set(key, series);
    }
    const timestamp = 1000 + random.int(180) * 10;
    const value = random.chance(0.14) ? random.pick(values) : random.int(20_001) / 8 - 1250;
    await db.ingest('chaos_samples', { host, empty: '', glyph: MAX_UNICODE }, timestamp, value);
    series.samples.set(timestamp, value);

    if (operation === 150) {
      const deletedKey = canonicalSeriesKey({ __name__: 'chaos_samples', host: 'a', empty: '', glyph: MAX_UNICODE });
      const tombstone = { key: deletedKey, startTs: 1100, endTs: 1250 };
      assert.equal(await db.deleteSeries([{ label: 'host', operator: '=', value: 'a' }], 1100, 1250), 1);
      tombstones.push(tombstone);
    }
    if (operation % 47 === 46) await db.flush();
    if (operation % 89 === 88) await db.compact();
  }
  await db.flush();
  await db.compact();
  assert.deepEqual(flattenSeries(db.query([], 0, 5000)), flattenSeries(expectedSeries(model, tombstones)));

  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const instant = await promql.executeInstant('chaos_samples', { time: 5000 });
  const actualLatest = new Map(instant.result.map((entry) => [entry.metric.host, entry.value[1]]));
  const expectedLatest = new Map(expectedSeries(model, tombstones).map((entry) => [
    entry.labels.host, String(entry.samples.at(-1).value),
  ]));
  assert.deepEqual(actualLatest, expectedLatest);
  const range = await promql.executeRange('chaos_samples{host="b"}', { start: 1000, end: 1200, step: 50 });
  assert.equal(range.resultType, 'matrix');
  assert.ok(range.result[0].values.length > 0);

  for (let reopen = 0; reopen < 3; reopen += 1) {
    await db.close();
    db = await TSDB.open(directory, options);
    assert.deepEqual(flattenSeries(db.query([], 0, 5000)), flattenSeries(expectedSeries(model, tombstones)));
    const labels = { __name__: 'chaos_samples', host: 'zone', empty: '', glyph: MAX_UNICODE };
    const key = canonicalSeriesKey(labels);
    const series = model.get(key);
    const timestamp = 3000 + reopen;
    const value = 9000 + reopen;
    await db.ingest('chaos_samples', { host: 'zone', empty: '', glyph: MAX_UNICODE }, timestamp, value);
    series.samples.set(timestamp, value);
  }
  await db.flush();
  assert.deepEqual(flattenSeries(db.query([], 0, 5000)), flattenSeries(expectedSeries(model, tombstones)));
});

test('LSM SQL TSDB PromQL Raft RESP and HTTP workflow agrees across direct and network execution', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'integrated');
  const store = await LSMStore.open(join(directory, 'lsm'), {
    ...QUIET_LSM, writeBufferSize: 512, l0FileTrigger: 2,
  });
  const db = await TSDB.open(join(directory, 'tsdb'), {
    syncOnWrite: false, maxHeadSamples: 7, blockDurationMs: 100_000, outOfOrderWindowMs: 100_000,
  });
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 3,
    minLatencyMs: 1,
    maxLatencyMs: 8,
    dropRate: 0.04,
    duplicateRate: 0.12,
    reorderProbability: 0.4,
    electionTimeoutMs: [45, 90],
    heartbeatIntervalMs: 12,
    snapshotThreshold: 3,
    maxEntriesPerAppend: 2,
  });
  const initialLeader = simulator.waitForLeader({ timeoutMs: 3000 });
  for (let index = 0; index < 12; index += 1) {
    simulator.submit({
      clientId: `client:${index % 3}`,
      type: index % 4 === 3 ? 'get' : 'put',
      key: `shared:${index % 4}`,
      arg: index % 4 === 3 ? undefined : `${index}:${MAX_UNICODE}`,
      atTime: 120 + index * 40,
    });
  }
  simulator.schedule(300, 'fault', { action: 'crash', nodeId: initialLeader.id });
  simulator.schedule(440, 'fault', { action: 'restart', nodeId: initialLeader.id });
  simulator.schedule(480, 'fault', { action: 'partition', groupA: ['n1'], groupB: ['n2', 'n3'] });
  simulator.schedule(650, 'fault', { action: 'healAll' });
  simulator.runUntil(800, { maxEvents: 100_000 });
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  const leader = simulator.waitForLeader({ timeoutMs: 5000 });
  const finalOperation = simulator.propose(leader.id, { clientId: 'final', type: 'put', key: 'final', arg: SEED });
  assert.equal(simulator.waitForCommit(finalOperation, { timeoutMs: 5000 }).ok, true);
  waitForAllApplied(simulator, simulator.nodes.get(leader.id).commitIndex);
  assert.deepEqual(simulator.verifySafety(), {
    ok: true, electionSafety: true, logMatching: true, stateMachineSafety: true, leaderCompleteness: true,
  });
  assert.equal(checkLinearizability(simulator.history).ok, true);
  const expectedReplicaState = simulator.stateMachines.get(leader.id).getState();
  for (const id of simulator.nodeIds) assert.deepEqual(simulator.stateMachines.get(id).getState(), expectedReplicaState);

  const httpServer = new HTTPServer(store, { tsdb: db, raft: simulator, maxBodyBytes: 8192 });
  const respServer = new RESPServer(store);
  await httpServer.listen(0, '127.0.0.1');
  await respServer.listen(0, '127.0.0.1');
  const resp = await ChaosRESPClient.connect(respServer.port);
  t.after(async () => {
    resp.close();
    await respServer.close();
    await httpServer.close();
    await store.close().catch(() => undefined);
    await db.close().catch(() => undefined);
  });
  const base = `http://127.0.0.1:${httpServer.port}`;

  const sql = new QueryExecutor(store);
  await sql.execute('CREATE TABLE chaos_events (id INT PRIMARY KEY, payload TEXT NOT NULL, score DOUBLE)');
  const rows = [
    [1, '', Number.MAX_VALUE],
    [2, MAX_UNICODE, -Number.MAX_VALUE],
    [3, SURROGATE_PAIR, Number.MAX_SAFE_INTEGER],
    [4, 'ordinary', -0],
  ];
  for (const row of rows) {
    assert.equal((await sql.execute('INSERT INTO chaos_events (id, payload, score) VALUES ($1, $2, $3)', row)).affectedRows, 1);
  }
  const selected = await sql.execute('SELECT id, payload, score FROM chaos_events ORDER BY id ASC');
  const httpSelected = await jsonRequest(base, 'POST', '/api/v1/sql', {
    query: 'SELECT id, payload, score FROM chaos_events ORDER BY id ASC',
  });
  assert.equal(httpSelected.status, 200);
  assert.deepEqual(httpSelected.body.rows, selected.rows);
  assert.equal((await sql.execute('UPDATE chaos_events SET payload = $1 WHERE id = 2', [`updated:${SURROGATE_PAIR}`])).affectedRows, 1);
  assert.equal((await sql.execute('DELETE FROM chaos_events WHERE id = 1')).affectedRows, 1);

  const binaryKey = Buffer.from([0, 255, 13, 10]);
  const binaryValue = Buffer.from([0, 255, 0, ...Buffer.from(MAX_UNICODE)]);
  assert.equal(await resp.call('SET', binaryKey, binaryValue), 'OK');
  assert.deepEqual(await resp.call('GET', binaryKey), binaryValue);
  assert.equal(await resp.call('SET', 'resp:empty', Buffer.alloc(0)), 'OK');
  assert.equal(await resp.call('STRLEN', 'resp:empty'), 0);
  assert.equal(await resp.call('INCRBY', 'resp:int64', 9223372036854775807n), 9223372036854775807n);
  const overflow = await resp.call('INCR', 'resp:int64');
  assert.ok(overflow instanceof RESPError);
  assert.match(overflow.message, /overflow/);
  assert.deepEqual(await resp.call('ECHO', Buffer.from([0, 13, 10, 255])), Buffer.from([0, 13, 10, 255]));

  const emptyPut = await fetch(`${base}/api/v1/kv/http:empty`, {
    method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(0),
  });
  assert.equal(emptyPut.status, 200);
  assert.equal((await emptyPut.json()).bytes, 0);
  const emptyGet = await jsonRequest(base, 'GET', '/api/v1/kv/http:empty');
  assert.equal(emptyGet.body.valueBase64, '');
  assert.deepEqual(await store.get('http:empty'), Buffer.alloc(0));

  const samples = rows.map((row, index) => ({
    metric: 'workflow_metric', labels: { host: `host:${index}`, glyph: MAX_UNICODE },
    timestamp: 1000 + index * 1000, value: index + 0.5,
  }));
  assert.equal(await db.ingestBatch(samples), samples.length);
  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const directRange = await promql.executeRange('sum(workflow_metric)', { start: 1000, end: 4000, step: 1000 });
  const httpRange = await jsonRequest(base, 'POST', '/api/v1/promql/query_range', {
    query: 'sum(workflow_metric)', start: 1000, end: 4000, step: 1000,
  });
  assert.equal(httpRange.status, 200);
  assert.deepEqual(httpRange.body.data, directRange);

  const concurrent = [];
  for (let index = 0; index < 24; index += 1) {
    concurrent.push(jsonRequest(base, 'PUT', `/api/v1/kv/concurrent:${index}`, { value: `${index}:${SURROGATE_PAIR}` }));
    if (index % 6 === 0) concurrent.push(jsonRequest(base, 'POST', '/api/v1/admin/compact'));
  }
  const responses = await Promise.all(concurrent);
  assert.ok(responses.every((response) => response.status === 200));
  for (let index = 0; index < 24; index += 1) {
    assert.deepEqual(await store.get(`concurrent:${index}`), Buffer.from(`${index}:${SURROGATE_PAIR}`));
  }
  const raftStatus = await jsonRequest(base, 'GET', '/api/v1/raft/status');
  assert.equal(raftStatus.status, 200);
  assert.equal(raftStatus.body.raft.nodes.length, 3);
  assert.equal((await jsonRequest(base, 'POST', '/api/v1/sql', { query: '' })).status, 400);
  assert.equal((await jsonRequest(base, 'POST', '/api/v1/promql/query', {
    query: 'workflow_metric', time: Number.MAX_SAFE_INTEGER + 1,
  })).status, 400);
});

test('B+Tree and LSM execute one binary mutation script with matching scans and recovery', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'btree-lsm');
  let tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 8 });
  let store = await LSMStore.open(join(directory, 'lsm'), { ...QUIET_LSM, writeBufferSize: 512 });
  t.after(async () => {
    await tree.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  });
  const random = freshRandom();
  const model = new Map();
  const keys = [
    Buffer.alloc(0), Buffer.from([0, 255]), Buffer.from(MAX_UNICODE), Buffer.from(SURROGATE_PAIR),
    ...Array.from({ length: 44 }, (_, index) => Buffer.from(`tree:${String(index).padStart(2, '0')}`)),
  ];

  for (let operation = 0; operation < 240; operation += 1) {
    const key = random.pick(keys);
    const choice = random.next();
    if (choice < 0.58) {
      const value = operation % 19 === 0 ? Buffer.alloc(0) : randomBytes(random, 40);
      await Promise.all([tree.put(key, value), store.put(key, value)]);
      modelPut(model, key, value);
    } else if (choice < 0.78) {
      const [treeDeleted, storeSequence] = await Promise.all([tree.delete(key), store.delete(key)]);
      assert.equal(typeof treeDeleted, 'boolean');
      assert.ok(Number.isSafeInteger(storeSequence));
      modelDelete(model, key);
    } else {
      assert.deepEqual(await tree.get(key), modelGet(model, key));
      assert.deepEqual(await store.get(key), modelGet(model, key));
    }
    if (operation % 31 === 30) {
      const other = random.pick(keys);
      const [start, end] = Buffer.compare(key, other) <= 0 ? [key, other] : [other, key];
      const options = { inclusiveStart: true, inclusiveEnd: random.chance(0.5), reverse: random.chance(0.5), limit: 11 };
      assert.deepEqual(await collect(tree.scan(start, end, options)), modelRange(model, start, end, options));
      assert.deepEqual(await collect(store.scan(start, end, options)), modelRange(model, start, end, options));
    }
  }
  await assertBinaryEngine(tree, model);
  await assertBinaryEngine(store, model);
  assert.equal(tree.size, model.size);
  await Promise.all([tree.close(), store.close()]);
  tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 8 });
  store = await LSMStore.open(join(directory, 'lsm'), { ...QUIET_LSM, writeBufferSize: 512 });
  await assertBinaryEngine(tree, model);
  await assertBinaryEngine(store, model);
});

test('search graph and columnar engines agree with naive models on Unicode nulls and huge numbers', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'analytical-engines');
  const random = freshRandom();

  const search = new BM25Index({ maxFuzzyExpansions: 32 });
  const documents = new Map();
  for (let id = 0; id < 72; id += 1) {
    const text = id % 9 === 0 ? `${MAX_UNICODE} ${SURROGATE_PAIR}` : `needle${id} shared document ${id}`;
    search.addDocument(id, text, { id });
    documents.set(id, text);
  }
  for (let id = 0; id < 72; id += 3) {
    const text = id % 2 === 0 ? 'shared replacement' : `needle${id} ${SURROGATE_PAIR}`;
    search.updateDocument(id, text);
    documents.set(id, text);
  }
  for (let id = 1; id < 72; id += 11) {
    assert.equal(search.deleteDocument(id), true);
    documents.delete(id);
  }
  for (const id of [0, 2, 5, 17, 35, 70]) {
    const expected = [...documents].filter(([, text]) => text.toLowerCase().split(/\s+/u).includes(`needle${id}`))
      .map(([key]) => key).sort((a, b) => a - b);
    const actual = search.search(`needle${id}`, { limit: 100 }).map((entry) => entry.id).sort((a, b) => a - b);
    assert.deepEqual(actual, expected);
  }
  assert.deepEqual(search.search('', { limit: 100 }), []);
  assert.deepEqual(BM25Index.deserialize(search.serialize()).toJSON(), search.toJSON());
  assert.doesNotMatch(search.getSnippet(0, MAX_UNICODE) ?? '', /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);

  const graph = new GraphStore();
  const adjacency = new Map();
  for (let id = 0; id < 36; id += 1) {
    graph.addVertex(id, id % 2 === 0 ? ['Even'] : ['Odd'], { name: `vertex:${id}:${MAX_UNICODE}` });
    adjacency.set(id, new Set());
  }
  for (let id = 0; id < 85; id += 1) {
    const source = random.int(36);
    const target = random.int(36);
    const directed = random.chance(0.7);
    graph.addEdge(`edge:${id}`, source, target, 'LINK', { weight: 1 + id % 5 }, { directed });
    adjacency.get(source).add(target);
    if (!directed) adjacency.get(target).add(source);
  }
  assert.deepEqual(GraphStore.fromBinary(graph.toBinary()).toJSON(), graph.toJSON());
  for (let source = 0; source < 36; source += 7) {
    const expected = new Set([source]);
    const queue = [source];
    for (let head = 0; head < queue.length; head += 1) {
      for (const target of adjacency.get(queue[head])) {
        if (!expected.has(target)) {
          expected.add(target);
          queue.push(target);
        }
      }
    }
    assert.deepEqual(new Set(graph.outNeighbors(source)), adjacency.get(source));
  }
  const pathGraph = new GraphStore();
  for (const id of ['s', 'a', 'b', 'target']) pathGraph.addVertex(id, 'Path');
  pathGraph.addEdge('sa', 's', 'a', 'LINK', { weight: 2 });
  pathGraph.addEdge('ab', 'a', 'b', 'LINK', { weight: 2 });
  pathGraph.addEdge('sb', 's', 'b', 'LINK', { weight: 9 });
  pathGraph.addEdge('bt', 'b', 'target', 'LINK', { weight: 1 });
  assert.deepEqual(dijkstra(pathGraph, 's', 'target').path, ['s', 'a', 'b', 'target']);
  assert.deepEqual(executePattern(pathGraph, 'MATCH (a:Path)-[r:LINK]->(b:Path) RETURN a.id AS source, b.id AS target ORDER BY source, target'), [
    { source: 'a', target: 'b' }, { source: 'b', target: 'target' }, { source: 's', target: 'a' }, { source: 's', target: 'b' },
  ]);

  const columnPath = join(directory, 'rows.agcf');
  const schema = [
    { name: 'id', type: 'int32' },
    { name: 'score', type: 'float64' },
    { name: 'text', type: 'string' },
    { name: 'active', type: 'bool' },
  ];
  const rows = Array.from({ length: 180 }, (_, id) => ({
    id,
    score: id === 0 ? Number.MAX_VALUE : id === 1 ? -0 : id % 13 === 0 ? null : id / 7,
    text: id % 17 === 0 ? null : id % 5 === 0 ? MAX_UNICODE : `row:${id}:${SURROGATE_PAIR}`,
    active: id % 19 === 0 ? null : id % 2 === 0,
  }));
  await ColumnFileWriter.write(columnPath, schema, rows, { rowGroupSize: 43, pageSize: 17, bloomFilters: true });
  const reader = await ColumnFileReader.open(columnPath);
  t.after(() => reader.close().catch(() => undefined));
  assert.deepEqual(await reader.scan(), rows);
  assert.deepEqual(await reader.scan({ predicate: { column: 'id', op: '>=', value: 150 }, columns: ['id', 'text'] }),
    rows.filter((row) => row.id >= 150).map(({ id, text }) => ({ id, text })));
  assert.deepEqual(await reader.scan({ predicate: { column: 'score', op: 'is null' }, columns: ['id'] }),
    rows.filter((row) => row.score === null).map(({ id }) => ({ id })));
  assert.equal(await reader.verifyChecksum(), true);
});

test('vector CDC and geo indexes match exact models after deletion snapshots and replay', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'indexes-cdc-geo');
  const random = freshRandom();

  const vectors = new HNSWIndex({ dimension: 4, metric: 'euclidean', M: 6, efConstruction: 40, efSearch: 256, seed: SEED });
  const vectorModel = new Map();
  for (let id = 0; id < 72; id += 1) {
    const vector = Float32Array.from({ length: 4 }, () => random.next() * 20 - 10);
    vectors.add(id, vector, { id, glyph: MAX_UNICODE });
    vectorModel.set(id, vector);
  }
  for (let id = 0; id < 72; id += 7) {
    assert.equal(vectors.delete(id), true);
    vectorModel.delete(id);
  }
  for (let id = 0; id < 72; id += 11) {
    const vector = Float32Array.of(id / 10, -id / 20, 0, 1);
    vectors.upsert(id, vector, { id, updated: true });
    vectorModel.set(id, vector);
  }
  const restoredVectors = HNSWIndex.deserialize(vectors.serialize());
  for (let queryIndex = 0; queryIndex < 12; queryIndex += 1) {
    const query = Float32Array.from({ length: 4 }, () => random.next() * 20 - 10);
    const expected = [...vectorModel].map(([id, vector]) => ({ id, distance: euclideanDistance(query, vector) }))
      .sort((left, right) => left.distance - right.distance || left.id - right.id).slice(0, 8).map((entry) => entry.id);
    assert.deepEqual(vectors.search(query, 8, { efSearch: 256 }).map((entry) => entry.id), expected);
    assert.deepEqual(restoredVectors.search(query, 8, { efSearch: 256 }).map((entry) => entry.id), expected);
  }
  assert.deepEqual(vectors.search([0, 0, 0, 0], 0), []);

  const cdcPath = join(directory, 'changes.jsonl');
  let log = new CDCLog(cdcPath);
  const cdcModel = new Map();
  for (let operation = 0; operation < 140; operation += 1) {
    const key = `key:${operation % 23}`;
    if (operation % 17 === 16) {
      log.commitTransaction(`tx:${operation}`, { timestamp: operation });
    } else if (operation % 5 === 4) {
      log.delete(key, { timestamp: operation });
      cdcModel.delete(key);
    } else {
      const value = { bucket: `bucket:${operation % 4}`, amount: operation, glyph: operation % 13 === 0 ? MAX_UNICODE : SURROGATE_PAIR };
      log.put(key, value, { timestamp: operation });
      cdcModel.set(key, value);
    }
  }
  const incremental = MaterializedView.recompute(log.entries);
  assert.deepEqual(incremental.entries(), [...cdcModel].sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({ key, value })));
  const definition = { groupBy: 'bucket', aggregates: { count: 'count', total: ['sum', 'amount'] } };
  assert.deepEqual(MaterializedView.recompute(log.entries, definition).rows(),
    (() => {
      const view = new MaterializedView(definition);
      view.applyMany(log.entries);
      return view.rows();
    })());
  log.commit('worker', 70);
  log.close();
  log = new CDCLog(cdcPath);
  assert.equal(log.offset('worker'), 70);
  assert.deepEqual(log.readGroup('worker').map((event) => event.lsn), log.read({ afterLsn: 70 }).map((event) => event.lsn));
  assert.deepEqual(MaterializedView.recompute(log.entries).entries(), incremental.entries());
  log.close();

  const tree = new RTree({ maxEntries: 5, minEntries: 2 });
  const geoModel = new Map();
  for (let id = 0; id < 54; id += 1) {
    const lat = random.next() * 170 - 85;
    const lon = random.next() * 360 - 180;
    const bbox = { minLat: lat, maxLat: Math.min(90, lat + random.next() * 4), minLon: lon, maxLon: Math.min(180, lon + random.next() * 6) };
    const value = { id, bbox };
    tree.insert(bbox, value);
    geoModel.set(id, value);
  }
  for (let id = 0; id < 54; id += 9) {
    const value = geoModel.get(id);
    assert.equal(tree.remove(value, value.bbox), true);
    geoModel.delete(id);
  }
  for (let queryIndex = 0; queryIndex < 12; queryIndex += 1) {
    const lat = random.next() * 170 - 85;
    const lon = random.next() * 360 - 180;
    const query = { minLat: lat, maxLat: Math.min(90, lat + 12), minLon: lon, maxLon: Math.min(180, lon + 15) };
    const expected = [...geoModel.values()].filter((entry) => bboxIntersects(entry.bbox, query)).map((entry) => entry.id).sort((a, b) => a - b);
    assert.deepEqual(tree.search(query).map((entry) => entry.id).sort((a, b) => a - b), expected);
  }
  const center = { lat: 12, lon: 34 };
  const nearest = tree.knn(center, 7, { withDistances: true });
  const expectedNearest = [...geoModel.values()].map((entry) => ({ id: entry.id, distance: distanceToBoundingBox(center, entry.bbox) }))
    .sort((left, right) => left.distance - right.distance || left.id - right.id).slice(0, 7);
  assert.deepEqual(nearest.map((entry) => ({ id: entry.value.id, distance: entry.distance })), expectedNearest);

  for (const point of [{ lat: 0, lon: 0 }, { lat: 90, lon: 0 }, { lat: -90, lon: 180 }, { lat: 51.5, lon: -0.125 }]) {
    const hash = encodeGeohash(point, 20);
    const decoded = decodeGeohash(hash);
    assert.ok(decoded.bounds.minLat <= point.lat && point.lat <= decoded.bounds.maxLat);
    const normalizedLon = point.lon === 180 ? -180 : point.lon;
    assert.ok(decoded.bounds.minLon <= normalizedLon && normalizedLon <= decoded.bounds.maxLon);
  }
  assert.equal(haversineDistance(center, center), 0);
});

test('RESP codec survives seeded fragmentation empty chunks binary Unicode and malformed frames', () => {
  const random = freshRandom();
  const values = [
    simpleString('OK'),
    new RESPError('ERR differential'),
    Buffer.alloc(0),
    Buffer.from([0, 13, 10, 255]),
    Buffer.from(MAX_UNICODE),
    Buffer.from(SURROGATE_PAIR),
    null,
    true,
    false,
    0,
    -0,
    Number.MAX_VALUE,
    Number.POSITIVE_INFINITY,
    9007199254740993n,
    [Buffer.from('nested'), null, [1, 2, 3]],
    new Map([[Buffer.from('key'), Buffer.from('value')], [Buffer.from('number'), 42]]),
    new Set([Buffer.from('a'), Buffer.from('b')]),
  ];
  const encoded = Buffer.concat(values.map((value) => encodeRESP(value, 3)));
  const parser = new RESPParser();
  const decoded = [];
  let offset = 0;
  while (offset < encoded.length) {
    decoded.push(...parser.push(Buffer.alloc(0)));
    const length = Math.min(random.int(1, 12), encoded.length - offset);
    decoded.push(...parser.push(encoded.subarray(offset, offset + length)));
    offset += length;
  }
  assert.equal(decoded.length, values.length);
  assert.equal(decoded[0], 'OK');
  assert.ok(decoded[1] instanceof RESPError);
  for (let index = 2; index <= 9; index += 1) assert.deepEqual(decoded[index], values[index]);
  assert.equal(decoded[10], 0);
  assert.deepEqual(decoded.slice(11), values.slice(11));
  assert.equal(parser.bufferedBytes, 0);

  const bytewise = new RESPParser();
  const bytewiseValues = [];
  for (const byte of encoded) bytewiseValues.push(...bytewise.push(Buffer.from([byte])));
  assert.deepEqual(bytewiseValues, decoded);

  for (let iteration = 0; iteration < 160; iteration += 1) {
    const fuzzed = new RESPParser({ maxBufferLength: 4096, maxBulkLength: 1024, maxLineLength: 512 });
    const bytes = randomBytes(random, 48);
    try {
      fuzzed.push(bytes);
      assert.ok(fuzzed.bufferedBytes <= 4096);
    } catch (error) {
      assert.ok(error instanceof RESPProtocolError, `unexpected malformed-input error: ${error}`);
      assert.equal(fuzzed.bufferedBytes, 0);
    }
  }
  assert.throws(() => new RESPParser().push('$3\r\nabcd\r\n'), RESPProtocolError);
  assert.throws(() => new RESPParser({ maxBulkLength: 2 }).push('$3\r\nabc\r\n'), RESPProtocolError);
  assert.throws(() => new RESPParser({ maxDepth: 2 }).push('*1\r\n*1\r\n*1\r\n:1\r\n'), RESPProtocolError);
});
