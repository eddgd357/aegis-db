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

const SEED = 202794;
const QUIET_LSM = Object.freeze({ backgroundFlush: false, backgroundCompaction: false });
const MAX_UNICODE = '\u{10ffff}';
const SURROGATE_PAIR = '😀';
const ASTRAL_LETTER = '\u{10400}';

/** @returns {Mulberry32} */
function freshRandom() {
  return new Mulberry32(SEED);
}

/** @param {import('node:test').TestContext} t @param {string} name */
async function temporaryDirectory(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c2-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {AsyncIterable<unknown>} iterable */
function collect(iterable) {
  return Array.fromAsync(iterable);
}

/** @param {Mulberry32} random @param {number} maximum */
function randomBytes(random, maximum = 40) {
  const bytes = Buffer.alloc(random.int(maximum + 1));
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = random.int(256);
  return bytes;
}

/** @param {Map<string, { key: Buffer, value: Buffer }>} model */
function cloneBinaryModel(model) {
  return new Map([...model].map(([id, entry]) => [id, {
    key: Buffer.from(entry.key),
    value: Buffer.from(entry.value),
  }]));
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

test('seed 202794 LSM and B+Tree match one binary oracle through batches snapshots compaction and reopen', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'binary-engines');
  const storeOptions = {
    ...QUIET_LSM,
    writeBufferSize: 320,
    l0FileTrigger: 2,
    l1MaxBytes: 1536,
    targetFileSizeBase: 1536,
    maxGrandparentOverlapBytes: 3072,
  };
  let store = await LSMStore.open(join(directory, 'lsm'), storeOptions);
  let tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 6 });
  t.after(async () => {
    await store.close().catch(() => undefined);
    await tree.close().catch(() => undefined);
  });
  const random = freshRandom();
  const model = new Map();
  const keys = [
    Buffer.alloc(0),
    Buffer.from([0]),
    Buffer.from([0, 0, 255]),
    Buffer.from([0xed, 0xa0, 0x80]),
    Buffer.from([255, 255, 255]),
    Buffer.from(MAX_UNICODE),
    Buffer.from(SURROGATE_PAIR),
    ...Array.from({ length: 34 }, (_, index) => Buffer.from(`c2:${String(index).padStart(2, '0')}`)),
  ];
  const boundaryValues = [
    Buffer.alloc(0),
    Buffer.from([0, 13, 10, 0, 255]),
    Buffer.from(MAX_UNICODE),
    Buffer.from(SURROGATE_PAIR),
    Buffer.from(String(Number.MAX_SAFE_INTEGER)),
    Buffer.from(String(Number.MAX_VALUE)),
  ];

  for (let operation = 0; operation < 320; operation += 1) {
    const key = random.pick(keys);
    const choice = random.next();
    if (choice < 0.38) {
      const value = random.chance(0.18) ? random.pick(boundaryValues) : randomBytes(random);
      await Promise.all([store.put(key, value), tree.put(key, value)]);
      modelPut(model, key, value);
    } else if (choice < 0.5) {
      await Promise.all([store.delete(key), tree.delete(key)]);
      modelDelete(model, key);
    } else if (choice < 0.61) {
      const batch = [];
      for (let index = 0; index < random.int(1, 6); index += 1) {
        const batchKey = random.pick(keys);
        if (random.chance(0.35)) batch.push({ type: 'delete', key: batchKey });
        else batch.push({ type: 'put', key: batchKey, value: Buffer.from(`batch:${operation}:${index}`) });
      }
      await Promise.all([
        store.writeBatch(batch),
        ...batch.map((entry) => entry.type === 'delete'
          ? tree.delete(entry.key)
          : tree.put(entry.key, entry.value)),
      ]);
      for (const entry of batch) {
        if (entry.type === 'delete') modelDelete(model, entry.key);
        else modelPut(model, entry.key, entry.value);
      }
    } else if (choice < 0.72) {
      assert.deepEqual(await store.get(key), modelGet(model, key), `LSM get at ${operation}`);
      assert.deepEqual(await tree.get(key), modelGet(model, key), `tree get at ${operation}`);
    } else if (choice < 0.84) {
      const other = random.pick(keys);
      const [start, end] = Buffer.compare(key, other) <= 0 ? [key, other] : [other, key];
      const options = {
        inclusiveStart: random.chance(0.5),
        inclusiveEnd: random.chance(0.5),
        reverse: random.chance(0.5),
        limit: random.chance(0.65) ? random.int(15) : undefined,
      };
      const expected = modelRange(model, start, end, options);
      assert.deepEqual(await collect(store.scan(start, end, options)), expected, `LSM range at ${operation}`);
      assert.deepEqual(await collect(tree.scan(start, end, options)), expected, `tree range at ${operation}`);
    } else if (choice < 0.91) {
      const snapshot = store.createSnapshot();
      const historical = cloneBinaryModel(model);
      for (let index = 0; index < 3; index += 1) {
        const shadowKey = random.pick(keys);
        const value = Buffer.from(`shadow:${operation}:${index}:${SURROGATE_PAIR}`);
        await Promise.all([store.put(shadowKey, value), tree.put(shadowKey, value)]);
        modelPut(model, shadowKey, value);
      }
      await store.flush();
      await store.compact({ full: random.chance(0.5) });
      await assertBinaryEngine(store, historical, { snapshot });
      store.releaseSnapshot(snapshot);
    } else if (choice < 0.96) await store.flush();
    else await store.compact({ full: true });
  }

  const snapshots = [];
  const pending = [];
  for (let operation = 0; operation < 72; operation += 1) {
    if (operation % 12 === 0) {
      await Promise.all(pending);
      pending.length = 0;
      snapshots.push({ snapshot: store.createSnapshot(), model: cloneBinaryModel(model) });
    }
    const key = Buffer.from(`parallel:${operation % 16}`);
    const value = Buffer.from(`${operation}:${MAX_UNICODE}`);
    pending.push(store.put(key, value), tree.put(key, value));
    modelPut(model, key, value);
    if (operation % 9 === 0) pending.push(store.compact({ full: operation % 18 === 0 }));
  }
  await Promise.all(pending);
  await Promise.all([store.flush(), tree.flush()]);
  for (const { snapshot, model: historical } of snapshots) {
    await assertBinaryEngine(store, historical, { snapshot });
    store.releaseSnapshot(snapshot);
  }
  await assertBinaryEngine(store, model);
  await assertBinaryEngine(tree, model);
  assert.equal(tree.size, model.size);
  assert.equal(store.stats().backgroundError, null);
  assert.equal(store.stats().mvcc.activeSnapshots, 0);

  await Promise.all([store.close(), tree.close()]);
  store = await LSMStore.open(join(directory, 'lsm'), storeOptions);
  tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 6 });
  await assertBinaryEngine(store, model);
  await assertBinaryEngine(tree, model);
});

