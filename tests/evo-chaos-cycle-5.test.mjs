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
import { decodeGeohash, distanceToBoundingBox, encodeGeohash } from '../src/geo/geohash.mjs';
import { RTree, bboxIntersects } from '../src/geo/rtree.mjs';
import { bfs, dijkstra } from '../src/graph/algorithms.mjs';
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
import { WriteConflictError } from '../src/storage/mvcc.mjs';
import { canonicalSeriesKey } from '../src/tsdb/index.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import { euclideanDistance } from '../src/vector/distance.mjs';
import { HNSWIndex } from '../src/vector/hnsw.mjs';

const SEED = 203085;
const QUIET_LSM = Object.freeze({ backgroundFlush: false, backgroundCompaction: false });
const MAX_UNICODE = '\u{10ffff}';
const SURROGATE_PAIR = '😀';
const DESERET = '\u{10400}';
const COMBINING = 'e\u0301\u{1d11e}';

/** @returns {Mulberry32} */
function freshRandom() {
  return new Mulberry32(SEED);
}

/** @param {import('node:test').TestContext} t @param {string} name */
async function temporaryDirectory(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c5-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {AsyncIterable<unknown>} iterable */
function collect(iterable) {
  return Array.fromAsync(iterable);
}

/** @param {Mulberry32} random @param {number} [maximum] */
function randomBytes(random, maximum = 64) {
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

/** @param {Map<string, { key: Buffer, value: Buffer }>} model @param {Buffer} prefix @param {object} options */
function modelPrefix(model, prefix, options = {}) {
  const entries = modelEntries(model).filter(([key]) => key.subarray(0, prefix.length).equals(prefix));
  if (options.reverse) entries.reverse();
  return entries.slice(0, options.limit);
}

/** @param {{ scan: Function }} engine @param {Map<string, { key: Buffer, value: Buffer }>} model @param {object} [options] */
async function assertBinaryEngine(engine, model, options = {}) {
  const expected = modelEntries(model);
  if (options.reverse) expected.reverse();
  assert.deepEqual(await collect(engine.scan(undefined, undefined, options)), expected);
}

class Cycle5RESPClient {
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
    return new Cycle5RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a Cycle 5 RESP reply'));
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
      const width = Math.min(random.int(1, 6), bytes.length - offset);
      this.socket.write(bytes.subarray(offset, offset + width));
      offset += width;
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

test('seed 203085 LSM and B+Tree preserve a binary oracle through mixed scans transactions checkpoints and maintenance', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'binary-transactions');
  const options = {
    ...QUIET_LSM,
    writeBufferSize: 300,
    l0FileTrigger: 2,
    l1MaxBytes: 1500,
    targetFileSizeBase: 1500,
    maxGrandparentOverlapBytes: 3000,
  };
  let store = await LSMStore.open(join(directory, 'lsm'), options);
  let tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 5 });
  let backup = null;
  t.after(async () => {
    await store.close().catch(() => undefined);
    await tree.close().catch(() => undefined);
    await backup?.close().catch(() => undefined);
  });
  const random = freshRandom();
  const model = new Map();
  const keys = [
    Buffer.alloc(0), Buffer.from([0]), Buffer.from([0, 0]), Buffer.from([0, 255]),
    Buffer.from([255]), Buffer.from([255, 0]), Buffer.from([255, 255]),
    Buffer.from(MAX_UNICODE), Buffer.from(SURROGATE_PAIR), Buffer.from(COMBINING),
    ...Array.from({ length: 44 }, (_, index) => Buffer.from(`c5:${String(index).padStart(2, '0')}`)),
  ];
  const boundaries = [
    Buffer.alloc(0), Buffer.from([0, 13, 10, 255]), Buffer.from(MAX_UNICODE),
    Buffer.from(`${DESERET}${SURROGATE_PAIR}`), Buffer.from(String(Number.MAX_VALUE)),
    Buffer.from(String(-Number.MAX_VALUE)), Buffer.from(String(Number.MAX_SAFE_INTEGER + 1)),
  ];

  for (let operation = 0; operation < 360; operation += 1) {
    const key = random.pick(keys);
    const choice = random.next();
    if (choice < 0.34) {
      const value = random.chance(0.24) ? random.pick(boundaries) : randomBytes(random);
      await Promise.all([store.put(key, value), tree.put(key, value)]);
      modelPut(model, key, value);
    } else if (choice < 0.45) {
      await Promise.all([store.delete(key), tree.delete(key)]);
      modelDelete(model, key);
    } else if (choice < 0.55) {
      const batch = Array.from({ length: random.int(1, 8) }, (_, index) => {
        const batchKey = random.pick(keys);
        return random.chance(0.28) ? { type: 'delete', key: batchKey } : {
          type: 'put', key: batchKey,
          value: Buffer.from(`batch:${operation}:${index}:${SURROGATE_PAIR}`),
        };
      });
      await store.writeBatch(batch);
      await Promise.all(batch.map((entry) => entry.type === 'delete'
        ? tree.delete(entry.key) : tree.put(entry.key, entry.value)));
      for (const entry of batch) {
        if (entry.type === 'delete') modelDelete(model, entry.key);
        else modelPut(model, entry.key, entry.value);
      }
    } else if (choice < 0.65) {
      assert.deepEqual(await store.get(key), modelGet(model, key), `LSM get ${operation}`);
      assert.deepEqual(await tree.get(key), modelGet(model, key), `tree get ${operation}`);
    } else if (choice < 0.76) {
      const other = random.pick(keys);
      const [start, end] = Buffer.compare(key, other) <= 0 ? [key, other] : [other, key];
      const scanOptions = {
        inclusiveStart: random.chance(0.5), inclusiveEnd: random.chance(0.5),
        reverse: random.chance(0.5), limit: random.chance(0.7) ? random.int(18) : undefined,
      };
      const expected = modelRange(model, start, end, scanOptions);
      assert.deepEqual(await collect(store.scan(start, end, scanOptions)), expected, `LSM range ${operation}`);
      assert.deepEqual(await collect(tree.scan(start, end, scanOptions)), expected, `tree range ${operation}`);
    } else if (choice < 0.84) {
      const prefix = random.pick([Buffer.alloc(0), Buffer.from([0]), Buffer.from([255]),
        Buffer.from('c5:'), key]);
      const scanOptions = { prefix, reverse: random.chance(0.5), limit: random.chance(0.5) ? random.int(15) : undefined };
      const expected = modelPrefix(model, prefix, scanOptions);
      assert.deepEqual(await collect(store.scan(undefined, undefined, scanOptions)), expected, `prefix ${operation}`);
    } else if (choice < 0.92) {
      const snapshot = store.createSnapshot();
      const historical = cloneBinaryModel(model);
      for (let index = 0; index < 5; index += 1) {
        const shadowKey = random.pick(keys);
        const value = Buffer.from(`snapshot:${operation}:${index}:${MAX_UNICODE}`);
        await Promise.all([store.put(shadowKey, value), tree.put(shadowKey, value)]);
        modelPut(model, shadowKey, value);
      }
      await store.flush();
      await store.compact({ full: random.chance(0.5) });
      await assertBinaryEngine(store, historical, { snapshot, reverse: random.chance(0.5) });
      store.releaseSnapshot(snapshot);
    } else if (choice < 0.96) await store.flush();
    else await store.compact({ full: true });
  }

  const treeModel = cloneBinaryModel(model);
  const transaction = store.beginTransaction({ isolation: 'SERIALIZABLE' });
  await transaction.put('c5:tx:kept', Buffer.alloc(0));
  transaction.savepoint('kept-only');
  await transaction.put('c5:tx:rolled-back', MAX_UNICODE);
  await transaction.delete('c5:tx:kept');
  transaction.rollbackTo('kept-only');
  assert.deepEqual(await transaction.get('c5:tx:kept'), Buffer.alloc(0));
  assert.equal(await transaction.get('c5:tx:rolled-back'), null);
  await transaction.prepare();
  await transaction.commit();
  modelPut(model, Buffer.from('c5:tx:kept'), Buffer.alloc(0));

  const conflict = store.beginTransaction();
  await conflict.put('c5:tx:conflict', 'transaction');
  await store.put('c5:tx:conflict', 'direct');
  modelPut(model, Buffer.from('c5:tx:conflict'), Buffer.from('direct'));
  await assert.rejects(conflict.commit(), WriteConflictError);

  const snapshots = [];
  const pending = [];
  for (let operation = 0; operation < 84; operation += 1) {
    if (operation % 14 === 0) {
      await Promise.all(pending);
      pending.length = 0;
      snapshots.push({ snapshot: store.createSnapshot(), model: cloneBinaryModel(model) });
    }
    const key = Buffer.from(`c5:parallel:${operation % 14}`);
    const value = operation % 14 === 0 ? Buffer.alloc(0) : Buffer.from(`${operation}:${COMBINING}`);
    pending.push(store.put(key, value));
    modelPut(model, key, value);
    if (operation % 7 === 0) pending.push(store.compact({ full: operation % 14 === 0 }));
    if (operation % 9 === 0) pending.push(store.flush());
  }
  await Promise.all(pending);
  for (const { snapshot, model: historical } of snapshots) {
    await assertBinaryEngine(store, historical, { snapshot });
    store.releaseSnapshot(snapshot);
  }
  await assertBinaryEngine(store, model);
  await assertBinaryEngine(tree, treeModel);
  assert.equal(store.stats().backgroundError, null);
  assert.equal(store.stats().mvcc.activeSnapshots, 0);

  const iterator = store.scan();
  await iterator.next();
  await iterator.return();
  await store.compact({ full: true });
  const checkpoint = await store.checkpoint(join(directory, 'checkpoint'));
  assert.equal(checkpoint.sequence, store.lastSequence);
  backup = await LSMStore.open(join(directory, 'checkpoint'), QUIET_LSM);
  await assertBinaryEngine(backup, model);
  await backup.put('checkpoint-only', MAX_UNICODE);
  assert.equal(await store.get('checkpoint-only'), null);
  await backup.close();
  backup = null;

  for (let reopen = 0; reopen < 3; reopen += 1) {
    await Promise.all([store.close(), tree.close()]);
    store = await LSMStore.open(join(directory, 'lsm'), options);
    tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 5 });
    await assertBinaryEngine(store, model);
    await assertBinaryEngine(tree, treeModel);
    const key = Buffer.from(`c5:reopen:${reopen}`);
    const value = Buffer.from([reopen, 0, 255, ...Buffer.from(SURROGATE_PAIR)]);
    await Promise.all([store.put(key, value), tree.put(key, value)]);
    modelPut(model, key, value);
    modelPut(treeModel, key, value);
    await store.compact({ full: true });
  }
});

