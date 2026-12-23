import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BPlusTree } from '../src/btree/btree.mjs';
import { CDCLog, DELETE, PUT } from '../src/cdc/cdc-log.mjs';
import { MaterializedView } from '../src/cdc/materialized-view.mjs';
import { ColumnFileReader, ColumnFileWriter } from '../src/columnar/column-file.mjs';
import { decodeGeohash, distanceToBoundingBox, encodeGeohash } from '../src/geo/geohash.mjs';
import { RTree, bboxContains, bboxIntersects } from '../src/geo/rtree.mjs';
import { bfs, dfs, dijkstra } from '../src/graph/algorithms.mjs';
import { GraphStore } from '../src/graph/graph-store.mjs';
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
import { dotProductDistance } from '../src/vector/distance.mjs';
import { HNSWIndex } from '../src/vector/hnsw.mjs';

const SEED = 202988;
const QUIET_LSM = Object.freeze({ backgroundFlush: false, backgroundCompaction: false });
const MAX_UNICODE = '\u{10ffff}';
const SURROGATE_PAIR = '😀';
const COMBINING_UNICODE = 'e\u0301\u{1d11e}';

/** @returns {Mulberry32} */
function freshRandom() {
  return new Mulberry32(SEED);
}

/** @param {import('node:test').TestContext} t @param {string} name */
async function temporaryDirectory(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c4-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {AsyncIterable<unknown>} iterable */
function collect(iterable) {
  return Array.fromAsync(iterable);
}

/** @param {Mulberry32} random @param {number} maximum */
function randomBytes(random, maximum = 56) {
  const bytes = Buffer.alloc(random.int(maximum + 1));
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = random.int(256);
  return bytes;
}

/** @param {Map<string, { key: Buffer, value: Buffer }>} model */
function cloneBinaryModel(model) {
  return new Map([...model].map(([id, entry]) => [id, {
    key: Buffer.from(entry.key), value: Buffer.from(entry.value),
  }]));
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
function modelDelete(model, key) {
  model.delete(key.toString('hex'));
}

/** @param {Map<string, { key: Buffer, value: Buffer }>} model @param {Buffer} key */
function modelGet(model, key) {
  const entry = model.get(key.toString('hex'));
  return entry === undefined ? null : Buffer.from(entry.value);
}

/** @param {{ scan: Function }} engine @param {Map<string, { key: Buffer, value: Buffer }>} model @param {object} [options] */
async function assertBinaryEngine(engine, model, options = {}) {
  const expected = modelEntries(model);
  if (options.reverse) expected.reverse();
  assert.deepEqual(await collect(engine.scan(undefined, undefined, options)), expected);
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
        reject(new Error('Timed out waiting for a Cycle 4 RESP reply'));
      }, 5000);
      this.waiters.push(waiter);
    });
  }

  /** @param {Array<string|number|bigint|Uint8Array>} args */
  encode(args) {
    return encodeCommand(args.map((argument) => (
      typeof argument === 'number' || typeof argument === 'bigint' ? String(argument) : argument
    )));
  }

  call(...args) {
    const reply = this.next();
    this.socket.write(this.encode(args));
    return reply;
  }

  /** @param {Array<string|number|bigint|Uint8Array>} args @param {Mulberry32} random */
  fragmentedCall(args, random) {
    const reply = this.next();
    const bytes = this.encode(args);
    let offset = 0;
    while (offset < bytes.length) {
      const length = Math.min(random.int(1, 5), bytes.length - offset);
      this.socket.write(bytes.subarray(offset, offset + length));
      offset += length;
    }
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

test('seed 202988 LSM and B+Tree preserve one binary model through snapshots scans and concurrent maintenance', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'binary-model');
  const options = {
    ...QUIET_LSM,
    writeBufferSize: 320,
    l0FileTrigger: 2,
    l1MaxBytes: 1800,
    targetFileSizeBase: 1600,
    maxGrandparentOverlapBytes: 3200,
  };
  let store = await LSMStore.open(join(directory, 'lsm'), options);
  let tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 6 });
  t.after(async () => {
    await store.close().catch(() => undefined);
    await tree.close().catch(() => undefined);
  });
  const random = freshRandom();
  const model = new Map();
  const keys = [
    Buffer.alloc(0), Buffer.from([0]), Buffer.from([0, 0, 255]), Buffer.from([255]),
    Buffer.from([255, 0, 255]), Buffer.from(MAX_UNICODE), Buffer.from(SURROGATE_PAIR),
    Buffer.from(COMBINING_UNICODE),
    ...Array.from({ length: 42 }, (_, index) => Buffer.from(`c4:${String(index).padStart(2, '0')}`)),
  ];
  const boundaries = [
    Buffer.alloc(0), Buffer.from([0, 255, 13, 10]), Buffer.from(MAX_UNICODE),
    Buffer.from(COMBINING_UNICODE), Buffer.from(String(Number.MAX_VALUE)),
    Buffer.from(String(Number.MAX_SAFE_INTEGER + 1)),
  ];

  for (let operation = 0; operation < 320; operation += 1) {
    const key = random.pick(keys);
    const choice = random.next();
    if (choice < 0.39) {
      const value = random.chance(0.2) ? random.pick(boundaries) : randomBytes(random);
      await Promise.all([store.put(key, value), tree.put(key, value)]);
      modelPut(model, key, value);
    } else if (choice < 0.5) {
      await Promise.all([store.delete(key), tree.delete(key)]);
      modelDelete(model, key);
    } else if (choice < 0.59) {
      const batch = Array.from({ length: random.int(1, 7) }, (_, index) => {
        const batchKey = random.pick(keys);
        return random.chance(0.25) ? { type: 'delete', key: batchKey }
          : { type: 'put', key: batchKey, value: Buffer.from(`atomic:${operation}:${index}:${SURROGATE_PAIR}`) };
      });
      await store.writeBatch(batch);
      await Promise.all(batch.map((entry) => entry.type === 'delete'
        ? tree.delete(entry.key) : tree.put(entry.key, entry.value)));
      for (const entry of batch) {
        if (entry.type === 'delete') modelDelete(model, entry.key);
        else modelPut(model, entry.key, entry.value);
      }
    } else if (choice < 0.68) {
      assert.deepEqual(await store.get(key), modelGet(model, key), `LSM point read ${operation}`);
      assert.deepEqual(await tree.get(key), modelGet(model, key), `tree point read ${operation}`);
    } else if (choice < 0.78) {
      const other = random.pick(keys);
      const [start, end] = Buffer.compare(key, other) <= 0 ? [key, other] : [other, key];
      const scanOptions = {
        inclusiveStart: random.chance(0.5), inclusiveEnd: random.chance(0.5),
        reverse: random.chance(0.5), limit: random.chance(0.65) ? random.int(16) : undefined,
      };
      const expected = modelRange(model, start, end, scanOptions);
      assert.deepEqual(await collect(store.scan(start, end, scanOptions)), expected, `LSM range ${operation}`);
      assert.deepEqual(await collect(tree.scan(start, end, scanOptions)), expected, `tree range ${operation}`);
    } else if (choice < 0.87) {
      const snapshot = store.createSnapshot();
      const historical = cloneBinaryModel(model);
      const shadowKey = random.pick(keys);
      const shadowValue = Buffer.from(`shadow:${operation}:${MAX_UNICODE}`);
      await Promise.all([store.put(shadowKey, shadowValue), tree.put(shadowKey, shadowValue)]);
      modelPut(model, shadowKey, shadowValue);
      await store.flush();
      await store.compact({ full: random.chance(0.5) });
      assert.deepEqual(await store.get(shadowKey, { snapshot }), modelGet(historical, shadowKey));
      await assertBinaryEngine(store, historical, { snapshot, reverse: random.chance(0.5) });
      store.releaseSnapshot(snapshot);
    } else if (choice < 0.94) await store.flush();
    else await store.compact({ full: true });
  }

  const treeModel = cloneBinaryModel(model);
  const historical = [];
  const pending = [];
  for (let operation = 0; operation < 72; operation += 1) {
    if (operation % 18 === 0) {
      await Promise.all(pending);
      pending.length = 0;
      historical.push({ snapshot: store.createSnapshot(), model: cloneBinaryModel(model) });
    }
    const key = Buffer.from(`parallel:${operation % 16}`);
    const value = operation % 12 === 0 ? Buffer.alloc(0) : Buffer.from(`${operation}:${COMBINING_UNICODE}`);
    const write = store.put(key, value);
    pending.push(write);
    modelPut(model, key, value);
    if (operation % 9 === 0) pending.push(store.compact({ full: operation % 18 === 0 }));
    if (operation % 8 === 0) pending.push(write.then(() => store.get(key)).then((actual) => {
      assert.deepEqual(actual, value);
    }));
  }
  await Promise.all(pending);
  for (const { snapshot, model: expected } of historical) {
    await assertBinaryEngine(store, expected, { snapshot });
    store.releaseSnapshot(snapshot);
  }
  await assertBinaryEngine(store, model);
  assert.equal(store.stats().backgroundError, null);
  assert.equal(store.stats().mvcc.activeSnapshots, 0);

  await Promise.all([store.close(), tree.close()]);
  store = await LSMStore.open(join(directory, 'lsm'), options);
  tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 6 });
  await assertBinaryEngine(store, model);
  await assertBinaryEngine(tree, treeModel);
});