test('rapid crash reopen loops discard torn atomic batches and preserve every complete generation', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'atomic-recovery');
  const options = { ...QUIET_LSM, syncOnWrite: true, closeFlush: false, writeBufferSize: 16_384 };
  let store = await LSMStore.open(directory, options);
  t.after(() => store.close().catch(() => undefined));
  const model = new Map();

  for (let cycle = 0; cycle < 7; cycle += 1) {
    const stableKey = Buffer.from(`stable:${cycle}:${SURROGATE_PAIR}`);
    const stableValue = cycle % 3 === 0 ? Buffer.alloc(0) : Buffer.from([cycle, 0, 255, ...Buffer.from(MAX_UNICODE)]);
    await store.writeBatch([
      { type: 'put', key: stableKey, value: stableValue },
      { type: 'put', key: `stable-pair:${cycle}`, value: `pair:${cycle}` },
    ]);
    modelPut(model, stableKey, stableValue);
    modelPut(model, Buffer.from(`stable-pair:${cycle}`), Buffer.from(`pair:${cycle}`));

    const firstTorn = Buffer.from(`torn-a:${cycle}`);
    const secondTorn = Buffer.from(`torn-b:${cycle}`);
    await store.writeBatch([
      { type: 'put', key: firstTorn, value: randomBytes(freshRandom(), 24 + cycle) },
      { type: 'put', key: secondTorn, value: Buffer.from(MAX_UNICODE) },
    ]);
    const walPath = store.wal.path;
    const bytes = await fs.readFile(walPath);
    assert.ok(bytes.length > cycle + 1);
    await fs.writeFile(walPath, bytes.subarray(0, bytes.length - cycle - 1));

    store = await LSMStore.open(directory, options);
    await assertBinaryEngine(store, model);
    assert.equal(await store.get(firstTorn), null);
    assert.equal(await store.get(secondTorn), null);
    assert.ok(store.stats().wal.recovery.some((entry) => entry.reason !== null));
  }

  await store.close();
  store = await LSMStore.open(directory, options);
  await assertBinaryEngine(store, model);
});

test('TSDB and PromQL preserve an independent sample model across duplicate writes deletes and repeated recovery', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'series-oracle');
  const options = {
    syncOnWrite: false,
    maxHeadSamples: 23,
    blockDurationMs: 100_000,
    outOfOrderWindowMs: 100_000,
    lookbackMs: 100_000,
  };
  let db = await TSDB.open(directory, options);
  t.after(() => db.close().catch(() => undefined));
  const random = freshRandom();
  const model = new Map();
  const tombstones = [];
  const hosts = ['a', 'b', 'zone', MAX_UNICODE, SURROGATE_PAIR, 'quote"\\'];
  const values = [-0, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, Number.MAX_VALUE, -Number.MAX_VALUE];

  for (let operation = 0; operation < 300; operation += 1) {
    const host = random.pick(hosts);
    const labels = { __name__: 'c2_samples', host, empty: '', glyph: MAX_UNICODE };
    const key = canonicalSeriesKey(labels);
    let series = model.get(key);
    if (series === undefined) {
      series = { labels, samples: new Map() };
      model.set(key, series);
    }
    const timestamp = random.int(121) * 25;
    const value = random.chance(0.15) ? random.pick(values) : random.int(32_001) / 16 - 1000;
    await db.ingest('c2_samples', { host, empty: '', glyph: MAX_UNICODE }, timestamp, value);
    series.samples.set(timestamp, value);

    if (operation === 120) {
      const deletedKey = canonicalSeriesKey({ __name__: 'c2_samples', host: 'b', empty: '', glyph: MAX_UNICODE });
      assert.equal(await db.deleteSeries([{ label: 'host', operator: '=', value: 'b' }], 250, 625), 1);
      tombstones.push({ key: deletedKey, startTs: 250, endTs: 625 });
    }
    if (operation % 41 === 40) await db.flush();
    if (operation % 97 === 96) await db.compact();
  }
  await db.flush();
  await db.compact();
  assert.deepEqual(flattenSeries(db.query([], 0, 3000)), flattenSeries(expectedSeries(model, tombstones)));

  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const instant = await promql.executeInstant('c2_samples', { time: 3000 });
  const actualLatest = new Map(instant.result.map((entry) => [entry.metric.host, entry.value[1]]));
  const expectedLatest = new Map(expectedSeries(model, tombstones).map((entry) => [
    entry.labels.host,
    String(entry.samples.at(-1).value),
  ]));
  assert.deepEqual(actualLatest, expectedLatest);
  const expectedCount = expectedSeries(model, tombstones)
    .find((entry) => entry.labels.host === 'b')
    .samples.filter((sample) => sample.timestamp >= 1000 && sample.timestamp <= 2000).length;
  const counted = await promql.executeInstant('count_over_time(c2_samples{host="b"}[1s])', { time: 2000 });
  assert.equal(counted.result.length, 1);
  assert.equal(counted.result[0].value[1], String(expectedCount));
  const range = await promql.executeRange('c2_samples{host="zone"}', { start: 0, end: 3000, step: 250 });
  assert.equal(range.resultType, 'matrix');
  assert.equal(range.result[0].values.at(-1)[1], expectedLatest.get('zone'));

  for (let reopen = 0; reopen < 4; reopen += 1) {
    await db.close();
    db = await TSDB.open(directory, options);
    assert.deepEqual(flattenSeries(db.query([], 0, 4000)), flattenSeries(expectedSeries(model, tombstones)));
    const labels = { __name__: 'c2_samples', host: 'zone', empty: '', glyph: MAX_UNICODE };
    const series = model.get(canonicalSeriesKey(labels));
    const timestamp = 3100 + reopen;
    const value = 10_000 + reopen;
    await db.ingest('c2_samples', { host: 'zone', empty: '', glyph: MAX_UNICODE }, timestamp, value);
    series.samples.set(timestamp, value);
  }
  await db.flush();
  assert.deepEqual(flattenSeries(db.query([], 0, 4000)), flattenSeries(expectedSeries(model, tombstones)));
});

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
        reject(new Error('Timed out waiting for a Cycle 2 RESP reply'));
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
  const deadline = simulator.time + 15_000;
  while (true) {
    const converged = simulator.nodeIds.every((id) => {
      const node = simulator.nodes.get(id);
      return simulator.running.has(id) && node.lastApplied >= commitIndex;
    });
    if (converged) return;
    assert.ok(simulator.queue.nextTime !== null && simulator.time < deadline, 'all Raft replicas must apply the committed suffix');
    simulator.step();
  }
}