test('rapid unclosed LSM generations reject every torn atomic suffix and retain committed history', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'atomic-crash-loops');
  const options = {
    ...QUIET_LSM, syncOnWrite: true, closeFlush: false, writeBufferSize: 640, maxWalSize: 850,
  };
  let store = await LSMStore.open(directory, options);
  t.after(() => store.close().catch(() => undefined));
  const model = new Map();
  for (let cycle = 0; cycle < 8; cycle += 1) {
    const batch = Array.from({ length: 12 }, (_, index) => ({
      type: index % 5 === 4 ? 'delete' : 'put',
      key: Buffer.from(`c5:recovery:${index % 7}`),
      value: Buffer.from(`cycle:${cycle}:entry:${index}:${MAX_UNICODE}`),
    }));
    await store.writeBatch(batch);
    for (const entry of batch) {
      if (entry.type === 'delete') modelDelete(model, entry.key);
      else modelPut(model, entry.key, entry.value);
    }
    const durableKey = Buffer.from(`c5:durable:${cycle}:${SURROGATE_PAIR}`);
    const durableValue = cycle % 3 === 0 ? Buffer.alloc(0) : Buffer.from([cycle, 0, 255]);
    await store.put(durableKey, durableValue);
    modelPut(model, durableKey, durableValue);
    await store.put(`c5:torn:${cycle}`, 'discard-this-tail');
    const bytes = await fs.readFile(store.wal.path);
    await fs.writeFile(store.wal.path, bytes.subarray(0, bytes.length - cycle - 1));

    store = await LSMStore.open(directory, options);
    await assertBinaryEngine(store, model);
    assert.equal(await store.get(`c5:torn:${cycle}`), null);
    assert.ok(store.stats().wal.recovery.some((entry) => entry.reason !== null), `torn generation ${cycle}`);
    if (cycle % 2 === 1) await store.flush();
  }
  await store.compact({ full: true });
  await store.close();
  store = await LSMStore.open(directory, options);
  await assertBinaryEngine(store, model);
});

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