test('rapid unclosed multi-segment WAL recovery discards torn commits without losing earlier generations', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'wal-generations');
  const options = {
    ...QUIET_LSM, syncOnWrite: true, closeFlush: false, writeBufferSize: 512, maxWalSize: 900,
  };
  let store = await LSMStore.open(directory, options);
  t.after(() => store.close().catch(() => undefined));
  const model = new Map();

  for (let cycle = 0; cycle < 7; cycle += 1) {
    const batch = Array.from({ length: 9 }, (_, index) => ({
      type: index % 4 === 3 ? 'delete' : 'put',
      key: Buffer.from(`recovery:${index % 5}`),
      value: Buffer.from(`cycle:${cycle}:index:${index}:${MAX_UNICODE}`),
    }));
    await store.writeBatch(batch);
    for (const entry of batch) {
      if (entry.type === 'delete') modelDelete(model, entry.key);
      else modelPut(model, entry.key, entry.value);
    }
    const intactKey = Buffer.from(`intact:${cycle}:${SURROGATE_PAIR}`);
    const intactValue = cycle % 3 === 0 ? Buffer.alloc(0) : Buffer.from([cycle, 0, 255]);
    await store.put(intactKey, intactValue);
    modelPut(model, intactKey, intactValue);
    await store.put(`torn:${cycle}`, 'uncommitted-tail');
    const bytes = await fs.readFile(store.wal.path);
    await fs.writeFile(store.wal.path, bytes.subarray(0, bytes.length - cycle - 1));

    store = await LSMStore.open(directory, options);
    await assertBinaryEngine(store, model);
    assert.equal(await store.get(`torn:${cycle}`), null);
    assert.ok(store.stats().wal.recovery.some((entry) => entry.reason !== null), `torn WAL cycle ${cycle}`);
  }
  await store.compact({ full: true });
  await assertBinaryEngine(store, model);
  await store.close();
  store = await LSMStore.open(directory, options);
  await assertBinaryEngine(store, model);
});