test('Raft SQL TSDB PromQL RESP and HTTP agree through failures binary commands and concurrent administration', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'integrated-workflow');
  const store = await LSMStore.open(join(directory, 'lsm'), {
    ...QUIET_LSM,
    writeBufferSize: 384,
    l0FileTrigger: 2,
  });
  const db = await TSDB.open(join(directory, 'tsdb'), {
    syncOnWrite: false,
    maxHeadSamples: 5,
    blockDurationMs: 100_000,
    outOfOrderWindowMs: 100_000,
  });
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 9,
    dropRate: 0.05,
    duplicateRate: 0.14,
    reorderProbability: 0.45,
    electionTimeoutMs: [40, 85],
    heartbeatIntervalMs: 11,
    snapshotThreshold: 3,
    maxEntriesPerAppend: 2,
  });
  const initialLeader = simulator.waitForLeader({ timeoutMs: 4000 });
  for (let index = 0; index < 20; index += 1) {
    simulator.submit({
      clientId: `c2-client:${index % 4}`,
      type: index % 5 === 4 ? 'get' : 'put',
      key: `replicated:${index % 5}`,
      arg: index % 5 === 4 ? undefined : `${index}:${MAX_UNICODE}`,
      atTime: 100 + index * 25,
    });
  }
  simulator.schedule(260, 'fault', { action: 'crash', nodeId: initialLeader.id });
  simulator.schedule(410, 'fault', { action: 'restart', nodeId: initialLeader.id });
  simulator.schedule(460, 'fault', { action: 'partition', groupA: ['n1', 'n2'], groupB: ['n3', 'n4', 'n5'] });
  simulator.schedule(680, 'fault', { action: 'healAll' });
  simulator.schedule(730, 'fault', { action: 'dropLink', from: 'n2', to: 'n4' });
  simulator.runUntil(900, { maxEvents: 150_000 });
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  const leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const finalOperation = simulator.propose(leader.id, {
    clientId: 'c2-final', type: 'put', key: 'final', arg: `${SEED}:${SURROGATE_PAIR}`,
  });
  assert.equal(simulator.waitForCommit(finalOperation, { timeoutMs: 6000 }).ok, true);
  waitForAllApplied(simulator, simulator.nodes.get(leader.id).commitIndex);
  assert.deepEqual(simulator.verifySafety(), {
    ok: true, electionSafety: true, logMatching: true, stateMachineSafety: true, leaderCompleteness: true,
  });
  assert.equal(checkLinearizability(simulator.history).ok, true);
  const expectedReplicaState = simulator.stateMachines.get(leader.id).getState();
  for (const id of simulator.nodeIds) assert.deepEqual(simulator.stateMachines.get(id).getState(), expectedReplicaState);

  const httpServer = new HTTPServer(store, { tsdb: db, raft: simulator, maxBodyBytes: 16_384 });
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
  await sql.execute('CREATE TABLE c2_events (id INT PRIMARY KEY, payload TEXT NOT NULL, score DOUBLE)');
  const rows = [
    [1, '', Number.MAX_VALUE],
    [2, MAX_UNICODE, -Number.MAX_VALUE],
    [3, SURROGATE_PAIR, Number.MAX_SAFE_INTEGER],
    [4, 'ordinary', 42.5],
  ];
  for (const row of rows) {
    assert.equal((await sql.execute('INSERT INTO c2_events (id, payload, score) VALUES ($1, $2, $3)', row)).affectedRows, 1);
  }
  const selected = await sql.execute('SELECT id, payload, score FROM c2_events ORDER BY id ASC');
  const httpSelected = await jsonRequest(base, 'POST', '/api/v1/sql', {
    query: 'SELECT id, payload, score FROM c2_events ORDER BY id ASC',
  });
  assert.equal(httpSelected.status, 200);
  assert.deepEqual(httpSelected.body.rows, selected.rows);
  assert.equal((await sql.execute('UPDATE c2_events SET payload = $1 WHERE id = 2', [`updated:${SURROGATE_PAIR}`])).affectedRows, 1);
  assert.equal((await sql.execute('DELETE FROM c2_events WHERE id = 1')).affectedRows, 1);
  assert.deepEqual((await sql.execute('SELECT id FROM c2_events ORDER BY id DESC')).values, [[4], [3], [2]]);

  const binaryKey = Buffer.from([0, 255, 0, 13, 10]);
  const binaryValue = Buffer.from([255, 0, ...Buffer.from(MAX_UNICODE), 0]);
  assert.equal(await resp.call('SET', binaryKey, binaryValue), 'OK');
  assert.deepEqual(await resp.call('GET', binaryKey), binaryValue);
  assert.equal(await resp.call('MSET', 'c2:empty', Buffer.alloc(0), 'c2:unicode', Buffer.from(MAX_UNICODE)), 'OK');
  assert.deepEqual(await resp.call('MGET', 'c2:empty', 'c2:unicode', 'c2:missing'), [
    Buffer.alloc(0), Buffer.from(MAX_UNICODE), null,
  ]);
  assert.equal(await resp.call('APPEND', 'c2:empty', Buffer.from([0, 13, 10, 255])), 4);
  assert.deepEqual(await resp.call('GET', 'c2:empty'), Buffer.from([0, 13, 10, 255]));
  assert.equal(await resp.call('STRLEN', 'c2:empty'), 4);
  assert.equal(await resp.call('INCRBY', 'c2:int64', 9223372036854775807n), 9223372036854775807n);
  const overflow = await resp.call('DECR', 'c2:int64');
  assert.equal(overflow, 9223372036854775806n);
  assert.ok(await resp.call('INCRBY', 'c2:int64', 2) instanceof RESPError);
  assert.equal(await resp.call('DEL', binaryKey, binaryKey), 1);
  assert.equal(await resp.call('EXISTS', binaryKey), 0);

  const emptyPut = await fetch(`${base}/api/v1/kv/http:empty`, {
    method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(0),
  });
  assert.equal(emptyPut.status, 200);
  assert.equal((await emptyPut.json()).bytes, 0);
  assert.deepEqual(await store.get('http:empty'), Buffer.alloc(0));
  const binaryHttp = Buffer.from([0, 255, 13, 10, ...Buffer.from(SURROGATE_PAIR)]);
  const unicodePath = encodeURIComponent(`http:${MAX_UNICODE}`);
  assert.equal((await jsonRequest(base, 'PUT', `/api/v1/kv/${unicodePath}`, {
    valueBase64: binaryHttp.toString('base64'),
  })).status, 200);
  const binaryGet = await jsonRequest(base, 'GET', `/api/v1/kv/${unicodePath}`);
  assert.deepEqual(Buffer.from(binaryGet.body.valueBase64, 'base64'), binaryHttp);

  const samples = rows.map((row, index) => ({
    metric: 'c2_workflow', labels: { host: `host:${index}`, glyph: MAX_UNICODE },
    timestamp: 1000 + index * 1000, value: index + 0.25,
  }));
  const ingestion = await jsonRequest(base, 'POST', '/api/v1/tsdb/ingest', { samples });
  assert.equal(ingestion.status, 201);
  assert.equal(ingestion.body.ingested, samples.length);
  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const directRange = await promql.executeRange('sum(c2_workflow)', { start: 1000, end: 4000, step: 1000 });
  const httpRange = await jsonRequest(base, 'POST', '/api/v1/promql/query_range', {
    query: 'sum(c2_workflow)', start: 1000, end: 4000, step: 1000,
  });
  assert.equal(httpRange.status, 200);
  assert.deepEqual(httpRange.body.data, directRange);

  const concurrent = [];
  for (let index = 0; index < 30; index += 1) {
    concurrent.push(jsonRequest(base, 'PUT', `/api/v1/kv/network:${index}`, { value: `${index}:${SURROGATE_PAIR}` }));
    if (index % 5 === 0) concurrent.push(jsonRequest(base, 'POST', '/api/v1/admin/compact'));
  }
  const responses = await Promise.all(concurrent);
  assert.ok(responses.every((response) => response.status === 200));
  for (let index = 0; index < 30; index += 1) {
    assert.deepEqual(await store.get(`network:${index}`), Buffer.from(`${index}:${SURROGATE_PAIR}`));
  }
  const scan = await jsonRequest(base, 'GET', '/api/v1/kv?prefix=network%3A&limit=100');
  assert.equal(scan.body.count, 30);
  const raftStatus = await jsonRequest(base, 'GET', '/api/v1/raft/status');
  assert.equal(raftStatus.status, 200);
  assert.equal(raftStatus.body.raft.nodes.length, 5);
  assert.equal((await jsonRequest(base, 'POST', '/api/v1/sql', { query: '' })).status, 400);
  assert.equal((await jsonRequest(base, 'POST', '/api/v1/promql/query', {
    query: 'c2_workflow', time: Number.MAX_SAFE_INTEGER + 1,
  })).status, 400);
  assert.equal((await jsonRequest(base, 'GET', '/api/v1/kv?limit=-1')).status, 400);
});