test('TSDB duplicate samples deletes PromQL windows and repeated reopen match an independent series model', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'series-windows');
  const options = {
    syncOnWrite: false,
    maxHeadSamples: 17,
    blockDurationMs: 100_000,
    outOfOrderWindowMs: 100_000,
    lookbackMs: 100_000,
  };
  let db = await TSDB.open(directory, options);
  t.after(() => db.close().catch(() => undefined));
  const random = freshRandom();
  const model = new Map();
  const tombstones = [];
  const hosts = ['a', 'b', 'c', '', MAX_UNICODE, SURROGATE_PAIR, DESERET, 'quote"\\'];
  const extremes = [Number.MAX_VALUE, -Number.MAX_VALUE, Number.MAX_SAFE_INTEGER,
    Number.MIN_SAFE_INTEGER, Number.MIN_VALUE, -Number.MIN_VALUE];

  for (let operation = 0; operation < 380; operation += 1) {
    const host = operation < hosts.length ? hosts[operation] : random.pick(hosts);
    const labels = {
      __name__: 'c5_samples', host, shard: `s${operation % 4}`,
      empty: '', glyph: operation % 2 === 0 ? MAX_UNICODE : COMBINING,
    };
    const key = canonicalSeriesKey(labels);
    let series = model.get(key);
    if (series === undefined) {
      series = { labels, samples: new Map() };
      model.set(key, series);
    }
    const timestamp = -1200 + random.int(260) * 20;
    const value = random.chance(0.14) ? random.pick(extremes) : random.int(12_001) / 24 - 250;
    await db.ingest('c5_samples', {
      host, shard: labels.shard, empty: '', glyph: labels.glyph,
    }, timestamp, value);
    series.samples.set(timestamp, value);

    if (operation === 110) {
      const deletedKeys = [...model.values()].filter((series) => series.labels.host === 'c'
        && series.labels.shard === 's2').map((series) => canonicalSeriesKey(series.labels));
      const matchers = [
        { label: 'host', operator: '=', value: 'c' },
        { label: 'shard', operator: '=', value: 's2' },
      ];
      for (const key of deletedKeys) tombstones.push({ key, startTs: -200, endTs: 1000 });
      assert.equal(await db.deleteSeries(matchers, -200, 1000), deletedKeys.length);
    }
    if (operation === 245) {
      const deletedKeys = [...model.values()].filter((series) => series.labels.host === 'b'
        && series.labels.shard === 's1').map((series) => canonicalSeriesKey(series.labels));
      for (const key of deletedKeys) tombstones.push({ key, startTs: 1800, endTs: 2600 });
      assert.equal(await db.deleteSeries([
        { label: 'host', operator: '=', value: 'b' },
        { label: 'shard', operator: '=', value: 's1' },
      ], 1800, 2600), deletedKeys.length);
    }
    if (operation % 47 === 46) await db.flush();
    if (operation % 113 === 112) await db.compact();
    if (operation % 71 === 70) {
      assert.deepEqual(flattenSeries(db.query([], -2000, 5000)), flattenSeries(expectedSeries(model, tombstones)));
    }
  }
  await db.flush();
  await db.compact();
  let expected = expectedSeries(model, tombstones);
  assert.deepEqual(flattenSeries(db.query([], -2000, 6000)), flattenSeries(expected));

  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const instant = await promql.executeInstant('c5_samples', { time: 4000 });
  const expectedLatest = new Map(expected.map((series) => [
    canonicalSeriesKey(series.labels), String(series.samples.at(-1).value),
  ]));
  assert.deepEqual(new Map(instant.result.map((entry) => [
    canonicalSeriesKey(entry.metric), entry.value[1],
  ])), expectedLatest);

  const selected = expected.find((series) => series.labels.host === 'a');
  assert.ok(selected, 'the deterministic model must include host a');
  const window = selected.samples.filter((sample) => sample.timestamp >= 1200 && sample.timestamp <= 3200);
  const minimum = Math.min(...window.map((sample) => sample.value));
  const maximum = Math.max(...window.map((sample) => sample.value));
  const selector = `c5_samples{host="a",shard=${JSON.stringify(selected.labels.shard)},glyph=${JSON.stringify(selected.labels.glyph)}}`;
  const minResult = await promql.executeInstant(`min_over_time(${selector}[2s])`, { time: 3200 });
  const maxResult = await promql.executeInstant(`max_over_time(${selector}[2s])`, { time: 3200 });
  assert.equal(minResult.result.length, 1);
  assert.equal(minResult.result[0].value[1], String(minimum));
  assert.equal(maxResult.result[0].value[1], String(maximum));
  const atModifier = await promql.executeInstant(`${selector} @ 2`, { time: 4000 });
  const atExpected = selected.samples.filter((sample) => sample.timestamp <= 2000).at(-1);
  assert.equal(atModifier.result[0].value[1], String(atExpected.value));
  const range = await promql.executeRange('c5_samples{host="b"}', { start: 0, end: 3000, step: 750 });
  assert.equal(range.resultType, 'matrix');
  assert.ok(range.result.every((series) => series.values.every(([timestamp], index) => timestamp === index * 0.75)));

  for (let reopen = 0; reopen < 4; reopen += 1) {
    await db.close();
    db = await TSDB.open(directory, options);
    expected = expectedSeries(model, tombstones);
    assert.deepEqual(flattenSeries(db.query([], -2000, 6000)), flattenSeries(expected));
    const host = hosts[(reopen + 4) % hosts.length];
    const labels = {
      __name__: 'c5_samples', host, shard: 's3', empty: '', glyph: SURROGATE_PAIR,
    };
    const key = canonicalSeriesKey(labels);
    let series = model.get(key);
    if (series === undefined) {
      series = { labels, samples: new Map() };
      model.set(key, series);
    }
    await db.ingest('c5_samples', {
      host, shard: 's3', empty: '', glyph: SURROGATE_PAIR,
    }, 5000 + reopen, reopen % 2 === 0 ? Number.MAX_VALUE : -Number.MAX_VALUE);
    series.samples.set(5000 + reopen, reopen % 2 === 0 ? Number.MAX_VALUE : -Number.MAX_VALUE);
    await db.flush();
    await db.compact();
  }
  assert.deepEqual(flattenSeries(db.query([], -2000, 6000)), flattenSeries(expectedSeries(model, tombstones)));
});