test('TSDB duplicate history tombstones and PromQL agree with independent models after compaction and reopen', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'series-model');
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
  const hosts = ['a', 'b', 'c', '', MAX_UNICODE, SURROGATE_PAIR, COMBINING_UNICODE];
  const values = [Number.MAX_VALUE, -Number.MAX_VALUE, Number.MAX_SAFE_INTEGER,
    Number.MIN_SAFE_INTEGER, Number.MIN_VALUE, -Number.MIN_VALUE];

  for (let operation = 0; operation < 340; operation += 1) {
    const host = random.pick(hosts);
    const labels = { __name__: 'c4_samples', host, zone: `z${operation % 3}`, empty: '', glyph: MAX_UNICODE };
    const key = canonicalSeriesKey(labels);
    let series = model.get(key);
    if (series === undefined) {
      series = { labels, samples: new Map() };
      model.set(key, series);
    }
    const timestamp = -1000 + random.int(180) * 25;
    const value = random.chance(0.16) ? random.pick(values) : random.int(8001) / 16 - 250;
    await db.ingest('c4_samples', { host, zone: labels.zone, empty: '', glyph: MAX_UNICODE }, timestamp, value);
    series.samples.set(timestamp, value);
    if (operation === 125) {
      const deletedLabels = { __name__: 'c4_samples', host: 'c', zone: 'z1', empty: '', glyph: MAX_UNICODE };
      tombstones.push({ key: canonicalSeriesKey(deletedLabels), startTs: -250, endTs: 750 });
      assert.equal(await db.deleteSeries([
        { label: 'host', operator: '=', value: 'c' },
        { label: 'zone', operator: '=', value: 'z1' },
      ], -250, 750), 1);
    }
    if (operation % 41 === 40) await db.flush();
    if (operation % 97 === 96) await db.compact();
  }
  await db.flush();
  await db.compact();
  let expected = expectedSeries(model, tombstones);
  assert.deepEqual(flattenSeries(db.query([], -2000, 5000)), flattenSeries(expected));

  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const latest = await promql.executeInstant('c4_samples', { time: 4000 });
  const expectedLatest = new Map(expected.map((series) => [
    canonicalSeriesKey(series.labels), String(series.samples.at(-1).value),
  ]));
  assert.deepEqual(new Map(latest.result.map((entry) => [canonicalSeriesKey(entry.metric), entry.value[1]])), expectedLatest);
  const aggregate = await promql.executeInstant('sum by (zone) (c4_samples)', { time: 4000 });
  const expectedZones = new Map();
  for (const series of expected) {
    const zone = series.labels.zone;
    expectedZones.set(zone, (expectedZones.get(zone) ?? 0) + series.samples.at(-1).value);
  }
  assert.deepEqual(new Map(aggregate.result.map((entry) => [entry.metric.zone, entry.value[1]])),
    new Map([...expectedZones].map(([zone, value]) => [zone, String(value)])));

  const selected = expected.find((series) => series.labels.host === 'a' && series.labels.zone === 'z0');
  const rangeSamples = selected.samples.filter((sample) => sample.timestamp >= 1000 && sample.timestamp <= 3000);
  const average = rangeSamples.reduce((result, sample, index) => (
    result + (sample.value - result) / (index + 1)
  ), 0);
  const overTime = await promql.executeInstant('avg_over_time(c4_samples{host="a",zone="z0"}[2s])', { time: 3000 });
  assert.equal(overTime.result[0].value[1], String(average));
  const matrix = await promql.executeRange('c4_samples{host="b"} @ 2.5', { start: 0, end: 2000, step: 500 });
  assert.equal(matrix.resultType, 'matrix');
  assert.ok(matrix.result.every((series) => series.values.every(([timestamp], index) => timestamp === index * 0.5)));

  for (let reopen = 0; reopen < 3; reopen += 1) {
    await db.close();
    db = await TSDB.open(directory, options);
    expected = expectedSeries(model, tombstones);
    assert.deepEqual(flattenSeries(db.query([], -2000, 6000)), flattenSeries(expected));
    const host = reopen === 0 ? MAX_UNICODE : reopen === 1 ? SURROGATE_PAIR : COMBINING_UNICODE;
    const labels = { __name__: 'c4_samples', host, zone: 'z2', empty: '', glyph: MAX_UNICODE };
    const key = canonicalSeriesKey(labels);
    const series = model.get(key);
    const timestamp = 5000 + reopen;
    const value = 10_000 + reopen;
    await db.ingest('c4_samples', { host, zone: 'z2', empty: '', glyph: MAX_UNICODE }, timestamp, value);
    series.samples.set(timestamp, value);
    await db.flush();
    await db.compact();
  }
  assert.deepEqual(flattenSeries(db.query([], -2000, 6000)), flattenSeries(expectedSeries(model, tombstones)));
});