test('RESP streaming codec roundtrips every split point and contains malformed random frames', () => {
  const random = freshRandom();
  const splitValues = [Buffer.alloc(0), Buffer.from(MAX_UNICODE), 9007199254740993n, [Buffer.from([0, 255]), null]];
  const splitEncoding = Buffer.concat(splitValues.map((value) => encodeRESP(value, 3)));
  for (let split = 0; split <= splitEncoding.length; split += 1) {
    const parser = new RESPParser();
    const decoded = [
      ...parser.push(splitEncoding.subarray(0, split)),
      ...parser.push(Buffer.alloc(0)),
      ...parser.push(splitEncoding.subarray(split)),
    ];
    assert.deepEqual(decoded, splitValues, `RESP split ${split}`);
    assert.equal(parser.bufferedBytes, 0);
  }

  const values = [
    simpleString('OK'),
    new RESPError('ERR cycle two'),
    Buffer.from([0, 13, 10, 255]),
    Buffer.from(SURROGATE_PAIR),
    null,
    true,
    false,
    0,
    -0,
    Number.MAX_VALUE,
    Number.NEGATIVE_INFINITY,
    -9223372036854775808n,
    [Buffer.from('nested'), null, [Number.MAX_SAFE_INTEGER, -1]],
    new Map([[Buffer.from('empty'), Buffer.alloc(0)], [Buffer.from('glyph'), Buffer.from(MAX_UNICODE)]]),
    new Set([Buffer.from('x'), Buffer.from('y')]),
  ];
  const encoded = Buffer.concat(values.map((value) => encodeRESP(value, 3)));
  const parser = new RESPParser();
  const decoded = [];
  let offset = 0;
  while (offset < encoded.length) {
    decoded.push(...parser.push(Buffer.alloc(0)));
    const length = Math.min(random.int(1, 9), encoded.length - offset);
    decoded.push(...parser.push(encoded.subarray(offset, offset + length)));
    offset += length;
  }
  assert.equal(decoded.length, values.length);
  assert.equal(decoded[0], 'OK');
  assert.ok(decoded[1] instanceof RESPError);
  for (let index = 2; index <= 7; index += 1) assert.deepEqual(decoded[index], values[index]);
  assert.equal(decoded[8], 0);
  for (let index = 9; index <= 10; index += 1) assert.deepEqual(decoded[index], values[index]);
  assert.deepEqual(decoded.slice(11), values.slice(11));
  assert.equal(parser.bufferedBytes, 0);

  for (let iteration = 0; iteration < 200; iteration += 1) {
    const fuzzed = new RESPParser({ maxBufferLength: 2048, maxBulkLength: 512, maxLineLength: 256 });
    try {
      fuzzed.push(randomBytes(random, 64));
      assert.ok(fuzzed.bufferedBytes <= 2048);
    } catch (error) {
      assert.ok(error instanceof RESPProtocolError, `unexpected random-input error: ${error}`);
      assert.equal(fuzzed.bufferedBytes, 0);
    }
  }
  assert.throws(() => new RESPParser().push('$2\r\nabcd\r\n'), RESPProtocolError);
  assert.throws(() => new RESPParser({ maxBulkLength: 1 }).push('$2\r\nab\r\n'), RESPProtocolError);
  assert.throws(() => new RESPParser({ maxDepth: 2 }).push('*1\r\n*1\r\n*1\r\n:1\r\n'), RESPProtocolError);
});