test('SQL Raft TSDB RESP and HTTP compose one consistent workflow under faults and concurrent maintenance', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'integrated-models');
  const store = await LSMStore.open(join(directory, 'lsm'), {
    ...QUIET_LSM, writeBufferSize: 340, l0FileTrigger: 2, l1MaxBytes: 1700,
  });
  const db = await TSDB.open(join(directory, 'tsdb'), {
    syncOnWrite: false, maxHeadSamples: 13, blockDurationMs: 100_000, outOfOrderWindowMs: 100_000,
  });
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 8,
    dropRate: 0.04,
    duplicateRate: 0.17,
    reorderProbability: 0.52,
    electionTimeoutMs: [38, 88],
    heartbeatIntervalMs: 10,
    snapshotThreshold: 3,
    maxEntriesPerAppend: 2,
  });
  const initialLeader = simulator.waitForLeader({ timeoutMs: 4000 });
  for (let index = 0; index < 34; index += 1) {
    simulator.submit({
      clientId: `c5-client:${index % 5}`,
      type: index % 8 === 7 ? 'get' : 'put',
      key: `c5:consensus:${index % 9}`,
      arg: index % 8 === 7 ? undefined : `${index}:${DESERET}${SURROGATE_PAIR}`,
      atTime: 80 + index * 19,
    });
  }
  simulator.schedule(210, 'fault', { action: 'crash', nodeId: initialLeader.id });
  simulator.schedule(360, 'fault', { action: 'restart', nodeId: initialLeader.id });
  simulator.schedule(420, 'fault', { action: 'partition', groupA: ['n1', 'n3'], groupB: ['n2', 'n4', 'n5'] });
  simulator.schedule(590, 'fault', { action: 'healAll' });
  simulator.schedule(670, 'fault', { action: 'dropLink', from: 'n2', to: 'n5' });
  simulator.runUntil(790, { maxEvents: 190_000 });
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  const leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const final = simulator.propose(leader.id, {
    clientId: 'c5-final', type: 'put', key: 'c5:consensus:final', arg: `${SEED}:${MAX_UNICODE}`,
  });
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
  const resp = await Cycle5RESPClient.connect(respServer.port);
  t.after(async () => {
    resp.close();
    await respServer.close();
    await httpServer.close();
    await store.close().catch(() => undefined);
    await db.close().catch(() => undefined);
  });
  const base = `http://127.0.0.1:${httpServer.port}`;
  const random = freshRandom();
  const sql = new QueryExecutor(store, { batchSize: 9 });
  await sql.execute('CREATE TABLE c5_accounts (id INT PRIMARY KEY, team TEXT, payload TEXT NOT NULL, score DOUBLE)');
  await sql.execute('CREATE TABLE c5_events (id INT PRIMARY KEY, account_id INT, amount DOUBLE, note TEXT)');
  await sql.createIndex('c5_accounts', 'team');
  await sql.createIndex('c5_events', 'account_id');
  const accounts = new Map();
  const events = new Map();
  for (let id = 0; id < 42; id += 1) {
    const row = {
      id,
      team: id % 9 === 0 ? null : `team:${id % 6}`,
      payload: id % 11 === 0 ? '' : id % 7 === 0 ? `${MAX_UNICODE}${SURROGATE_PAIR}` : `account:${id}:${COMBINING}`,
      score: id === 0 ? Number.MAX_VALUE : id === 1 ? -Number.MAX_VALUE : id % 8 === 0 ? null : random.int(6001) / 12 - 250,
    };
    assert.equal((await sql.execute(
      'INSERT INTO c5_accounts (id, team, payload, score) VALUES ($1, $2, $3, $4)',
      [row.id, row.team, row.payload, row.score],
    )).affectedRows, 1);
    accounts.set(id, row);
  }
  for (let id = 0; id < 70; id += 1) {
    const row = {
      id,
      account_id: id % 10 === 0 ? null : id % 13 === 0 ? 1000 + id : id % 42,
      amount: id % 9 === 0 ? null : random.int(4001) / 20 - 100,
      note: id % 12 === 0 ? null : id % 5 === 0 ? MAX_UNICODE : `event:${id}:${SURROGATE_PAIR}`,
    };
    assert.equal((await sql.execute(
      'INSERT INTO c5_events (id, account_id, amount, note) VALUES ($1, $2, $3, $4)',
      [row.id, row.account_id, row.amount, row.note],
    )).affectedRows, 1);
    events.set(id, row);
  }
  for (let id = 4; id < 42; id += 9) {
    const row = accounts.get(id);
    row.team = `team:${(id + 3) % 6}`;
    row.payload = `updated:${id}:${DESERET}`;
    row.score = id * -1000;
    assert.equal((await sql.execute(
      'UPDATE c5_accounts SET team = $1, payload = $2, score = $3 WHERE id = $4',
      [row.team, row.payload, row.score, id],
    )).affectedRows, 1);
  }
  for (let id = 6; id < 70; id += 11) {
    assert.equal((await sql.execute('DELETE FROM c5_events WHERE id = $1', [id])).affectedRows, 1);
    events.delete(id);
  }
  const joined = await sql.execute(`SELECT a.id id, a.team team, e.id event_id, e.amount amount
    FROM c5_accounts a JOIN c5_events e ON a.id = e.account_id ORDER BY e.id`);
  const expectedJoin = [...events.values()].filter((event) => accounts.has(event.account_id))
    .sort((left, right) => left.id - right.id).map((event) => {
      const account = accounts.get(event.account_id);
      return [account.id, account.team, event.id, event.amount];
    });
  assert.deepEqual(joined.values, expectedJoin);
  const leftJoin = await sql.execute(`SELECT a.id id, e.id event_id FROM c5_accounts a
    LEFT JOIN c5_events e ON a.id = e.account_id ORDER BY a.id, e.id`);
  const expectedLeft = [];
  for (const account of [...accounts.values()].sort((left, right) => left.id - right.id)) {
    const matches = [...events.values()].filter((event) => event.account_id === account.id)
      .sort((left, right) => left.id - right.id);
    if (matches.length === 0) expectedLeft.push([account.id, null]);
    else for (const event of matches) expectedLeft.push([account.id, event.id]);
  }
  assert.deepEqual(leftJoin.values, expectedLeft);
  const grouped = await sql.execute(`SELECT a.team team, count(e.amount) n, sum(e.amount) total
    FROM c5_accounts a JOIN c5_events e ON a.id = e.account_id
    GROUP BY a.team ORDER BY a.team NULLS LAST`);
  const aggregates = new Map();
  for (const event of events.values()) {
    const account = accounts.get(event.account_id);
    if (account === undefined || event.amount === null) continue;
    const aggregate = aggregates.get(account.team) ?? { team: account.team, n: 0, total: 0 };
    aggregate.n += 1;
    aggregate.total += event.amount;
    aggregates.set(account.team, aggregate);
  }
  const expectedAggregates = [...aggregates.values()]
    .sort((left, right) => left.team === null ? 1 : right.team === null ? -1 : left.team.localeCompare(right.team));
  assert.equal(grouped.rows.length, expectedAggregates.length);
  for (const [index, expected] of expectedAggregates.entries()) {
    assert.equal(grouped.rows[index].team, expected.team);
    assert.equal(grouped.rows[index].n, expected.n);
    assert.ok(Math.abs(grouped.rows[index].total - expected.total) <= 1e-9,
      `${grouped.rows[index].total} != ${expected.total}`);
  }
  for (let team = 0; team < 6; team += 1) {
    const name = `team:${team}`;
    const expected = [...accounts.values()].filter((row) => row.team === name).map((row) => row.id)
      .sort((left, right) => right - left);
    assert.deepEqual((await sql.execute(
      'SELECT id FROM c5_accounts WHERE team = $1 ORDER BY id DESC', [name],
    )).values, expected.map((id) => [id]));
  }
  const networkRows = await jsonRequest(base, 'POST', '/api/v1/sql', {
    query: `SELECT a.id id, a.team team, e.id event_id, e.amount amount
      FROM c5_accounts a JOIN c5_events e ON a.id = e.account_id ORDER BY e.id`,
  });
  assert.equal(networkRows.status, 200);
  assert.deepEqual(networkRows.body.rows, joined.rows);

  const binaryKey = Buffer.from([0, 255, 13, 10, 0, 255]);
  const binaryValue = Buffer.from([255, 0, ...Buffer.from(MAX_UNICODE), ...Buffer.from(SURROGATE_PAIR)]);
  assert.equal(await resp.fragmentedCall(['SET', binaryKey, binaryValue], random), 'OK');
  assert.deepEqual(await resp.fragmentedCall(['GET', binaryKey], random), binaryValue);
  assert.equal(await resp.call('HSET', 'c5:hash', 'empty', Buffer.alloc(0), 'glyph', Buffer.from(DESERET)), 2);
  assert.deepEqual(await resp.call('HMGET', 'c5:hash', 'glyph', 'absent', 'empty'), [
    Buffer.from(DESERET), null, Buffer.alloc(0),
  ]);
  assert.equal(await resp.call('RPUSH', 'c5:list', Buffer.alloc(0), binaryValue), 2);
  assert.deepEqual(await resp.call('LRANGE', 'c5:list', 0, -1), [Buffer.alloc(0), binaryValue]);
  assert.equal(await resp.call('INCRBY', 'c5:counter', -9223372036854775808n), -9223372036854775808n);
  assert.ok(await resp.call('DECR', 'c5:counter') instanceof RESPError);
  const httpBinary = Buffer.from([0, 255, ...Buffer.from(COMBINING)]);
  assert.equal((await jsonRequest(base, 'PUT', '/api/v1/kv/c5:http-binary', {
    valueBase64: httpBinary.toString('base64'),
  })).status, 200);
  const fetched = await jsonRequest(base, 'GET', '/api/v1/kv/c5:http-binary');
  assert.deepEqual(Buffer.from(fetched.body.valueBase64, 'base64'), httpBinary);
  const emptyResponse = await fetch(`${base}/api/v1/kv/${encodeURIComponent(`c5:empty:${MAX_UNICODE}`)}`, {
    method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(0),
  });
  assert.equal(emptyResponse.status, 200);
  assert.equal((await emptyResponse.json()).bytes, 0);
  assert.deepEqual(await store.get(`c5:empty:${MAX_UNICODE}`), Buffer.alloc(0));

  const samples = Array.from({ length: 36 }, (_, index) => ({
    metric: 'c5_network_metric',
    labels: {
      host: `host:${index % 5}`, zone: `zone:${index % 3}`,
      glyph: index % 4 === 0 ? MAX_UNICODE : index % 4 === 1 ? SURROGATE_PAIR : COMBINING,
    },
    timestamp: -750 + index * 125,
    value: index === 0 ? Number.MAX_VALUE : index === 1 ? Number.MIN_VALUE : index / 20 - 1,
  }));
  const ingestion = await jsonRequest(base, 'POST', '/api/v1/tsdb/ingest', { samples });
  assert.equal(ingestion.status, 201);
  assert.equal(ingestion.body.ingested, samples.length);
  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const query = 'c5_network_metric{host=~"host:(1|3)"}';
  const direct = await promql.executeRange(query, { start: 0, end: 3500, step: 500 });
  const network = await jsonRequest(base, 'POST', '/api/v1/promql/query_range', {
    query, start: 0, end: 3500, step: 500,
  });
  assert.equal(network.status, 200);
  assert.deepEqual(network.body.data, direct);

  const snapshot = store.createSnapshot();
  const historical = new Map();
  for (let index = 0; index < 12; index += 1) historical.set(`c5:network:${index}`, await store.get(`c5:network:${index}`));
  const pending = [];
  for (let index = 0; index < 48; index += 1) {
    pending.push(jsonRequest(base, 'PUT', `/api/v1/kv/c5:network:${index % 12}`, {
      value: `${index}:${SURROGATE_PAIR}${MAX_UNICODE}`,
    }));
    if (index % 6 === 0) pending.push(jsonRequest(base, 'POST', '/api/v1/admin/compact'));
  }
  assert.ok((await Promise.all(pending)).every((response) => response.status === 200));
  for (const [key, value] of historical) assert.deepEqual(await store.get(key, { snapshot }), value);
  store.releaseSnapshot(snapshot);
  for (let index = 0; index < 12; index += 1) {
    assert.deepEqual(await store.get(`c5:network:${index}`), Buffer.from(`${36 + index}:${SURROGATE_PAIR}${MAX_UNICODE}`));
  }
  const scan = await jsonRequest(base, 'GET', '/api/v1/kv?prefix=c5%3Anetwork%3A&limit=100');
  assert.equal(scan.body.count, 12);
  assert.equal((await jsonRequest(base, 'GET', '/api/v1/raft/status')).body.raft.nodes.length, 5);
  assert.equal((await jsonRequest(base, 'POST', '/api/v1/sql', { query: '' })).status, 400);
  assert.equal((await jsonRequest(base, 'POST', '/api/v1/promql/query', {
    query: 'c5_network_metric', time: Number.MAX_SAFE_INTEGER + 1,
  })).status, 400);
  assert.equal((await jsonRequest(base, 'GET', '/api/v1/kv?limit=-1')).status, 400);
});