test('chained SQL TSDB PromQL Raft RESP and HTTP workflows retain identical state under faults and load', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'integrated-workflow');
  const store = await LSMStore.open(join(directory, 'lsm'), {
    ...QUIET_LSM, writeBufferSize: 384, l0FileTrigger: 2, l1MaxBytes: 1600,
  });
  const db = await TSDB.open(join(directory, 'tsdb'), {
    syncOnWrite: false, maxHeadSamples: 11, blockDurationMs: 100_000, outOfOrderWindowMs: 100_000,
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
  for (let index = 0; index < 28; index += 1) {
    simulator.submit({
      clientId: `c4:${index % 4}`,
      type: index % 7 === 6 ? 'get' : 'put',
      key: `raft:${index % 8}`,
      arg: index % 7 === 6 ? undefined : `${index}:${COMBINING_UNICODE}`,
      atTime: 100 + index * 20,
    });
  }
  simulator.schedule(250, 'fault', { action: 'crash', nodeId: initialLeader.id });
  simulator.schedule(390, 'fault', { action: 'restart', nodeId: initialLeader.id });
  simulator.schedule(430, 'fault', { action: 'partition', groupA: ['n1', 'n2'], groupB: ['n3', 'n4', 'n5'] });
  simulator.schedule(620, 'fault', { action: 'healAll' });
  simulator.schedule(680, 'fault', { action: 'dropLink', from: 'n5', to: 'n1' });
  simulator.runUntil(850, { maxEvents: 180_000 });
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  const leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const final = simulator.propose(leader.id, { clientId: 'c4-final', type: 'put', key: 'raft:final', arg: SEED });
  assert.equal(simulator.waitForCommit(final, { timeoutMs: 6000 }).ok, true);
  waitForAllApplied(simulator, simulator.nodes.get(leader.id).commitIndex);
  assert.deepEqual(simulator.verifySafety(), {
    ok: true, electionSafety: true, logMatching: true, stateMachineSafety: true, leaderCompleteness: true,
  });
  assert.equal(checkLinearizability(simulator.history).ok, true);
  const replicated = simulator.stateMachines.get(leader.id).getState();
  for (const id of simulator.nodeIds) assert.deepEqual(simulator.stateMachines.get(id).getState(), replicated);

  const httpServer = new HTTPServer(store, { tsdb: db, raft: simulator, maxBodyBytes: 32_768 });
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
  const random = freshRandom();
  const sql = new QueryExecutor(store, { batchSize: 7 });
  await sql.execute('CREATE TABLE c4_records (id INT PRIMARY KEY, grp TEXT, payload TEXT NOT NULL, amount DOUBLE)');
  await sql.createIndex('c4_records', 'grp');
  const rows = new Map();
  for (let id = 0; id < 48; id += 1) {
    const row = {
      id,
      grp: id % 11 === 0 ? null : `group:${id % 5}`,
      payload: id % 13 === 0 ? '' : id % 7 === 0 ? MAX_UNICODE : `${id}:${COMBINING_UNICODE}`,
      amount: id === 0 ? Number.MAX_VALUE : id === 1 ? -Number.MAX_VALUE : id % 9 === 0 ? null : random.int(5001) / 10 - 250,
    };
    assert.equal((await sql.execute('INSERT INTO c4_records (id, grp, payload, amount) VALUES ($1, $2, $3, $4)',
      [row.id, row.grp, row.payload, row.amount])).affectedRows, 1);
    rows.set(id, row);
  }
  for (let id = 3; id < 48; id += 8) {
    const row = rows.get(id);
    row.grp = `group:${(id + 2) % 5}`;
    row.payload = `updated:${id}:${SURROGATE_PAIR}`;
    row.amount = -id * 1000;
    assert.equal((await sql.execute('UPDATE c4_records SET grp = $1, payload = $2, amount = $3 WHERE id = $4',
      [row.grp, row.payload, row.amount, id])).affectedRows, 1);
  }
  for (let id = 5; id < 48; id += 10) {
    assert.equal((await sql.execute('DELETE FROM c4_records WHERE id = $1', [id])).affectedRows, 1);
    rows.delete(id);
  }
  const selected = await sql.execute('SELECT id, grp, payload, amount FROM c4_records ORDER BY id ASC');
  assert.deepEqual(selected.rows, [...rows.values()]);
  for (let group = 0; group < 5; group += 1) {
    const name = `group:${group}`;
    const expected = [...rows.values()].filter((row) => row.grp === name).map((row) => row.id);
    const result = await sql.execute('SELECT id FROM c4_records WHERE grp = $1 ORDER BY id DESC', [name]);
    assert.deepEqual(result.values, expected.reverse().map((id) => [id]));
  }
  const expectedGroups = new Map();
  for (const row of rows.values()) {
    if (row.grp === null || row.amount === null) continue;
    const aggregate = expectedGroups.get(row.grp) ?? { count: 0, total: 0 };
    aggregate.count += 1;
    aggregate.total += row.amount;
    expectedGroups.set(row.grp, aggregate);
  }
  const grouped = await sql.execute('SELECT grp, count(amount) n, sum(amount) total FROM c4_records GROUP BY grp ORDER BY grp');
  assert.deepEqual(grouped.rows.filter((row) => row.grp !== null), [...expectedGroups].map(([grp, aggregate]) => ({
    grp, n: aggregate.count, total: aggregate.total,
  })).sort((left, right) => left.grp.localeCompare(right.grp)));
  const networkRows = await jsonRequest(base, 'POST', '/api/v1/sql', {
    query: 'SELECT id, grp, payload, amount FROM c4_records ORDER BY id ASC',
  });
  assert.equal(networkRows.status, 200);
  assert.deepEqual(networkRows.body.rows, selected.rows);

  const binaryKey = Buffer.from([0, 255, 0, 13, 10]);
  const binaryValue = Buffer.from([255, ...Buffer.from(MAX_UNICODE), 0]);
  assert.equal(await resp.fragmentedCall(['SET', binaryKey, binaryValue], random), 'OK');
  assert.deepEqual(await resp.fragmentedCall(['GET', binaryKey], random), binaryValue);
  const httpBinary = await jsonRequest(base, 'PUT', `/api/v1/kv/${encodeURIComponent(`c4:resp:${MAX_UNICODE}`)}`, {
    valueBase64: binaryValue.toString('base64'),
  });
  assert.equal(httpBinary.status, 200);
  const fetchedBinary = await jsonRequest(base, 'GET', `/api/v1/kv/${encodeURIComponent(`c4:resp:${MAX_UNICODE}`)}`);
  assert.deepEqual(Buffer.from(fetchedBinary.body.valueBase64, 'base64'), binaryValue);
  assert.equal(await resp.call('SET', 'c4:shared', Buffer.alloc(0)), 'OK');
  assert.deepEqual(await resp.call('GET', 'c4:shared'), Buffer.alloc(0));
  assert.equal((await jsonRequest(base, 'PUT', '/api/v1/kv/c4:network', { value: MAX_UNICODE })).status, 200);
  assert.deepEqual(await store.get('c4:network'), Buffer.from(MAX_UNICODE));
  assert.equal(await resp.call('INCRBY', 'c4:big', 9223372036854775807n), 9223372036854775807n);
  assert.ok(await resp.call('INCR', 'c4:big') instanceof RESPError);

  const samples = Array.from({ length: 28 }, (_, index) => ({
    metric: 'c4_network_metric',
    labels: { host: `host:${index % 4}`, zone: `zone:${index % 2}`, glyph: index % 3 === 0 ? MAX_UNICODE : COMBINING_UNICODE },
    timestamp: -500 + index * 125,
    value: index === 0 ? Number.MAX_VALUE : index === 1 ? Number.MIN_VALUE : index / 16 - 1,
  }));
  const ingestion = await jsonRequest(base, 'POST', '/api/v1/tsdb/ingest', { samples });
  assert.equal(ingestion.status, 201);
  assert.equal(ingestion.body.ingested, samples.length);
  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const query = 'sum by (zone) (c4_network_metric)';
  const direct = await promql.executeRange(query, { start: 0, end: 3000, step: 500 });
  const network = await jsonRequest(base, 'POST', '/api/v1/promql/query_range', {
    query, start: 0, end: 3000, step: 500,
  });
  assert.equal(network.status, 200);
  assert.deepEqual(network.body.data, direct);

  const snapshot = store.createSnapshot();
  const before = new Map();
  for (let index = 0; index < 10; index += 1) before.set(`net:${index}`, await store.get(`net:${index}`));
  const pending = [];
  for (let index = 0; index < 40; index += 1) {
    pending.push(jsonRequest(base, 'PUT', `/api/v1/kv/net:${index % 10}`, {
      value: `${index}:${SURROGATE_PAIR}${MAX_UNICODE}`,
    }));
    if (index % 5 === 0) pending.push(jsonRequest(base, 'POST', '/api/v1/admin/compact'));
  }
  assert.ok((await Promise.all(pending)).every((response) => response.status === 200));
  for (const [key, value] of before) assert.deepEqual(await store.get(key, { snapshot }), value);
  store.releaseSnapshot(snapshot);
  for (let index = 0; index < 10; index += 1) {
    assert.deepEqual(await store.get(`net:${index}`), Buffer.from(`${30 + index}:${SURROGATE_PAIR}${MAX_UNICODE}`));
  }
  assert.equal((await jsonRequest(base, 'GET', '/api/v1/raft/status')).body.raft.nodes.length, 5);
  assert.equal((await jsonRequest(base, 'POST', '/api/v1/sql', { query: '' })).status, 400);
  assert.equal((await jsonRequest(base, 'POST', '/api/v1/promql/query', {
    query: 'c4_network_metric', time: Number.MAX_SAFE_INTEGER + 1,
  })).status, 400);
});