/** @param {string} text */
function naiveTerms(text) {
  return text.normalize('NFKC').toLowerCase()
    .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:['’][\p{L}\p{N}][\p{L}\p{N}\p{M}]*)*/gu) ?? [];
}

/** @param {any} left @param {any} right */
function modelCompare(left, right) {
  if (left === null || left === undefined || right === null || right === undefined) return null;
  if (typeof left === 'number' && Number.isNaN(left) || typeof right === 'number' && Number.isNaN(right)) return null;
  if (left === right || typeof left === 'number' && left === 0 && right === 0) return 0;
  return left < right ? -1 : left > right ? 1 : null;
}

/** @param {any} predicate @param {Record<string, any>} row @returns {boolean|null} */
function modelPredicate(predicate, row) {
  if (Array.isArray(predicate.and)) {
    let unknown = false;
    for (const child of predicate.and) {
      const result = modelPredicate(child, row);
      if (result === false) return false;
      if (result === null) unknown = true;
    }
    return unknown ? null : true;
  }
  if (Array.isArray(predicate.or)) {
    let unknown = false;
    for (const child of predicate.or) {
      const result = modelPredicate(child, row);
      if (result === true) return true;
      if (result === null) unknown = true;
    }
    return unknown ? null : false;
  }
  if (predicate.not !== undefined) {
    const result = modelPredicate(predicate.not, row);
    return result === null ? null : !result;
  }
  const actual = row[predicate.column];
  const expected = predicate.value;
  const op = predicate.op;
  if (op === 'is null') return actual === null || actual === undefined;
  if (op === 'is not null') return actual !== null && actual !== undefined;
  if (op === '=' && expected === null) return actual === null || actual === undefined;
  if (op === '!=' && expected === null) return actual !== null && actual !== undefined;
  if (actual === null || actual === undefined || expected === null || expected === undefined) return null;
  if (op === 'in' || op === 'not in') {
    let unknown = false;
    for (const candidate of expected) {
      if (candidate === null) unknown = true;
      else if (modelCompare(actual, candidate) === 0) return op === 'in';
    }
    return unknown ? null : op === 'not in';
  }
  const comparison = modelCompare(actual, expected);
  if (comparison === null) return null;
  switch (op) {
    case '=': return comparison === 0;
    case '!=': return comparison !== 0;
    case '<': return comparison < 0;
    case '<=': return comparison <= 0;
    case '>': return comparison > 0;
    case '>=': return comparison >= 0;
    default: throw new RangeError(`unknown model operator ${op}`);
  }
}

test('search and columnar engines agree with naive token and predicate models on Unicode null NaN and huge values', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'search-columns');
  const random = freshRandom();
  const search = new BM25Index({ stem: false, stopwords: false, maxFuzzyExpansions: 64 });
  const documents = new Map();
  for (let id = 0; id < 84; id += 1) {
    const key = `doc:${id}`;
    const text = id === 0 ? ''
      : id === 1 ? `${MAX_UNICODE} ${SURROGATE_PAIR}`
        : id % 11 === 0 ? `${ASTRAL_LETTER} shared astral:${id}`
          : `shared token${id} document ${id}`;
    search.addDocument(key, text, { id, maximum: Number.MAX_VALUE, glyph: MAX_UNICODE });
    documents.set(key, text);
  }
  for (let id = 0; id < 84; id += 4) {
    const key = `doc:${id}`;
    const text = id % 8 === 0 ? 'shared replacement' : `shared replacement ${SURROGATE_PAIR}`;
    search.updateDocument(key, text);
    documents.set(key, text);
  }
  for (let id = 0; id < 84; id += 9) {
    const key = `doc:${id}`;
    assert.equal(search.deleteDocument(key), true);
    documents.delete(key);
  }
  for (const query of ['shared', 'token2', 'token17', ASTRAL_LETTER, 'missing', '']) {
    const normalized = query.normalize('NFKC').toLowerCase();
    const expected = query === '' ? [] : [...documents]
      .filter(([, text]) => naiveTerms(text).includes(normalized))
      .map(([id]) => id).sort();
    assert.deepEqual(search.search(query, { limit: 200 }).map((entry) => entry.id).sort(), expected, `search ${query}`);
  }
  for (const [query, accept] of [
    ['shared AND token6', (terms) => terms.includes('shared') && terms.includes('token6')],
    ['shared AND NOT token6', (terms) => terms.includes('shared') && !terms.includes('token6')],
    ['token2 OR token17', (terms) => terms.includes('token2') || terms.includes('token17')],
    ['"shared replacement"', (terms) => terms.join(' ').includes('shared replacement')],
  ]) {
    const expected = [...documents].filter(([, text]) => accept(naiveTerms(text))).map(([id]) => id).sort();
    assert.deepEqual(search.search(query, { limit: 200 }).map((entry) => entry.id).sort(), expected, `boolean search ${query}`);
  }
  assert.deepEqual(BM25Index.deserialize(search.serialize()).toJSON(), search.toJSON());
  assert.doesNotMatch(search.getSnippet('doc:1', MAX_UNICODE) ?? '', /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);

  const columnPath = join(directory, 'cycle2.agcf');
  const schema = [
    { name: 'id', type: 'int32' },
    { name: 'score', type: 'float64' },
    { name: 'text', type: 'string' },
    { name: 'active', type: 'bool' },
  ];
  const rows = Array.from({ length: 165 }, (_, id) => ({
    id,
    score: id === 0 ? Number.MAX_VALUE
      : id === 1 ? -Number.MAX_VALUE
        : id === 2 ? -0
          : id % 31 === 0 ? Number.NaN
            : id % 17 === 0 ? null
              : random.int(2001) / 10 - 100,
    text: id % 19 === 0 ? null : id % 11 === 0 ? '' : id % 7 === 0 ? MAX_UNICODE : `row:${id}:${ASTRAL_LETTER}`,
    active: id % 23 === 0 ? null : id % 2 === 0,
  }));
  await ColumnFileWriter.write(columnPath, schema, rows, { rowGroupSize: 37, pageSize: 11, bloomFilters: true });
  const reader = await ColumnFileReader.open(columnPath);
  t.after(() => reader.close().catch(() => undefined));
  assert.deepEqual(await reader.scan(), rows);
  assert.equal(await reader.verifyChecksum(), true);
  const predicates = [
    { column: 'score', op: '>=', value: 0 },
    { column: 'score', op: '!=', value: 0 },
    { column: 'score', op: 'in', value: [0, null] },
    { column: 'score', op: 'not in', value: [0] },
    { column: 'text', op: '=', value: MAX_UNICODE },
    { column: 'text', op: 'is null' },
    { column: 'active', op: 'is not null' },
    { and: [{ column: 'id', op: '>=', value: 20 }, { column: 'id', op: '<', value: 40 }] },
    { or: [{ column: 'text', op: '=', value: '' }, { column: 'active', op: '=', value: false }] },
    { not: { column: 'id', op: '<', value: 100 } },
  ];
  for (const predicate of predicates) {
    const expected = rows.filter((row) => modelPredicate(predicate, row) === true).map((row) => row.id);
    const actual = (await reader.scan({ predicate, columns: ['id'] })).map((row) => row.id);
    assert.deepEqual(actual, expected, `column predicate ${JSON.stringify(predicate)}`);
  }
  const paged = await reader.scan({
    predicate: { column: 'id', op: '>=', value: 50 }, columns: ['id', 'text'], offset: 7, limit: 26,
  });
  assert.deepEqual(paged, rows.filter((row) => row.id >= 50).slice(7, 33).map(({ id, text }) => ({ id, text })));
});