test('RESP3 exhaustive split fuzz and fragmented server pipelines preserve binary values and parser recovery', async (t) => {
  const random = freshRandom();
  const splitValues = [
    Buffer.alloc(0), Buffer.from([0, 255, 13, 10]), Buffer.from(MAX_UNICODE),
    [Buffer.from(DESERET), null, 9223372036854775807n],
    new Map([[Buffer.alloc(0), Buffer.alloc(0)], [Buffer.from(COMBINING), 0]]),
  ];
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
    simpleString('OK'), new RESPError('ERR cycle five'), Buffer.alloc(0), Buffer.from(COMBINING),
    null, false, true, 0, -0, Number.MAX_VALUE, Number.MIN_VALUE, -9223372036854775808n,
    [Buffer.from([0, 255]), null, [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]],
    new Map([[Buffer.alloc(0), Buffer.alloc(0)], [Buffer.from(MAX_UNICODE), 1]]),
    new Set([Buffer.from('left'), Buffer.from('right')]),
  ];
  const encoded = Buffer.concat(values.map((value) => encodeRESP(value, 3)));
  for (let trial = 0; trial < 100; trial += 1) {
    const parser = new RESPParser();
    const decoded = [];
    let offset = 0;
    while (offset < encoded.length) {
      if (random.chance(0.3)) assert.deepEqual(parser.push(Buffer.alloc(0)), []);
      const width = Math.min(random.int(1, 19), encoded.length - offset);
      decoded.push(...parser.push(encoded.subarray(offset, offset + width)));
      offset += width;
    }
    assert.equal(decoded[0], 'OK');
    assert.ok(decoded[1] instanceof RESPError);
    for (let index = 2; index <= 11; index += 1) {
      if (index !== 8) assert.deepEqual(decoded[index], values[index]);
    }
    assert.equal(decoded[8], 0);
    assert.equal(Object.is(decoded[8], -0), false);
    assert.deepEqual(decoded.slice(12), values.slice(12));
    assert.equal(parser.bufferedBytes, 0);
  }
  for (let iteration = 0; iteration < 280; iteration += 1) {
    const parser = new RESPParser({ maxBufferLength: 3072, maxBulkLength: 768, maxLineLength: 384 });
    try {
      parser.push(randomBytes(random, 96));
      assert.ok(parser.bufferedBytes <= 3072);
    } catch (error) {
      assert.ok(error instanceof RESPProtocolError, `unexpected random protocol error: ${error}`);
      assert.equal(parser.bufferedBytes, 0);
    }
  }
  for (const malformed of ['$3\r\nabcd\r\n', '*1\r\n*1\r\n*1\r\n:1\r\n', '%1\r\n+unterminated']) {
    const parser = new RESPParser({ maxDepth: 2 });
    if (malformed.endsWith('unterminated')) {
      assert.deepEqual(parser.push(Buffer.from(malformed)), []);
      assert.ok(parser.bufferedBytes > 0);
    } else {
      assert.throws(() => parser.push(Buffer.from(malformed)), RESPProtocolError);
      assert.equal(parser.bufferedBytes, 0);
    }
  }

  const directory = await temporaryDirectory(t, 'resp-pipelines');
  const store = await LSMStore.open(directory, QUIET_LSM);
  const server = new RESPServer(store);
  await server.listen(0, '127.0.0.1');
  const client = await Cycle5RESPClient.connect(server.port);
  t.after(async () => {
    client.close();
    await server.close();
    await store.close().catch(() => undefined);
  });
  const first = encodeCommand(['SET', Buffer.from([0, 255, 0]), Buffer.alloc(0)]);
  const second = encodeCommand(['ECHO', Buffer.from([13, 10, 0, 255, ...Buffer.from(MAX_UNICODE)])]);
  const third = encodeCommand(['APPEND', Buffer.from([0, 255, 0]), Buffer.from(SURROGATE_PAIR)]);
  const fourth = Buffer.from('PING\r\n');
  const pipeline = Buffer.concat([first, second, third, fourth]);
  const replies = [client.next(), client.next(), client.next(), client.next()];
  let offset = 0;
  while (offset < pipeline.length) {
    const width = Math.min(random.int(1, 5), pipeline.length - offset);
    client.socket.write(pipeline.subarray(offset, offset + width));
    offset += width;
  }
  assert.equal(await replies[0], 'OK');
  assert.deepEqual(await replies[1], Buffer.from([13, 10, 0, 255, ...Buffer.from(MAX_UNICODE)]));
  assert.equal(await replies[2], Buffer.byteLength(SURROGATE_PAIR));
  assert.equal(await replies[3], 'PONG');
  assert.deepEqual(await client.call('GET', Buffer.from([0, 255, 0])), Buffer.from(SURROGATE_PAIR));
  assert.ok(await client.call('HELLO', 99) instanceof RESPError);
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

test('Unicode search mutations and columnar page pruning agree with naive token and three-valued logic models', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'search-and-columns');
  const random = freshRandom();
  const search = new BM25Index({ stem: false, stopwords: false, defaultOperator: 'OR', maxFuzzyExpansions: 128 });
  const documents = new Map();
  for (let id = 0; id < 128; id += 1) {
    const key = `c5:document:${id}`;
    const text = id === 0 ? '' : id === 1 ? `${MAX_UNICODE} ${SURROGATE_PAIR} ${DESERET}`
      : id === 2 ? 'shared ﬀ ligature' : id % 19 === 0 ? `shared ${COMBINING} replacement:${id}`
        : id % 7 === 0 ? `shared "exact phrase" can't:${id}` : `shared token${id} value:${id}`;
    search.addDocument(key, text, { id, extreme: Number.MAX_VALUE });
    documents.set(key, text);
  }
  for (let id = 0; id < 128; id += 9) {
    const key = `c5:document:${id}`;
    const text = id % 18 === 0 ? 'shared changed exact phrase' : `shared token${id} ${DESERET}`;
    search.updateDocument(key, text);
    documents.set(key, text);
  }
  for (let id = 4; id < 128; id += 15) {
    assert.equal(search.deleteDocument(`c5:document:${id}`), true);
    documents.delete(`c5:document:${id}`);
  }
  for (const query of ['shared', 'token8', 'token73', "can't", 'replacement', 'ff', 'absent', '']) {
    const normalized = query.normalize('NFKC').toLowerCase();
    const expected = query === '' ? [] : [...documents]
      .filter(([, text]) => naiveTerms(text).includes(normalized)).map(([id]) => id).sort();
    assert.deepEqual(search.search(query, { limit: 300 }).map((entry) => entry.id).sort(), expected, `search ${query}`);
  }
  for (const [query, accept] of [
    ['shared AND token8', (terms) => terms.includes('shared') && terms.includes('token8')],
    ['shared AND NOT token8', (terms) => terms.includes('shared') && !terms.includes('token8')],
    ['token8 OR token73', (terms) => terms.includes('token8') || terms.includes('token73')],
    ['"exact phrase"', (terms) => terms.join(' ').includes('exact phrase')],
  ]) {
    const expected = [...documents].filter(([, text]) => accept(naiveTerms(text))).map(([id]) => id).sort();
    assert.deepEqual(search.search(query, { limit: 300 }).map((entry) => entry.id).sort(), expected, `query ${query}`);
  }
  const restoredSearch = BM25Index.deserialize(search.serialize());
  for (const query of ['shared', 'token8 OR token73', '"exact phrase"', 'ff']) {
    assert.deepEqual(restoredSearch.search(query, { limit: 300 }), search.search(query, { limit: 300 }));
  }
  const allShared = search.search('shared', { limit: 300 });
  assert.deepEqual(search.search('shared', { limit: 13, offset: 9 }), allShared.slice(9, 22));
  assert.deepEqual(search.search('shared', { limit: 0 }), []);

  const schema = [
    { name: 'id', type: 'int32' }, { name: 'score', type: 'float64' },
    { name: 'text', type: 'string' }, { name: 'active', type: 'bool' },
  ];
  const rows = Array.from({ length: 256 }, (_, id) => ({
    id,
    score: id === 0 ? Number.MAX_VALUE : id === 1 ? -Number.MAX_VALUE : id === 2 ? -0
      : id === 3 ? Number.MIN_VALUE : id % 37 === 0 ? Number.NaN : id % 23 === 0 ? null : random.int(10_001) / 20 - 250,
    text: id % 31 === 0 ? null : id % 19 === 0 ? '' : id % 13 === 0 ? DESERET : `row:${id}:${COMBINING}`,
    active: id % 41 === 0 ? null : id % 3 === 0,
  }));
  const path = join(directory, 'cycle5.agcf');
  await ColumnFileWriter.write(path, schema, rows, { rowGroupSize: 31, pageSize: 7, bloomFilters: true });
  let reader = await ColumnFileReader.open(path);
  t.after(() => reader.close().catch(() => undefined));
  assert.deepEqual(await reader.scan(), rows);
  assert.equal(await reader.verifyChecksum(), true);
  const predicates = [
    { column: 'score', op: '=', value: 0 }, { column: 'score', op: '!=', value: 0 },
    { column: 'score', op: '>=', value: 100 }, { column: 'score', op: '<', value: -100 },
    { column: 'score', op: 'in', value: [0, null] }, { column: 'score', op: 'not in', value: [0] },
    { column: 'text', op: '=', value: DESERET }, { column: 'text', op: '=', value: null },
    { column: 'active', op: 'is null' }, { column: 'active', op: 'is not null' },
    { and: [{ column: 'id', op: '>=', value: 60 }, { column: 'id', op: '<', value: 110 }] },
    { or: [{ column: 'text', op: '=', value: '' }, { column: 'active', op: '=', value: false }] },
    { not: { column: 'score', op: '<=', value: 0 } },
  ];
  for (const predicate of predicates) {
    const expected = rows.filter((row) => modelPredicate(predicate, row) === true).map((row) => row.id);
    const actual = (await reader.scan({ predicate, columns: ['id'] })).map((row) => row.id);
    assert.deepEqual(actual, expected, `predicate ${JSON.stringify(predicate)}`);
  }
  for (let trial = 0; trial < 32; trial += 1) {
    const lower = random.int(220);
    const offset = random.int(15);
    const limit = random.int(24);
    const actual = await reader.scan({
      predicate: { column: 'id', op: '>=', value: lower }, columns: ['id', 'text'], offset, limit,
    });
    assert.deepEqual(actual, rows.filter((row) => row.id >= lower).slice(offset, offset + limit)
      .map(({ id, text }) => ({ id, text })));
  }
  assert.deepEqual(await reader.scan({ limit: 0 }), []);
  const beforeReopen = await reader.scan({ columns: ['id', 'score'] });
  await reader.close();
  reader = await ColumnFileReader.open(path);
  assert.deepEqual(await reader.scan({ columns: ['id', 'score'] }), beforeReopen);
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

/** @param {Set<number>} vertices @param {Map<string, { source: number, target: number, directed: boolean, weight: number }>} edges @param {number} source */
function naiveShortestPaths(vertices, edges, source) {
  const distances = new Map([...vertices].map((id) => [id, Number.POSITIVE_INFINITY]));
  distances.set(source, 0);
  const visited = new Set();
  while (visited.size < vertices.size) {
    let current = null;
    let best = Number.POSITIVE_INFINITY;
    for (const id of vertices) {
      if (!visited.has(id) && distances.get(id) < best) {
        current = id;
        best = distances.get(id);
      }
    }
    if (current === null) break;
    visited.add(current);
    for (const edge of edges.values()) {
      if (edge.source === current) {
        const candidate = best + edge.weight;
        if (candidate < distances.get(edge.target)) distances.set(edge.target, candidate);
      }
      if (!edge.directed && edge.target === current) {
        const candidate = best + edge.weight;
        if (candidate < distances.get(edge.source)) distances.set(edge.source, candidate);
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

test('graph shortest paths exact vector search CDC replay and dateline geometry match independent oracles', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'secondary-engines');
  const random = freshRandom();
  const graph = new GraphStore();
  const vertices = new Set();
  for (let id = 0; id < 40; id += 1) {
    graph.addVertex(id, ['Cycle5', id % 3 === 0 ? 'Triple' : 'Other'], {
      name: `vertex:${id}:${DESERET}`, empty: id % 17 === 0 ? '' : null,
    });
    vertices.add(id);
  }
  const edges = new Map();
  for (let id = 0; id < 140; id += 1) {
    const source = random.int(40);
    const target = random.int(40);
    const directed = random.chance(0.72);
    const weight = id % 19 === 0 ? 0 : 1 + id % 11;
    graph.addEdge(`c5:edge:${id}`, source, target, 'LINK', { weight, glyph: COMBINING }, { directed });
    edges.set(`c5:edge:${id}`, { source, target, directed, weight });
  }
  for (let id = 0; id < 140; id += 13) {
    assert.equal(graph.deleteEdge(`c5:edge:${id}`), true);
    edges.delete(`c5:edge:${id}`);
  }
  for (const id of [5, 23]) {
    assert.equal(graph.deleteVertex(id), true);
    vertices.delete(id);
    for (const [edgeId, edge] of edges) {
      if (edge.source === id || edge.target === id) edges.delete(edgeId);
    }
  }
  const restoredGraph = GraphStore.fromBinary(graph.toBinary());
  assert.deepEqual(restoredGraph.toJSON(), graph.toJSON());
  for (const source of [0, 7, 19, 31, 39]) {
    for (const direction of ['out', 'in', 'both']) {
      const expected = naiveDistances(vertices, edges, source, direction);
      assert.deepEqual(new Set(bfs(graph, source, { direction })), new Set(expected.keys()), `bfs ${source} ${direction}`);
      assert.deepEqual(new Set(bfs(graph, source, { direction, maxDepth: 2 })),
        new Set([...expected].filter(([, depth]) => depth <= 2).map(([id]) => id)));
    }
    const actual = dijkstra(graph, source);
    const expected = naiveShortestPaths(vertices, edges, source);
    for (const target of vertices) {
      assert.equal(actual.distances.get(target), expected.get(target), `distance ${source} -> ${target}`);
      const path = actual.getPath(target);
      if (expected.get(target) === Number.POSITIVE_INFINITY) assert.equal(path, null);
      else {
        assert.equal(path[0], source);
        assert.equal(path.at(-1), target);
        assert.ok(path.slice(1).every((id) => vertices.has(id)));
      }
    }
  }

  const vectors = new HNSWIndex({ dimension: 5, metric: 'euclidean', M: 8, efConstruction: 80, efSearch: 512, seed: SEED });
  const vectorModel = new Map();
  for (let id = 0; id < 92; id += 1) {
    const vector = id === 0 ? Float32Array.of(0, 0, 0, 0, 0)
      : id === 1 ? Float32Array.of(Number.MAX_SAFE_INTEGER, 1, -0, -1, 0)
        : Float32Array.from({ length: 5 }, () => random.next() * 240 - 120);
    vectors.add(id, vector, { id, group: id % 5, glyph: id % 2 === 0 ? MAX_UNICODE : COMBINING });
    vectorModel.set(id, vector);
  }
  for (let id = 0; id < 92; id += 10) {
    assert.equal(vectors.delete(id), true);
    vectorModel.delete(id);
  }
  for (let id = 0; id < 92; id += 14) {
    const vector = Float32Array.of(id / 9, -id / 4, id % 8, Number.MAX_SAFE_INTEGER, id / 17);
    vectors.upsert(id, vector, { id, group: id % 5, glyph: SURROGATE_PAIR, updated: true });
    vectorModel.set(id, vector);
  }
  const restoredVectors = HNSWIndex.deserialize(vectors.serialize());
  for (let queryIndex = 0; queryIndex < 20; queryIndex += 1) {
    const query = queryIndex === 0 ? Float32Array.of(0, 0, 0, 0, 0)
      : Float32Array.from({ length: 5 }, () => random.next() * 240 - 120);
    for (const group of [null, 0, 1, 2, 3, 4]) {
      const expected = [...vectorModel].filter(([id]) => group === null || id % 5 === group)
        .map(([id, vector]) => ({ id, distance: euclideanDistance(query, vector) }))
        .sort((left, right) => left.distance - right.distance || left.id - right.id)
        .slice(0, 10).map((entry) => entry.id);
      for (const index of [vectors, restoredVectors]) {
        const options = { efSearch: 512 };
        if (group !== null) options.filter = (metadata) => metadata.group === group;
        assert.deepEqual(index.search(query, 10, options).map((entry) => entry.id), expected,
          `vector query ${queryIndex} group ${group}`);
      }
    }
  }
  assert.deepEqual(vectors.search([0, 0, 0, 0, 0], 0), []);

  const cdcPath = join(directory, 'changes.jsonl');
  let log = new CDCLog(cdcPath);
  t.after(() => log.close());
  const cdcModel = new Map();
  for (let operation = 0; operation < 240; operation += 1) {
    const key = `c5:key:${operation % 37}`;
    if (operation % 31 === 30) log.commitTransaction(`c5:tx:${operation}`, { timestamp: operation });
    else if (operation % 9 === 8 || random.chance(0.07)) {
      log.delete(key, { timestamp: operation });
      cdcModel.delete(key);
    } else {
      const value = {
        bucket: `bucket:${operation % 7}`, amount: operation % 53 - 26,
        maximum: operation % 43 === 0 ? Number.MAX_SAFE_INTEGER : null,
        glyph: operation % 11 === 0 ? DESERET : COMBINING,
        empty: operation % 29 === 0 ? '' : null,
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
  const committed = log.entries[Math.floor(log.entries.length / 2)].lsn;
  log.commit('c5:consumer', committed);
  assert.ok(log.compact({ keepTransactions: true }).removed > 0);
  assert.deepEqual(MaterializedView.recompute(log.entries).entries(), expectedEntries);
  assert.deepEqual(MaterializedView.recompute(log.entries, definition).rows(), expectedRows);
  const compacted = log.entries.map((event) => event.lsn);
  log.close();
  log = new CDCLog(cdcPath);
  assert.equal(log.offset('c5:consumer'), committed);
  assert.deepEqual(log.readGroup('c5:consumer').map((event) => event.lsn), compacted.filter((lsn) => lsn > committed));
  assert.deepEqual(MaterializedView.recompute(log.entries).entries(), expectedEntries);

  const tree = new RTree({ maxEntries: 5, minEntries: 2 });
  const geoModel = new Map();
  for (let id = 0; id < 72; id += 1) {
    const lat = random.next() * 178 - 89;
    const lon = random.next() * 360 - 180;
    const width = random.next() * 18;
    const bbox = {
      minLat: lat, maxLat: Math.min(90, lat + random.next() * 9),
      minLon: lon, maxLon: id % 9 === 0 ? lon - width : Math.min(180, lon + width),
    };
    const value = { id, bbox, glyph: id % 8 === 0 ? DESERET : COMBINING };
    tree.insert(bbox, value);
    geoModel.set(id, value);
  }
  for (let id = 0; id < 72; id += 11) {
    const value = geoModel.get(id);
    assert.equal(tree.remove(value, value.bbox), true);
    geoModel.delete(id);
  }
  for (let queryIndex = 0; queryIndex < 28; queryIndex += 1) {
    const lat = random.next() * 180 - 90;
    const lon = random.next() * 360 - 180;
    const query = queryIndex % 5 === 0
      ? { minLat: lat, maxLat: Math.min(90, lat + 16), minLon: 179, maxLon: -179 }
      : { minLat: lat, maxLat: Math.min(90, lat + 16), minLon: lon, maxLon: Math.min(180, lon + 27) };
    const expected = [...geoModel.values()].filter((entry) => naiveBBoxIntersects(entry.bbox, query))
      .map((entry) => entry.id).sort((left, right) => left - right);
    assert.deepEqual(tree.search(query).map((entry) => entry.id).sort((left, right) => left - right), expected);
    for (const entry of geoModel.values()) assert.equal(bboxIntersects(entry.bbox, query), naiveBBoxIntersects(entry.bbox, query));
  }
  const center = { lat: 51.5074, lon: -0.1278 };
  const nearest = tree.knn(center, 11, { withDistances: true });
  const expectedNearest = [...geoModel.values()]
    .map((entry) => ({ id: entry.id, distance: distanceToBoundingBox(center, entry.bbox) }))
    .sort((left, right) => left.distance - right.distance || left.id - right.id).slice(0, 11);
  assert.deepEqual(nearest.map((entry) => ({ id: entry.value.id, distance: entry.distance })), expectedNearest);
  for (const point of [
    { lat: 0, lon: 0 }, { lat: 90, lon: 180 }, { lat: -90, lon: -180 },
    { lat: Number.MIN_VALUE, lon: -Number.MIN_VALUE }, { lat: -33.8688, lon: 151.2093 },
  ]) {
    const decoded = decodeGeohash(encodeGeohash(point, 24));
    assert.ok(decoded.bounds.minLat <= point.lat && point.lat <= decoded.bounds.maxLat);
    const normalizedLon = point.lon === 180 ? -180 : point.lon;
    assert.ok(decoded.bounds.minLon <= normalizedLon && normalizedLon <= decoded.bounds.maxLon);
  }
});