test('RESP codecs and real fragmented pipelines preserve binary boundaries and reset after malformed frames', async (t) => {
  const random = freshRandom();
  const values = [
    simpleString('OK'), new RESPError('ERR cycle four'), Buffer.alloc(0),
    Buffer.from([0, 255, 13, 10]), Buffer.from(MAX_UNICODE), Buffer.from(COMBINING_UNICODE),
    null, false, true, 0, Number.MAX_VALUE, Number.MIN_VALUE, -9223372036854775808n,
    [Buffer.from(SURROGATE_PAIR), null, [Number.MAX_SAFE_INTEGER, 0]],
    new Map([[Buffer.alloc(0), Buffer.alloc(0)], [Buffer.from(MAX_UNICODE), 1]]),
    new Set([Buffer.from('left'), Buffer.from('right')]),
  ];
  const encoded = Buffer.concat(values.map((value) => encodeRESP(value, 3)));
  for (let trial = 0; trial < 120; trial += 1) {
    const parser = new RESPParser();
    const decoded = [];
    let offset = 0;
    while (offset < encoded.length) {
      if (random.chance(0.25)) assert.deepEqual(parser.push(Buffer.alloc(0)), []);
      const width = Math.min(random.int(1, 17), encoded.length - offset);
      decoded.push(...parser.push(encoded.subarray(offset, offset + width)));
      offset += width;
    }
    assert.equal(decoded.length, values.length);
    assert.equal(decoded[0], 'OK');
    assert.ok(decoded[1] instanceof RESPError);
    for (let index = 2; index <= 11; index += 1) assert.deepEqual(decoded[index], values[index]);
    assert.equal(decoded[9], 0);
    assert.deepEqual(decoded.slice(12), values.slice(12));
    assert.equal(parser.bufferedBytes, 0);
  }
  for (let iteration = 0; iteration < 240; iteration += 1) {
    const parser = new RESPParser({ maxBufferLength: 3072, maxBulkLength: 768, maxLineLength: 384 });
    try {
      parser.push(randomBytes(random, 80));
      assert.ok(parser.bufferedBytes <= 3072);
    } catch (error) {
      assert.ok(error instanceof RESPProtocolError, `unexpected random protocol error: ${error}`);
      assert.equal(parser.bufferedBytes, 0);
    }
  }

  const directory = await temporaryDirectory(t, 'fragmented-server');
  const store = await LSMStore.open(directory, QUIET_LSM);
  const server = new RESPServer(store);
  await server.listen(0, '127.0.0.1');
  const client = await ChaosRESPClient.connect(server.port);
  t.after(async () => {
    client.close();
    await server.close();
    await store.close().catch(() => undefined);
  });
  const first = encodeCommand(['SET', Buffer.from([0, 255]), Buffer.alloc(0)]);
  const second = encodeCommand(['ECHO', Buffer.from([13, 10, 0, 255, ...Buffer.from(MAX_UNICODE)])]);
  const third = Buffer.from('PING\r\n');
  const pipeline = Buffer.concat([first, second, third]);
  const replies = [client.next(), client.next(), client.next()];
  let offset = 0;
  while (offset < pipeline.length) {
    const width = Math.min(random.int(1, 4), pipeline.length - offset);
    client.socket.write(pipeline.subarray(offset, offset + width));
    offset += width;
  }
  assert.deepEqual(await replies[0], 'OK');
  assert.deepEqual(await replies[1], Buffer.from([13, 10, 0, 255, ...Buffer.from(MAX_UNICODE)]));
  assert.equal(await replies[2], 'PONG');
  assert.deepEqual(await client.call('GET', Buffer.from([0, 255])), Buffer.alloc(0));
  const protocolError = await client.call('HELLO', 99);
  assert.ok(protocolError instanceof RESPError);
  assert.equal(await client.call('PING'), 'PONG');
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

test('search updates and columnar page pruning match naive Unicode numeric and three-valued logic models', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'search-columns');
  const random = freshRandom();
  const search = new BM25Index({ stem: false, stopwords: false, defaultOperator: 'OR', maxFuzzyExpansions: 96 });
  const documents = new Map();
  for (let id = 0; id < 110; id += 1) {
    const key = `c4:document:${id}`;
    const text = id === 0 ? '' : id === 1 ? `${MAX_UNICODE} ${SURROGATE_PAIR}`
      : id % 17 === 0 ? `shared ${COMBINING_UNICODE} phrase:${id}`
        : id % 6 === 0 ? `shared "quoted" can't:${id}` : `shared token${id} value:${id}`;
    search.addDocument(key, text, { id, huge: Number.MAX_VALUE });
    documents.set(key, text);
  }
  for (let id = 0; id < 110; id += 7) {
    const key = `c4:document:${id}`;
    const text = id % 14 === 0 ? 'shared replacement phrase' : `shared token${id} ${COMBINING_UNICODE}`;
    search.updateDocument(key, text);
    documents.set(key, text);
  }
  for (let id = 3; id < 110; id += 13) {
    assert.equal(search.deleteDocument(`c4:document:${id}`), true);
    documents.delete(`c4:document:${id}`);
  }
  for (const query of ['shared', 'token8', 'token61', "can't", 'replacement', 'absent', '']) {
    const normalized = query.normalize('NFKC').toLowerCase();
    const expected = query === '' ? [] : [...documents]
      .filter(([, text]) => naiveTerms(text).includes(normalized)).map(([id]) => id).sort();
    assert.deepEqual(search.search(query, { limit: 300 }).map((entry) => entry.id).sort(), expected, `search ${query}`);
  }
  for (const [query, accept] of [
    ['shared AND token8', (terms) => terms.includes('shared') && terms.includes('token8')],
    ['shared AND NOT token8', (terms) => terms.includes('shared') && !terms.includes('token8')],
    ['token8 OR token61', (terms) => terms.includes('token8') || terms.includes('token61')],
    ['"replacement phrase"', (terms) => terms.join(' ').includes('replacement phrase')],
  ]) {
    const expected = [...documents].filter(([, text]) => accept(naiveTerms(text))).map(([id]) => id).sort();
    assert.deepEqual(search.search(query, { limit: 300 }).map((entry) => entry.id).sort(), expected, `query ${query}`);
  }
  const restoredSearch = BM25Index.deserialize(search.serialize());
  for (const query of ['shared', 'token8 OR token61', '"replacement phrase"']) {
    assert.deepEqual(restoredSearch.search(query, { limit: 300 }), search.search(query, { limit: 300 }));
  }
  const allShared = search.search('shared', { limit: 300 });
  assert.deepEqual(search.search('shared', { limit: 11, offset: 7 }), allShared.slice(7, 18));

  const schema = [
    { name: 'id', type: 'int32' }, { name: 'score', type: 'float64' },
    { name: 'text', type: 'string' }, { name: 'active', type: 'bool' },
  ];
  const rows = Array.from({ length: 224 }, (_, id) => ({
    id,
    score: id === 0 ? Number.MAX_VALUE : id === 1 ? -Number.MAX_VALUE : id === 2 ? -0
      : id === 3 ? Number.MIN_VALUE : id % 31 === 0 ? Number.NaN : id % 19 === 0 ? null : random.int(8001) / 16 - 250,
    text: id % 29 === 0 ? null : id % 17 === 0 ? '' : id % 11 === 0 ? MAX_UNICODE : `row:${id}:${COMBINING_UNICODE}`,
    active: id % 37 === 0 ? null : id % 2 === 0,
  }));
  const path = join(directory, 'cycle4.agcf');
  await ColumnFileWriter.write(path, schema, rows, { rowGroupSize: 37, pageSize: 8, bloomFilters: true });
  const reader = await ColumnFileReader.open(path);
  t.after(() => reader.close().catch(() => undefined));
  assert.deepEqual(await reader.scan(), rows);
  assert.equal(await reader.verifyChecksum(), true);
  const predicates = [
    { column: 'score', op: '=', value: 0 }, { column: 'score', op: '!=', value: 0 },
    { column: 'score', op: '>=', value: 100 }, { column: 'score', op: '<', value: -100 },
    { column: 'score', op: 'in', value: [0, null] }, { column: 'score', op: 'not in', value: [0] },
    { column: 'text', op: '=', value: MAX_UNICODE }, { column: 'text', op: '=', value: null },
    { column: 'active', op: 'is null' }, { column: 'active', op: 'is not null' },
    { and: [{ column: 'id', op: '>=', value: 50 }, { column: 'id', op: '<', value: 90 }] },
    { or: [{ column: 'text', op: '=', value: '' }, { column: 'active', op: '=', value: false }] },
    { not: { column: 'score', op: '<=', value: 0 } },
  ];
  for (const predicate of predicates) {
    const expected = rows.filter((row) => modelPredicate(predicate, row) === true).map((row) => row.id);
    const actual = (await reader.scan({ predicate, columns: ['id'] })).map((row) => row.id);
    assert.deepEqual(actual, expected, `predicate ${JSON.stringify(predicate)}`);
  }
  for (let trial = 0; trial < 24; trial += 1) {
    const lower = random.int(180);
    const offset = random.int(12);
    const limit = random.int(20);
    const actual = await reader.scan({
      predicate: { column: 'id', op: '>=', value: lower }, columns: ['id', 'text'], offset, limit,
    });
    assert.deepEqual(actual, rows.filter((row) => row.id >= lower).slice(offset, offset + limit)
      .map(({ id, text }) => ({ id, text })));
  }
  assert.deepEqual(await reader.scan({ limit: 0 }), []);
});