test('CDC replay materialized views and cursor pagination reproduce a mutation oracle after restart', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'cdc-oracle');
  const path = join(directory, 'changes.jsonl');
  let log = new CDCLog(path);
  t.after(() => log.close());
  const random = freshRandom();
  const model = new Map();
  for (let operation = 0; operation < 180; operation += 1) {
    const key = `key:${operation % 29}`;
    if (operation % 19 === 18) {
      log.commitTransaction(`tx:${operation}`, { timestamp: operation });
    } else if (operation % 7 === 6 || random.chance(0.12)) {
      log.delete(key, { timestamp: operation });
      model.delete(key);
    } else {
      const value = {
        group: `g${operation % 5}`,
        amount: operation % 23 - 11,
        huge: operation % 41 === 0 ? Number.MAX_SAFE_INTEGER : null,
        glyph: operation % 13 === 0 ? MAX_UNICODE : SURROGATE_PAIR,
        empty: operation % 17 === 0 ? '' : null,
      };
      log.put(key, value, { timestamp: operation });
      model.set(key, value);
    }
  }
  const expectedEntries = [...model].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => ({ key, value }));
  assert.deepEqual(MaterializedView.recompute(log.entries).entries(), expectedEntries);
  const definition = { groupBy: 'group', aggregates: { count: 'count', total: ['sum', 'amount'] } };
  const expectedGroups = new Map();
  for (const { group, amount } of model.values()) {
    const aggregate = expectedGroups.get(group) ?? { group, count: 0, total: 0 };
    aggregate.count += 1;
    aggregate.total += amount;
    expectedGroups.set(group, aggregate);
  }
  assert.deepEqual(MaterializedView.recompute(log.entries, definition).rows(), [...expectedGroups.values()]
    .sort((left, right) => left.group.localeCompare(right.group)));
  const paged = [];
  let cursor = 0;
  do {
    const page = log.paginate(cursor, 7);
    paged.push(...page.events);
    assert.ok(page.events.length <= 7);
    cursor = page.nextCursor;
    if (!page.hasMore) break;
  } while (true);
  assert.deepEqual(paged.map((event) => event.lsn), log.entries.map((event) => event.lsn));
  assert.equal(new Set(paged.map((event) => event.lsn)).size, paged.length);
  const offset = log.entries[Math.floor(log.entries.length / 2)].lsn;
  log.commit('cycle2-consumer', offset);
  const expectedUnread = log.read({ afterLsn: offset }).map((event) => event.lsn);
  log.close();
  log = new CDCLog(path);
  assert.equal(log.offset('cycle2-consumer'), offset);
  assert.deepEqual(log.readGroup('cycle2-consumer').map((event) => event.lsn), expectedUnread);
  assert.deepEqual(MaterializedView.recompute(log.entries).entries(), expectedEntries);
});