/** @param {Set<number>} vertices @param {Map<string, { source: number, target: number, directed: boolean }>} edges @param {number} source @param {'out'|'in'|'both'} direction */
function naiveDistances(vertices, edges, source, direction = 'out') {
  const distances = new Map([[source, 0]]);
  const queue = [source];
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    for (const edge of edges.values()) {
      const adjacent = [];
      if (direction !== 'in' && edge.source === current) adjacent.push(edge.target);
      if (direction !== 'out' && edge.target === current) adjacent.push(edge.source);
      if (!edge.directed) {
        if (direction !== 'in' && edge.target === current) adjacent.push(edge.source);
        if (direction !== 'out' && edge.source === current) adjacent.push(edge.target);
      }
      for (const target of adjacent) {
        if (!vertices.has(target) || distances.has(target)) continue;
        distances.set(target, distances.get(current) + 1);
        queue.push(target);
      }
    }
  }
  return distances;
}

/** @param {{minLon:number,maxLon:number}} box */
function longitudeIntervals(box) {
  if (box.minLon <= box.maxLon) return [[box.minLon, box.maxLon]];
  return [[box.minLon, 180], [-180, box.maxLon]];
}

/** @param {{minLat:number,maxLat:number,minLon:number,maxLon:number}} left @param {{minLat:number,maxLat:number,minLon:number,maxLon:number}} right */
function naiveBBoxIntersects(left, right) {
  if (left.maxLat < right.minLat || right.maxLat < left.minLat) return false;
  return longitudeIntervals(left).some(([aStart, aEnd]) => longitudeIntervals(right)
    .some(([bStart, bEnd]) => aStart <= bEnd && bStart <= aEnd));
}

test('graph dot-product vectors CDC replay and dateline geo indexes match exact mutation oracles', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'indexes-replay-geo');
  const random = freshRandom();
  const graph = new GraphStore();
  const vertices = new Set();
  for (let id = 0; id < 44; id += 1) {
    graph.addVertex(id, ['Cycle4', id % 2 === 0 ? 'Even' : 'Odd'], {
      name: `vertex:${id}:${MAX_UNICODE}`, empty: id % 15 === 0 ? '' : null,
    });
    vertices.add(id);
  }
  const edges = new Map();
  for (let id = 0; id < 128; id += 1) {
    const source = random.int(44);
    const target = random.int(44);
    const directed = random.chance(0.76);
    const weight = id % 17 === 0 ? 0 : 1 + id % 9;
    graph.addEdge(`c4:edge:${id}`, source, target, 'LINK', { weight, glyph: COMBINING_UNICODE }, { directed });
    edges.set(`c4:edge:${id}`, { source, target, directed, weight });
  }
  for (let id = 0; id < 128; id += 11) {
    assert.equal(graph.deleteEdge(`c4:edge:${id}`), true);
    edges.delete(`c4:edge:${id}`);
  }
  for (const id of [7, 29]) {
    assert.equal(graph.deleteVertex(id), true);
    vertices.delete(id);
    for (const [edgeId, edge] of edges) {
      if (edge.source === id || edge.target === id) edges.delete(edgeId);
    }
  }
  const restoredGraph = GraphStore.fromBinary(graph.toBinary());
  assert.deepEqual(restoredGraph.toJSON(), graph.toJSON());
  for (const source of [0, 4, 13, 31, 43]) {
    for (const direction of ['out', 'in', 'both']) {
      const expected = naiveDistances(vertices, edges, source, direction);
      for (const algorithm of [bfs, dfs]) {
        const visited = algorithm(graph, source, { direction });
        assert.deepEqual(new Set(visited), new Set(expected.keys()), `${algorithm.name} ${source} ${direction}`);
      }
      const limited = bfs(graph, source, { direction, maxDepth: 1 });
      assert.deepEqual(new Set(limited), new Set([...expected].filter(([, depth]) => depth <= 1).map(([id]) => id)));
    }
    const paths = dijkstra(graph, source);
    for (const target of vertices) {
      const path = paths.getPath(target);
      if (path !== null) {
        assert.equal(path[0], source);
        assert.equal(path.at(-1), target);
        assert.ok(path.slice(1).every((id) => vertices.has(id)));
      }
    }
  }

  const vectors = new HNSWIndex({ dimension: 4, metric: 'dot-product', M: 7, efConstruction: 72, efSearch: 512, seed: SEED });
  const vectorModel = new Map();
  for (let id = 0; id < 84; id += 1) {
    const vector = id === 0 ? Float32Array.of(0, 0, 0, 0)
      : id === 1 ? Float32Array.of(Number.MAX_SAFE_INTEGER, 1, -0, -1)
        : Float32Array.from({ length: 4 }, () => random.next() * 200 - 100);
    vectors.add(id, vector, { id, group: id % 4, glyph: id % 2 === 0 ? MAX_UNICODE : COMBINING_UNICODE });
    vectorModel.set(id, vector);
  }
  for (let id = 0; id < 84; id += 9) {
    assert.equal(vectors.delete(id), true);
    vectorModel.delete(id);
  }
  for (let id = 0; id < 84; id += 12) {
    const vector = Float32Array.of(id / 8, -id / 5, id % 7, Number.MAX_SAFE_INTEGER);
    vectors.upsert(id, vector, { id, group: id % 4, glyph: SURROGATE_PAIR, updated: true });
    vectorModel.set(id, vector);
  }
  const restoredVectors = HNSWIndex.deserialize(vectors.serialize());
  for (let queryIndex = 0; queryIndex < 16; queryIndex += 1) {
    const query = queryIndex === 0 ? Float32Array.of(0, 0, 0, 0)
      : Float32Array.from({ length: 4 }, () => random.next() * 200 - 100);
    for (const group of [null, 0, 1, 2, 3]) {
      const expected = [...vectorModel].filter(([id]) => group === null || id % 4 === group)
        .map(([id, vector]) => ({ id, distance: dotProductDistance(query, vector) }))
        .sort((left, right) => left.distance - right.distance || left.id - right.id)
        .slice(0, 9).map((entry) => entry.id);
      for (const index of [vectors, restoredVectors]) {
        const options = { efSearch: 512 };
        if (group !== null) options.filter = (metadata) => metadata.group === group;
        assert.deepEqual(index.search(query, 9, options).map((entry) => entry.id), expected,
          `dot query ${queryIndex} group ${group}`);
      }
    }
  }
  assert.deepEqual(vectors.search([0, 0, 0, 0], 0), []);

  const cdcPath = join(directory, 'changes.jsonl');
  let log = new CDCLog(cdcPath);
  t.after(() => log.close());
  const cdcModel = new Map();
  for (let operation = 0; operation < 200; operation += 1) {
    const key = `c4:key:${operation % 29}`;
    if (operation % 29 === 28) log.commitTransaction(`c4:tx:${operation}`, { timestamp: operation });
    else if (operation % 7 === 6 || random.chance(0.08)) {
      log.delete(key, { timestamp: operation });
      cdcModel.delete(key);
    } else {
      const value = {
        bucket: `bucket:${operation % 6}`, amount: operation % 41 - 20,
        maximum: operation % 47 === 0 ? Number.MAX_SAFE_INTEGER : null,
        glyph: operation % 9 === 0 ? MAX_UNICODE : COMBINING_UNICODE,
        empty: operation % 23 === 0 ? '' : null,
      };
      log.put(key, value, { timestamp: operation });
      cdcModel.set(key, value);
    }
  }
  const expectedEntries = [...cdcModel].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => ({ key, value }));
  assert.deepEqual(MaterializedView.recompute(log.entries).entries(), expectedEntries);
  const definition = { groupBy: 'bucket', aggregates: { count: 'count', total: ['sum', 'amount'] } };
  const expectedGroups = new Map();
  for (const { bucket, amount } of cdcModel.values()) {
    const aggregate = expectedGroups.get(bucket) ?? { bucket, count: 0, total: 0 };
    aggregate.count += 1;
    aggregate.total += amount;
    expectedGroups.set(bucket, aggregate);
  }
  const expectedRows = [...expectedGroups.values()].sort((left, right) => left.bucket.localeCompare(right.bucket));
  assert.deepEqual(MaterializedView.recompute(log.entries, definition).rows(), expectedRows);

  const replica = new CDCLog();
  const shuffled = log.entries.map((event) => ({ ...event }));
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const other = random.int(index + 1);
    [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
  }
  for (const event of shuffled) {
    assert.equal(replica.ingest(event).applied, true);
    assert.equal(replica.ingest(event).applied, false);
  }
  assert.deepEqual(replica.entries.map((event) => event.lsn), log.entries.map((event) => event.lsn));
  assert.deepEqual(MaterializedView.recompute(replica.entries).entries(), expectedEntries);
  const committed = log.entries[Math.floor(log.entries.length / 3)].lsn;
  log.commit('c4:consumer', committed);
  assert.ok(log.compact({ keepTransactions: true }).removed > 0);
  assert.deepEqual(MaterializedView.recompute(log.entries).entries(), expectedEntries);
  assert.deepEqual(MaterializedView.recompute(log.entries, definition).rows(), expectedRows);
  const compacted = log.entries.map((event) => event.lsn);
  log.close();
  log = new CDCLog(cdcPath);
  assert.equal(log.offset('c4:consumer'), committed);
  assert.deepEqual(log.readGroup('c4:consumer').map((event) => event.lsn), compacted.filter((lsn) => lsn > committed));
  assert.deepEqual(MaterializedView.recompute(log.entries).entries(), expectedEntries);

  const tree = new RTree({ maxEntries: 5, minEntries: 2 });
  const geoModel = new Map();
  for (let id = 0; id < 64; id += 1) {
    const lat = random.next() * 178 - 89;
    const lon = random.next() * 360 - 180;
    const width = random.next() * 15;
    const bbox = {
      minLat: lat, maxLat: Math.min(90, lat + random.next() * 8),
      minLon: lon, maxLon: id % 8 === 0 ? lon - width : Math.min(180, lon + width),
    };
    const value = { id, bbox, glyph: id % 7 === 0 ? MAX_UNICODE : COMBINING_UNICODE };
    tree.insert(bbox, value);
    geoModel.set(id, value);
  }
  for (let id = 0; id < 64; id += 10) {
    const value = geoModel.get(id);
    assert.equal(tree.remove(value, value.bbox), true);
    geoModel.delete(id);
  }
  for (let queryIndex = 0; queryIndex < 24; queryIndex += 1) {
    const lat = random.next() * 180 - 90;
    const lon = random.next() * 360 - 180;
    const query = queryIndex % 4 === 0
      ? { minLat: lat, maxLat: Math.min(90, lat + 14), minLon: 175, maxLon: -175 }
      : { minLat: lat, maxLat: Math.min(90, lat + 14), minLon: lon, maxLon: Math.min(180, lon + 24) };
    const expected = [...geoModel.values()].filter((entry) => naiveBBoxIntersects(entry.bbox, query))
      .map((entry) => entry.id).sort((left, right) => left - right);
    assert.deepEqual(tree.search(query).map((entry) => entry.id).sort((left, right) => left - right), expected);
    for (const entry of geoModel.values()) assert.equal(bboxIntersects(entry.bbox, query), naiveBBoxIntersects(entry.bbox, query));
  }
  const center = { lat: -33.8688, lon: 151.2093 };
  const nearest = tree.knn(center, 9, { withDistances: true });
  const expectedNearest = [...geoModel.values()]
    .map((entry) => ({ id: entry.id, distance: distanceToBoundingBox(center, entry.bbox) }))
    .sort((left, right) => left.distance - right.distance || left.id - right.id).slice(0, 9);
  assert.deepEqual(nearest.map((entry) => ({ id: entry.value.id, distance: entry.distance })), expectedNearest);
  const world = { minLat: -90, maxLat: 90, minLon: -180, maxLon: 180 };
  for (const entry of geoModel.values()) assert.equal(bboxContains(world, entry.bbox), true);
  for (const point of [
    { lat: 0, lon: 0 }, { lat: 90, lon: 180 }, { lat: -90, lon: -180 },
    { lat: Number.MIN_VALUE, lon: -Number.MIN_VALUE }, { lat: 40.7128, lon: -74.006 },
  ]) {
    const decoded = decodeGeohash(encodeGeohash(point, 24));
    assert.ok(decoded.bounds.minLat <= point.lat && point.lat <= decoded.bounds.maxLat);
    const normalizedLon = point.lon === 180 ? -180 : point.lon;
    assert.ok(decoded.bounds.minLon <= normalizedLon && normalizedLon <= decoded.bounds.maxLon);
  }
});