/** @param {Set<number>} vertices @param {Map<string, { source: number, target: number, directed: boolean, weight: number }>} edges @param {number} source */
function naiveShortestPaths(vertices, edges, source) {
  const distances = new Map([...vertices].map((id) => [id, id === source ? 0 : Number.POSITIVE_INFINITY]));
  const pending = new Set(vertices);
  while (pending.size > 0) {
    let current = null;
    for (const id of pending) {
      if (current === null || distances.get(id) < distances.get(current)
        || distances.get(id) === distances.get(current) && id < current) current = id;
    }
    if (current === null || distances.get(current) === Number.POSITIVE_INFINITY) break;
    pending.delete(current);
    for (const edge of edges.values()) {
      let target = null;
      if (edge.source === current) target = edge.target;
      else if (!edge.directed && edge.target === current) target = edge.source;
      if (target === null || !pending.has(target)) continue;
      const candidate = distances.get(current) + edge.weight;
      if (candidate < distances.get(target)) distances.set(target, candidate);
    }
  }
  return distances;
}

test('graph vector and geo indexes match exact models after cascaded deletion snapshots and filtered queries', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'graph-vector-geo');
  const random = freshRandom();
  const graph = new GraphStore();
  const vertices = new Set();
  for (let id = 0; id < 42; id += 1) {
    graph.addVertex(id, id % 2 === 0 ? ['Even', 'Cycle2'] : ['Odd', 'Cycle2'], {
      name: `vertex:${id}:${MAX_UNICODE}`, empty: id % 13 === 0 ? '' : null,
    });
    vertices.add(id);
  }
  const edges = new Map();
  for (let id = 0; id < 110; id += 1) {
    const source = random.int(42);
    const target = random.int(42);
    const directed = random.chance(0.72);
    const weight = 1 + id % 9;
    graph.addEdge(`edge:${id}`, source, target, 'LINK', { weight, glyph: SURROGATE_PAIR }, { directed });
    edges.set(`edge:${id}`, { source, target, directed, weight });
  }
  for (let id = 0; id < 110; id += 10) {
    assert.equal(graph.deleteEdge(`edge:${id}`), true);
    edges.delete(`edge:${id}`);
  }
  for (const id of [4, 17, 38]) {
    assert.equal(graph.deleteVertex(id), true);
    vertices.delete(id);
    for (const [edgeId, edge] of edges) {
      if (edge.source === id || edge.target === id) edges.delete(edgeId);
    }
  }
  for (const id of vertices) {
    const expectedOut = new Set();
    const expectedIn = new Set();
    for (const edge of edges.values()) {
      if (edge.source === id) expectedOut.add(edge.target);
      if (!edge.directed && edge.target === id) expectedOut.add(edge.source);
      if (edge.target === id) expectedIn.add(edge.source);
      if (!edge.directed && edge.source === id) expectedIn.add(edge.target);
    }
    assert.deepEqual(new Set(graph.outNeighbors(id)), expectedOut, `out neighbors ${id}`);
    assert.deepEqual(new Set(graph.inNeighbors(id)), expectedIn, `in neighbors ${id}`);
    assert.deepEqual(new Set(graph.neighbors(id, 'both')), new Set([...expectedOut, ...expectedIn]));
  }
  const restoredGraph = GraphStore.fromBinary(graph.toBinary());
  assert.deepEqual(restoredGraph.toJSON(), graph.toJSON());
  for (const source of [0, 3, 9, 20, 41]) {
    if (!vertices.has(source)) continue;
    const expected = naiveShortestPaths(vertices, edges, source);
    for (const target of [1, 12, 25, 39]) {
      if (!vertices.has(target)) continue;
      assert.equal(dijkstra(graph, source, target).distance, expected.get(target), `distance ${source} -> ${target}`);
    }
  }
  const patternGraph = new GraphStore();
  for (const id of ['start', 'middle', 'other', 'target']) patternGraph.addVertex(id, 'Path');
  patternGraph.addEdge('sm', 'start', 'middle', 'LINK', { weight: 1 });
  patternGraph.addEdge('mt', 'middle', 'target', 'LINK', { weight: 2 });
  patternGraph.addEdge('so', 'start', 'other', 'LINK', { weight: 8 });
  patternGraph.addEdge('ot', 'other', 'target', 'LINK', { weight: 1 });
  assert.deepEqual(dijkstra(patternGraph, 'start', 'target').path, ['start', 'middle', 'target']);
  assert.deepEqual(executePattern(patternGraph, 'MATCH (a:Path)-[r:LINK]->(b:Path) RETURN a.id AS source, b.id AS target ORDER BY source, target'), [
    { source: 'middle', target: 'target' },
    { source: 'other', target: 'target' },
    { source: 'start', target: 'middle' },
    { source: 'start', target: 'other' },
  ]);

  const vectors = new HNSWIndex({ dimension: 4, metric: 'euclidean', M: 6, efConstruction: 64, efSearch: 512, seed: SEED });
  const vectorModel = new Map();
  for (let id = 0; id < 78; id += 1) {
    const vector = id === 0 ? Float32Array.of(Number.MAX_SAFE_INTEGER, -0, 0, 1)
      : Float32Array.from({ length: 4 }, () => random.next() * 40 - 20);
    vectors.add(id, vector, { id, group: id % 2 === 0 ? 'even' : 'odd', glyph: MAX_UNICODE });
    vectorModel.set(id, vector);
  }
  for (let id = 0; id < 78; id += 8) {
    assert.equal(vectors.delete(id), true);
    vectorModel.delete(id);
  }
  for (let id = 0; id < 78; id += 12) {
    const vector = Float32Array.of(id / 8, -id / 4, Number.MAX_SAFE_INTEGER, -0);
    vectors.upsert(id, vector, { id, group: id % 2 === 0 ? 'even' : 'odd', updated: true });
    vectorModel.set(id, vector);
  }
  const restoredVectors = HNSWIndex.deserialize(vectors.serialize());
  for (let queryIndex = 0; queryIndex < 16; queryIndex += 1) {
    const query = Float32Array.from({ length: 4 }, () => random.next() * 40 - 20);
    for (const [index, filter] of [[vectors, null], [restoredVectors, null], [vectors, (metadata) => metadata.group === 'even']]) {
      const expected = [...vectorModel]
        .filter(([id, vector]) => filter === null || filter({ group: id % 2 === 0 ? 'even' : 'odd' }, id))
        .map(([id, vector]) => ({ id, distance: euclideanDistance(query, vector) }))
        .sort((left, right) => left.distance - right.distance || left.id - right.id)
        .slice(0, 9).map((entry) => entry.id);
      const options = { efSearch: 512 };
      if (filter !== null) options.filter = filter;
      assert.deepEqual(index.search(query, 9, options).map((entry) => entry.id), expected, `vector query ${queryIndex}`);
    }
  }
  assert.deepEqual(vectors.search([0, 0, 0, 0], 0), []);
  assert.equal(vectors.search([0, 0, 0, 0], 1000, { efSearch: 512 }).length, vectorModel.size);

  const tree = new RTree({ maxEntries: 5, minEntries: 2 });
  const geoModel = new Map();
  for (let id = 0; id < 64; id += 1) {
    const lat = random.next() * 178 - 89;
    const lon = random.next() * 358 - 179;
    const bbox = {
      minLat: lat,
      maxLat: Math.min(90, lat + random.next() * 5),
      minLon: lon,
      maxLon: Math.min(180, lon + random.next() * 7),
    };
    const value = { id, bbox, glyph: id % 16 === 0 ? MAX_UNICODE : SURROGATE_PAIR };
    tree.insert(bbox, value);
    geoModel.set(id, value);
  }
  for (let id = 0; id < 64; id += 8) {
    const value = geoModel.get(id);
    assert.equal(tree.remove(value, value.bbox), true);
    geoModel.delete(id);
  }
  for (let queryIndex = 0; queryIndex < 16; queryIndex += 1) {
    const lat = random.next() * 180 - 90;
    const lon = random.next() * 360 - 180;
    const query = { minLat: lat, maxLat: Math.min(90, lat + 14), minLon: lon, maxLon: Math.min(180, lon + 18) };
    const expected = [...geoModel.values()].filter((entry) => bboxIntersects(entry.bbox, query))
      .map((entry) => entry.id).sort((left, right) => left - right);
    assert.deepEqual(tree.search(query).map((entry) => entry.id).sort((left, right) => left - right), expected);
  }
  const center = { lat: -33.8688, lon: 151.2093 };
  const nearest = tree.knn(center, 9, { withDistances: true });
  const expectedNearest = [...geoModel.values()]
    .map((entry) => ({ id: entry.id, distance: distanceToBoundingBox(center, entry.bbox) }))
    .sort((left, right) => left.distance - right.distance || left.id - right.id).slice(0, 9);
  assert.deepEqual(nearest.map((entry) => ({ id: entry.value.id, distance: entry.distance })), expectedNearest);
  for (const point of [
    { lat: 0, lon: 0 }, { lat: 90, lon: 180 }, { lat: -90, lon: -180 },
    { lat: Number.MIN_VALUE, lon: -Number.MIN_VALUE }, { lat: 51.5074, lon: -0.1278 },
  ]) {
    const hash = encodeGeohash(point, 22);
    const decoded = decodeGeohash(hash);
    assert.ok(decoded.bounds.minLat <= point.lat && point.lat <= decoded.bounds.maxLat);
    const normalizedLon = point.lon === 180 ? -180 : point.lon;
    assert.ok(decoded.bounds.minLon <= normalizedLon && normalizedLon <= decoded.bounds.maxLon);
  }
  assert.equal(haversineDistance(center, center), 0);
});
