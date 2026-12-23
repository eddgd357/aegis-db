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
import { decodeColumn, encodeColumn } from '../src/columnar/encodings.mjs';
import { decodeGeohash, distanceToBoundingBox, encodeGeohash, haversineDistance } from '../src/geo/geohash.mjs';
import { RTree, pointInPolygon } from '../src/geo/rtree.mjs';
import {
  bidirectionalBFS,
  bfs,
  dijkstra,
  pageRank,
  stronglyConnectedComponents,
} from '../src/graph/algorithms.mjs';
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
import { cosineDistance } from '../src/vector/distance.mjs';
import { HNSWIndex } from '../src/vector/hnsw.mjs';

const SEED = 202891;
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
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-evo-c3-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {AsyncIterable<unknown>} iterable */
function collect(iterable) {
  return Array.fromAsync(iterable);
}

/** @param {Mulberry32} random @param {number} maximum */
function randomBytes(random, maximum = 48) {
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

/** @param {Map<string, { key: Buffer, value: Buffer }>} model @param {Buffer} prefix @param {object} options */
function modelPrefix(model, prefix, options = {}) {
  const entries = modelEntries(model).filter(([key]) => key.subarray(0, prefix.length).equals(prefix));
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
        reject(new Error('Timed out waiting for a Cycle 3 RESP reply'));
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
    assert.ok(simulator.queue.nextTime !== null && simulator.time < deadline, 'all Raft replicas must converge');
    simulator.step();
  }
}

test('seed 202891 binary LSM and B+Tree match through prefixes transactions checkpoints and concurrent maintenance', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'binary-checkpoints');
  const storeOptions = {
    ...QUIET_LSM,
    writeBufferSize: 288,
    l0FileTrigger: 2,
    l1MaxBytes: 1400,
    targetFileSizeBase: 1400,
    maxGrandparentOverlapBytes: 2800,
  };
  let store = await LSMStore.open(join(directory, 'source'), storeOptions);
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
    Buffer.alloc(0),
    Buffer.from([0]),
    Buffer.from([255]),
    Buffer.from([255, 255, 255]),
    Buffer.from([0, 255, 0, 255]),
    Buffer.from(MAX_UNICODE),
    Buffer.from(SURROGATE_PAIR),
    ...Array.from({ length: 38 }, (_, index) => Buffer.from(`c3:${String(index).padStart(2, '0')}`)),
  ];
  const boundaryValues = [
    Buffer.alloc(0),
    Buffer.from([0, 255, 13, 10]),
    Buffer.from(MAX_UNICODE),
    Buffer.from(SURROGATE_PAIR),
    Buffer.from(String(Number.MAX_VALUE)),
    Buffer.from(String(Number.MAX_SAFE_INTEGER + 1)),
  ];

  for (let operation = 0; operation < 300; operation += 1) {
    const key = random.pick(keys);
    const choice = random.next();
    if (choice < 0.36) {
      const value = random.chance(0.2) ? random.pick(boundaryValues) : randomBytes(random);
      await Promise.all([store.put(key, value), tree.put(key, value)]);
      modelPut(model, key, value);
    } else if (choice < 0.48) {
      await Promise.all([store.delete(key), tree.delete(key)]);
      modelDelete(model, key);
    } else if (choice < 0.58) {
      const batch = Array.from({ length: random.int(1, 6) }, (_, index) => {
        const batchKey = random.pick(keys);
        return random.chance(0.3)
          ? { type: 'delete', key: batchKey }
          : { type: 'put', key: batchKey, value: Buffer.from(`atomic:${operation}:${index}`) };
      });
      await store.writeBatch(batch);
      await Promise.all(batch.map((entry) => entry.type === 'delete'
        ? tree.delete(entry.key) : tree.put(entry.key, entry.value)));
      for (const entry of batch) {
        if (entry.type === 'delete') modelDelete(model, entry.key);
        else modelPut(model, entry.key, entry.value);
      }
    } else if (choice < 0.67) {
      assert.deepEqual(await store.get(key), modelGet(model, key), `LSM get at ${operation}`);
      assert.deepEqual(await tree.get(key), modelGet(model, key), `tree get at ${operation}`);
    } else if (choice < 0.76) {
      const other = random.pick(keys);
      const [start, end] = Buffer.compare(key, other) <= 0 ? [key, other] : [other, key];
      const options = {
        inclusiveStart: random.chance(0.5), inclusiveEnd: random.chance(0.5),
        reverse: random.chance(0.5), limit: random.chance(0.6) ? random.int(14) : undefined,
      };
      const expected = modelRange(model, start, end, options);
      assert.deepEqual(await collect(store.scan(start, end, options)), expected, `LSM range at ${operation}`);
      assert.deepEqual(await collect(tree.scan(start, end, options)), expected, `tree range at ${operation}`);
    } else if (choice < 0.85) {
      const prefix = random.pick([Buffer.alloc(0), Buffer.from([255]), Buffer.from([255, 255]), Buffer.from('c3:'), key]);
      const options = { prefix, reverse: random.chance(0.5), limit: random.chance(0.4) ? random.int(12) : undefined };
      assert.deepEqual(await collect(store.scan(undefined, undefined, options)), modelPrefix(model, prefix, options),
        `prefix scan at ${operation}`);
    } else if (choice < 0.92) {
      const snapshot = store.createSnapshot();
      const historical = cloneBinaryModel(model);
      for (let index = 0; index < 4; index += 1) {
        const shadowKey = random.pick(keys);
        const value = Buffer.from(`shadow:${operation}:${index}:${MAX_UNICODE}`);
        await Promise.all([store.put(shadowKey, value), tree.put(shadowKey, value)]);
        modelPut(model, shadowKey, value);
      }
      await store.compact({ full: random.chance(0.5) });
      await assertBinaryEngine(store, historical, { snapshot });
      store.releaseSnapshot(snapshot);
    } else if (choice < 0.96) await store.flush();
    else await store.compact({ full: true });
  }

  const treeModel = cloneBinaryModel(model);
  const transaction = store.beginTransaction({ isolation: 'SERIALIZABLE' });
  await transaction.put('tx:kept', Buffer.alloc(0));
  transaction.savepoint('before-discard');
  await transaction.put('tx:discarded', SURROGATE_PAIR);
  transaction.rollbackTo('before-discard');
  assert.deepEqual(await transaction.get('tx:kept'), Buffer.alloc(0));
  assert.equal(await transaction.get('tx:discarded'), null);
  await transaction.prepare();
  await transaction.commit();
  modelPut(model, Buffer.from('tx:kept'), Buffer.alloc(0));

  const conflict = store.beginTransaction();
  await conflict.put('tx:conflict', 'transaction-value');
  await store.put('tx:conflict', 'direct-value');
  modelPut(model, Buffer.from('tx:conflict'), Buffer.from('direct-value'));
  await assert.rejects(conflict.commit(), WriteConflictError);

  const snapshots = [];
  const pending = [];
  for (let operation = 0; operation < 60; operation += 1) {
    if (operation % 15 === 0) {
      await Promise.all(pending);
      pending.length = 0;
      snapshots.push({ snapshot: store.createSnapshot(), model: cloneBinaryModel(model) });
    }
    const key = Buffer.from(`parallel:${operation % 12}`);
    const value = operation % 10 === 0 ? Buffer.alloc(0) : Buffer.from(`${operation}:${SURROGATE_PAIR}`);
    pending.push(store.put(key, value));
    modelPut(model, key, value);
    if (operation % 8 === 0) pending.push(store.compact({ full: operation % 16 === 0 }));
  }
  await Promise.all(pending);
  for (const { snapshot, model: historical } of snapshots) {
    await assertBinaryEngine(store, historical, { snapshot });
    store.releaseSnapshot(snapshot);
  }
  await assertBinaryEngine(store, model);
  assert.equal(store.stats().mvcc.activeSnapshots, 0);

  const early = store.scan();
  await early.next();
  await early.return();
  await store.compact({ full: true });
  await assertBinaryEngine(store, model);

  const checkpoint = await store.checkpoint(join(directory, 'backup'));
  assert.equal(checkpoint.sequence, store.lastSequence);
  backup = await LSMStore.open(join(directory, 'backup'), QUIET_LSM);
  await assertBinaryEngine(backup, model);
  await backup.put('backup-only', MAX_UNICODE);
  assert.equal(await store.get('backup-only'), null);
  await backup.close();
  backup = null;

  await Promise.all([store.close(), tree.close()]);
  store = await LSMStore.open(join(directory, 'source'), storeOptions);
  tree = await BPlusTree.open(join(directory, 'tree.db'), { bufferCapacity: 5 });
  await assertBinaryEngine(store, model);
  await assertBinaryEngine(tree, treeModel);
});

test('rapid unclosed TSDB recovery loops discard every torn suffix and preserve later generations', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'tsdb-crash-loops');
  const options = {
    syncOnWrite: true,
    maxHeadSamples: 1000,
    blockDurationMs: 100_000,
    outOfOrderWindowMs: 100_000,
  };
  let crashed = await TSDB.open(directory, options);
  let recovered = null;
  t.after(async () => {
    await crashed?.close().catch(() => undefined);
    await recovered?.close().catch(() => undefined);
  });
  const model = new Map();

  for (let cycle = 0; cycle < 6; cycle += 1) {
    const timestamp = cycle * 10 + 1;
    const value = cycle % 2 === 0 ? Number.MAX_VALUE : -0;
    await crashed.ingest('c3_recovery', { host: SURROGATE_PAIR, empty: '' }, timestamp, value);
    model.set(timestamp, Object.is(value, -0) ? 0 : value);
    await crashed.ingestBatch([
      { metric: 'c3_recovery', labels: { host: SURROGATE_PAIR, empty: '' }, timestamp: timestamp + 1, value: cycle + 0.5 },
      { metric: 'c3_recovery', labels: { host: MAX_UNICODE }, timestamp, value: -cycle },
    ]);
    model.set(timestamp + 1, cycle + 0.5);
    const path = join(directory, 'head.wal');
    const bytes = await fs.readFile(path);
    await fs.writeFile(path, bytes.subarray(0, bytes.length - cycle - 1));

    recovered = await TSDB.open(directory, options);
    assert.ok(recovered.stats().walDiscardedBytes > 0, `torn suffix at cycle ${cycle}`);
    assert.deepEqual(recovered.query([{ label: 'host', operator: '=', value: SURROGATE_PAIR }], 0, 1000)
      .flatMap((series) => series.samples.map((sample) => [sample.timestamp, sample.value])),
    [...model].map(([ts, sample]) => [ts, sample]));
    assert.deepEqual(recovered.query([{ label: 'host', operator: '=', value: MAX_UNICODE }], 0, 1000), []);

    const replacement = cycle + 100;
    await recovered.ingest('c3_recovery', { host: SURROGATE_PAIR, empty: '' }, timestamp + 2, replacement);
    model.set(timestamp + 2, replacement);
    await recovered.close();
    recovered = null;
    await crashed.close();
    crashed = null;

    crashed = await TSDB.open(directory, options);
    assert.deepEqual(crashed.query([{ label: 'host', operator: '=', value: SURROGATE_PAIR }], 0, 1000)
      .flatMap((series) => series.samples.map((sample) => [sample.timestamp, sample.value])),
    [...model].map(([ts, sample]) => [ts, sample]));
  }
  await crashed.flush();
  assert.deepEqual(crashed.query([{ label: 'host', operator: '=', value: SURROGATE_PAIR }], 0, 1000)
    .flatMap((series) => series.samples.map((sample) => [sample.timestamp, sample.value])),
  [...model].map(([ts, sample]) => [ts, sample]));
});

test('TSDB rollups PromQL retention and reopen agree with an independent time-series model', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'series-rollups');
  const options = {
    syncOnWrite: false,
    maxHeadSamples: 19,
    blockDurationMs: 100_000,
    outOfOrderWindowMs: 100_000,
    lookbackMs: 100_000,
    retentionMs: 500,
    retentionTiers: [{ resolutionMs: 1000, retentionMs: 10_000 }],
  };
  let db = await TSDB.open(directory, options);
  t.after(() => db.close().catch(() => undefined));
  const random = freshRandom();
  const model = new Map();
  const tombstones = [];
  const hosts = ['a', 'b', 'c', MAX_UNICODE, SURROGATE_PAIR, 'quote"\\'];
  const boundaryValues = [-0, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, Number.MAX_VALUE, -Number.MAX_VALUE];

  for (let operation = 0; operation < 260; operation += 1) {
    const host = random.pick(hosts);
    const labels = { __name__: 'c3_samples', host, empty: '', glyph: MAX_UNICODE };
    const key = canonicalSeriesKey(labels);
    let series = model.get(key);
    if (series === undefined) {
      series = { labels, samples: new Map() };
      model.set(key, series);
    }
    const timestamp = random.int(201) * 25;
    const value = random.chance(0.12) ? random.pick(boundaryValues) : random.int(4001) / 20 - 100;
    await db.ingest('c3_samples', { host, empty: '', glyph: MAX_UNICODE }, timestamp, value);
    series.samples.set(timestamp, value);
    if (operation === 110) {
      const deletedKey = canonicalSeriesKey({ __name__: 'c3_samples', host: 'c', empty: '', glyph: MAX_UNICODE });
      assert.equal(await db.deleteSeries([{ label: 'host', operator: '=', value: 'c' }], 500, 1500), 1);
      tombstones.push({ key: deletedKey, startTs: 500, endTs: 1500 });
    }
    if (operation % 43 === 42) await db.flush();
    if (operation % 101 === 100) await db.compact();
  }
  await db.flush();
  await db.compact();
  const expected = expectedSeries(model, tombstones);
  assert.deepEqual(flattenSeries(db.query([], 0, 5000)), flattenSeries(expected));

  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const summed = await promql.executeInstant('sum by (host) (c3_samples)', { time: 5000 });
  const expectedSums = new Map();
  for (const series of expected) {
    const host = series.labels.host;
    expectedSums.set(host, (expectedSums.get(host) ?? 0) + series.samples.at(-1).value);
  }
  assert.deepEqual(new Map(summed.result.map((entry) => [entry.metric.host, entry.value[1]])),
    new Map([...expectedSums].map(([host, value]) => [host, String(value)])));
  const countSeries = expected.find((series) => series.labels.host === 'a');
  const expectedCount = countSeries.samples.filter((sample) => sample.timestamp >= 2000 && sample.timestamp <= 4000).length;
  const counted = await promql.executeInstant('count_over_time(c3_samples{host="a"}[2s])', { time: 4000 });
  assert.equal(counted.result[0].value[1], String(expectedCount));

  const rollupRecords = [];
  for (const host of ['a', 'b']) {
    for (const [index, timestamp] of [-499, -1, 0, 499, 500, 999, 1000].entries()) {
      rollupRecords.push({ metric: 'c3_rollup', labels: { host }, timestamp, value: (index + 1) * (host === 'a' ? 2 : -3) });
    }
  }
  await db.ingestBatch(rollupRecords);
  await db.flush();
  await db.downsample({
    resolutionMs: 1000, startTs: -500, endTs: 1000, alignOrigin: -500,
    aggregations: ['avg', 'min', 'max', 'sum', 'count'],
  });
  for (const host of ['a', 'b']) {
    const source = rollupRecords.filter((record) => record.labels.host === host);
    const rollups = db.query([{ label: '__name__', operator: '=', value: 'c3_rollup' },
      { label: 'host', operator: '=', value: host }], -500, 1000, { resolutionMs: 1000 });
    for (const series of rollups) {
      const aggregation = series.labels.__rollup__;
      assert.deepEqual(series.samples.map((sample) => {
        const values = source.filter((record) => record.timestamp >= sample.timestamp && record.timestamp < sample.timestamp + 1000)
          .map((record) => record.value);
        const value = aggregation === 'avg' ? values.reduce((sum, item) => sum + item, 0) / values.length
          : aggregation === 'count' ? values.length
            : aggregation === 'sum' ? values.reduce((sum, item) => sum + item, 0)
              : aggregation === 'min' ? Math.min(...values) : Math.max(...values);
        return [sample.timestamp, sample.value, value];
      }).map(([timestamp, actual, wanted]) => {
        assert.equal(actual, wanted);
        return timestamp;
      }), [-500, 500]);
    }
  }

  const expired = await db.applyRetention(6000);
  assert.ok(expired.length > 0);
  assert.deepEqual(db.query([{ label: '__name__', operator: '=', value: 'c3_samples' }], 0, 6000), []);
  assert.ok(db.query([{ label: '__name__', operator: '=', value: 'c3_rollup' }], -500, 1000, { resolutionMs: 1000 }).length > 0);
  await db.close();
  db = await TSDB.open(directory, options);
  assert.deepEqual(db.query([{ label: '__name__', operator: '=', value: 'c3_samples' }], 0, 6000), []);
  assert.ok(db.query([{ label: '__rollup__', operator: '=', value: 'count' }], -500, 1000, { resolutionMs: 1000 })
    .every((series) => series.samples.every((sample) => sample.value > 0)));
});


test('seeded SQL PromQL Raft RESP and HTTP workflows preserve one state through failures and maintenance', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'integrated-protocols');
  const store = await LSMStore.open(join(directory, 'lsm'), {
    ...QUIET_LSM, writeBufferSize: 320, l0FileTrigger: 2, l1MaxBytes: 1800,
  });
  const db = await TSDB.open(join(directory, 'tsdb'), {
    syncOnWrite: false, maxHeadSamples: 9, blockDurationMs: 100_000, outOfOrderWindowMs: 100_000,
  });
  const simulator = new RaftSimulator({
    seed: SEED,
    clusterSize: 5,
    minLatencyMs: 1,
    maxLatencyMs: 10,
    dropRate: 0.06,
    duplicateRate: 0.16,
    reorderProbability: 0.5,
    electionTimeoutMs: [35, 80],
    heartbeatIntervalMs: 10,
    snapshotThreshold: 4,
    maxEntriesPerAppend: 2,
  });
  const initialLeader = simulator.waitForLeader({ timeoutMs: 4000 });
  for (let index = 0; index < 24; index += 1) {
    simulator.submit({
      clientId: `c3-client:${index % 5}`,
      type: index % 6 === 5 ? 'get' : 'put',
      key: `consensus:${index % 7}`,
      arg: index % 6 === 5 ? undefined : `${index}:${ASTRAL_LETTER}`,
      atTime: 90 + index * 22,
    });
  }
  simulator.schedule(230, 'fault', { action: 'crash', nodeId: initialLeader.id });
  simulator.schedule(390, 'fault', { action: 'restart', nodeId: initialLeader.id });
  simulator.schedule(430, 'fault', { action: 'partition', groupA: ['n1', 'n2'], groupB: ['n3', 'n4', 'n5'] });
  simulator.schedule(610, 'fault', { action: 'healAll' });
  simulator.schedule(690, 'fault', { action: 'dropLink', from: 'n4', to: 'n2' });
  simulator.runUntil(820, { maxEvents: 160_000 });
  simulator.healAll();
  simulator.network.configure({ dropRate: 0, duplicateRate: 0, reorderProbability: 0, minLatencyMs: 1, maxLatencyMs: 2 });
  const leader = simulator.waitForLeader({ timeoutMs: 6000 });
  const finalOperation = simulator.propose(leader.id, {
    clientId: 'c3-final', type: 'put', key: 'consensus:final', arg: `${SEED}:${MAX_UNICODE}`,
  });
  assert.equal(simulator.waitForCommit(finalOperation, { timeoutMs: 6000 }).ok, true);
  waitForAllApplied(simulator, simulator.nodes.get(leader.id).commitIndex);
  assert.deepEqual(simulator.verifySafety(), {
    ok: true, electionSafety: true, logMatching: true, stateMachineSafety: true, leaderCompleteness: true,
  });
  assert.equal(checkLinearizability(simulator.history).ok, true);
  const replicated = simulator.stateMachines.get(leader.id).getState();
  for (const id of simulator.nodeIds) assert.deepEqual(simulator.stateMachines.get(id).getState(), replicated);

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
  await sql.execute('CREATE TABLE c3_events (id INT PRIMARY KEY, payload TEXT NOT NULL, magnitude DOUBLE)');
  const rows = [
    [0, '', Number.MAX_VALUE],
    [1, MAX_UNICODE, -Number.MAX_VALUE],
    [2, `${SURROGATE_PAIR}${ASTRAL_LETTER}`, Number.MAX_SAFE_INTEGER],
    [3, 'null\u0000text', -0],
    [4, 'ordinary', Number.MIN_VALUE],
  ];
  for (const row of rows) {
    const result = await sql.execute('INSERT INTO c3_events (id, payload, magnitude) VALUES ($1, $2, $3)', row);
    assert.equal(result.affectedRows, 1);
  }
  const directRows = await sql.execute('SELECT id, payload, magnitude FROM c3_events WHERE id >= $1 ORDER BY id DESC', [1]);
  const networkRows = await jsonRequest(base, 'POST', '/api/v1/sql', {
    query: 'SELECT id, payload, magnitude FROM c3_events WHERE id >= 1 ORDER BY id DESC',
  });
  assert.equal(networkRows.status, 200);
  assert.deepEqual(networkRows.body.rows, directRows.rows);
  assert.equal((await sql.execute('UPDATE c3_events SET payload = $1 WHERE id = 0', [MAX_UNICODE])).affectedRows, 1);
  assert.equal((await sql.execute('DELETE FROM c3_events WHERE id = 4')).affectedRows, 1);
  assert.deepEqual((await sql.execute('SELECT id FROM c3_events ORDER BY id ASC')).values, [[0], [1], [2], [3]]);

  const binaryKey = Buffer.from([0, 255, 13, 10, 0]);
  const binaryValue = Buffer.from([255, 0, ...Buffer.from(MAX_UNICODE), 13, 10]);
  assert.equal(await resp.call('SET', binaryKey, binaryValue), 'OK');
  assert.deepEqual(await resp.call('GET', binaryKey), binaryValue);
  assert.equal(await resp.call('HSET', 'c3:hash', 'empty', Buffer.alloc(0), 'glyph', Buffer.from(ASTRAL_LETTER)), 2);
  assert.deepEqual(await resp.call('HMGET', 'c3:hash', 'glyph', 'missing', 'empty'), [
    Buffer.from(ASTRAL_LETTER), null, Buffer.alloc(0),
  ]);
  assert.equal(await resp.call('RPUSH', 'c3:list', Buffer.alloc(0), binaryValue), 2);
  assert.deepEqual(await resp.call('LRANGE', 'c3:list', 0, -1), [Buffer.alloc(0), binaryValue]);
  assert.equal(await resp.call('ZADD', 'c3:zset', Number.MAX_VALUE, 'huge', -0, 'zero'), 2);
  assert.deepEqual(await resp.call('ZRANGE', 'c3:zset', 0, -1), [Buffer.from('zero'), Buffer.from('huge')]);
  assert.equal(await resp.call('INCRBY', 'c3:counter', -9223372036854775808n), -9223372036854775808n);
  assert.ok(await resp.call('DECR', 'c3:counter') instanceof RESPError);
  assert.equal(await resp.call('APPEND', 'c3:empty', Buffer.alloc(0)), 0);
  assert.equal(await resp.call('STRLEN', 'c3:empty'), 0);

  const emptyResponse = await fetch(`${base}/api/v1/kv/${encodeURIComponent(`http:${MAX_UNICODE}`)}`, {
    method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(0),
  });
  assert.equal(emptyResponse.status, 200);
  assert.equal((await emptyResponse.json()).bytes, 0);
  assert.deepEqual(await store.get(`http:${MAX_UNICODE}`), Buffer.alloc(0));
  const binaryHttp = Buffer.from([0, 255, ...Buffer.from(SURROGATE_PAIR)]);
  assert.equal((await jsonRequest(base, 'PUT', '/api/v1/kv/http:binary', {
    valueBase64: binaryHttp.toString('base64'),
  })).status, 200);
  const fetchedBinary = await jsonRequest(base, 'GET', '/api/v1/kv/http:binary');
  assert.deepEqual(Buffer.from(fetchedBinary.body.valueBase64, 'base64'), binaryHttp);

  const samples = Array.from({ length: 20 }, (_, index) => ({
    metric: 'c3_network_metric',
    labels: { host: `host:${index % 4}`, glyph: index % 2 === 0 ? MAX_UNICODE : SURROGATE_PAIR },
    timestamp: -500 + index * 250,
    value: index === 0 ? Number.MAX_VALUE : index === 1 ? -0 : index / 8 - 1,
  }));
  const ingestion = await jsonRequest(base, 'POST', '/api/v1/tsdb/ingest', { samples });
  assert.equal(ingestion.status, 201);
  assert.equal(ingestion.body.ingested, samples.length);
  const promql = new PromQLExecutor(db, { lookbackMs: 100_000 });
  const query = 'sum by (host) (c3_network_metric)';
  const direct = await promql.executeRange(query, { start: 0, end: 4000, step: 1000 });
  const network = await jsonRequest(base, 'POST', '/api/v1/promql/query_range', {
    query, start: 0, end: 4000, step: 1000,
  });
  assert.equal(network.status, 200);
  assert.deepEqual(network.body.data, direct);

  const historical = store.createSnapshot();
  const before = new Map();
  for (let index = 0; index < 36; index += 1) before.set(`parallel:${index % 9}`, null);
  for (const key of before.keys()) before.set(key, await store.get(key));
  const pending = [];
  for (let index = 0; index < 36; index += 1) {
    pending.push(jsonRequest(base, 'PUT', `/api/v1/kv/parallel:${index % 9}`, {
      value: `${index}:${SURROGATE_PAIR}${MAX_UNICODE}`,
    }));
    if (index % 6 === 0) pending.push(jsonRequest(base, 'POST', '/api/v1/admin/compact'));
  }
  assert.ok((await Promise.all(pending)).every((response) => response.status === 200));
  for (const [key, value] of before) assert.deepEqual(await store.get(key, { snapshot: historical }), value);
  store.releaseSnapshot(historical);
  for (let index = 0; index < 9; index += 1) {
    assert.deepEqual(await store.get(`parallel:${index}`), Buffer.from(`${27 + index}:${SURROGATE_PAIR}${MAX_UNICODE}`));
  }
  const scan = await jsonRequest(base, 'GET', '/api/v1/kv?prefix=parallel%3A&limit=100');
  assert.equal(scan.body.count, 9);
  assert.equal((await jsonRequest(base, 'GET', '/api/v1/raft/status')).body.raft.nodes.length, 5);
  assert.equal((await jsonRequest(base, 'POST', '/api/v1/sql', { query: '' })).status, 400);
  assert.equal((await jsonRequest(base, 'POST', '/api/v1/promql/query', {
    query: 'c3_network_metric', time: Number.MAX_SAFE_INTEGER + 1,
  })).status, 400);
  assert.equal((await jsonRequest(base, 'GET', '/api/v1/kv?limit=-1')).status, 400);
});

test('RESP3 streaming fuzz preserves values at every boundary and rejects malformed frames atomically', () => {
  const random = freshRandom();
  const splitValues = [
    Buffer.alloc(0), Buffer.from([0, 255, 13, 10]), Buffer.from(MAX_UNICODE),
    [Buffer.from(ASTRAL_LETTER), null, -9223372036854775808n],
  ];
  const splitEncoding = Buffer.concat(splitValues.map((value) => encodeRESP(value, 3)));
  for (let split = 0; split <= splitEncoding.length; split += 1) {
    const parser = new RESPParser();
    const decoded = [
      ...parser.push(splitEncoding.subarray(0, split)),
      ...parser.push(Buffer.alloc(0)),
      ...parser.push(splitEncoding.subarray(split)),
    ];
    assert.deepEqual(decoded, splitValues, `split ${split}`);
    assert.equal(parser.bufferedBytes, 0);
  }

  const values = [
    simpleString('OK'), new RESPError('ERR cycle three'), Buffer.alloc(0), Buffer.from(MAX_UNICODE),
    null, true, false, 0, -0, Number.MAX_VALUE, Number.POSITIVE_INFINITY, 9007199254740993n,
    [Buffer.from([0, 255]), null, [Number.MIN_VALUE, -1]],
    new Map([[Buffer.alloc(0), Buffer.alloc(0)], [Buffer.from(SURROGATE_PAIR), 42]]),
    new Set([Buffer.from('left'), Buffer.from('right')]),
  ];
  const encoded = Buffer.concat(values.map((value) => encodeRESP(value, 3)));
  for (const width of [1, 2, 7]) {
    const parser = new RESPParser();
    const decoded = [];
    for (let offset = 0; offset < encoded.length; offset += width) {
      decoded.push(...parser.push(encoded.subarray(offset, offset + width)));
    }
    assert.equal(decoded.length, values.length);
    assert.equal(decoded[0], 'OK');
    assert.ok(decoded[1] instanceof RESPError);
    for (let index = 2; index <= 7; index += 1) assert.deepEqual(decoded[index], values[index]);
    assert.equal(decoded[8], 0);
    assert.equal(Object.is(decoded[8], -0), false);
    assert.deepEqual(decoded.slice(9), values.slice(9));
    assert.equal(parser.bufferedBytes, 0);
  }

  for (let iteration = 0; iteration < 240; iteration += 1) {
    const parser = new RESPParser({ maxBufferLength: 2048, maxBulkLength: 512, maxLineLength: 256 });
    try {
      parser.push(randomBytes(random, 72));
      assert.ok(parser.bufferedBytes <= 2048);
    } catch (error) {
      assert.ok(error instanceof RESPProtocolError, `unexpected random frame error: ${error}`);
      assert.equal(parser.bufferedBytes, 0);
    }
  }
  for (const malformed of ['$3\r\nabcd\r\n', '*1\r\n*1\r\n*1\r\n:1\r\n', '+unterminated']) {
    const parser = new RESPParser({ maxDepth: 2 });
    if (malformed.endsWith('unterminated')) {
      assert.deepEqual(parser.push(Buffer.from(malformed)), []);
      assert.ok(parser.bufferedBytes > 0);
    } else {
      assert.throws(() => parser.push(Buffer.from(malformed)), RESPProtocolError);
      assert.equal(parser.bufferedBytes, 0);
    }
  }
  assert.throws(() => new RESPParser({ maxBulkLength: 1 }).push('$2\r\nab\r\n'), RESPProtocolError);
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

test('search and every column codec agree with naive Unicode null NaN and predicate models', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'search-column-codecs');
  const random = freshRandom();
  const search = new BM25Index({ stem: false, stopwords: false, maxFuzzyExpansions: 64 });
  const documents = new Map();
  for (let id = 0; id < 96; id += 1) {
    const key = `c3:doc:${id}`;
    const text = id === 0 ? ''
      : id === 1 ? `${MAX_UNICODE} ${SURROGATE_PAIR}`
        : id % 13 === 0 ? `${ASTRAL_LETTER} common astral:${id}`
          : id % 7 === 0 ? `common can't stop-word:${id}`
            : `common token${id} document ${id}`;
    search.addDocument(key, text, { id, huge: Number.MAX_VALUE, glyph: MAX_UNICODE });
    documents.set(key, text);
  }
  for (let id = 0; id < 96; id += 5) {
    const key = `c3:doc:${id}`;
    const text = id % 10 === 0 ? 'common replaced phrase' : `common token${id} ${ASTRAL_LETTER}`;
    search.updateDocument(key, text);
    documents.set(key, text);
  }
  for (let id = 2; id < 96; id += 11) {
    assert.equal(search.deleteDocument(`c3:doc:${id}`), true);
    documents.delete(`c3:doc:${id}`);
  }
  for (const query of ['common', 'token6', 'token47', "can't", ASTRAL_LETTER, 'absent', '']) {
    const normalized = query.normalize('NFKC').toLowerCase();
    const expected = query === '' ? [] : [...documents]
      .filter(([, text]) => naiveTerms(text).includes(normalized)).map(([id]) => id).sort();
    assert.deepEqual(search.search(query, { limit: 200 }).map((entry) => entry.id).sort(), expected, `search ${query}`);
  }
  for (const [query, accept] of [
    ['common AND token6', (terms) => terms.includes('common') && terms.includes('token6')],
    ['common AND NOT token6', (terms) => terms.includes('common') && !terms.includes('token6')],
    ['token6 OR token47', (terms) => terms.includes('token6') || terms.includes('token47')],
    ['"common replaced"', (terms) => terms.join(' ').includes('common replaced')],
  ]) {
    const expected = [...documents].filter(([, text]) => accept(naiveTerms(text))).map(([id]) => id).sort();
    assert.deepEqual(search.search(query, { limit: 200 }).map((entry) => entry.id).sort(), expected, `query ${query}`);
  }
  assert.deepEqual(BM25Index.deserialize(search.serialize()).toJSON(), search.toJSON());
  assert.doesNotMatch(search.getSnippet('c3:doc:1', MAX_UNICODE) ?? '', /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);

  const codecRows = [
    null, '', MAX_UNICODE, SURROGATE_PAIR, ASTRAL_LETTER, `${MAX_UNICODE}${SURROGATE_PAIR}`, null,
  ];
  for (const encoding of ['plain', 'rle', 'dictionary', 'auto']) {
    const encoded = encodeColumn(codecRows, 'string', encoding);
    assert.deepEqual(decodeColumn(encoded, 'string'), codecRows, `string ${encoding}`);
    assert.throws(() => decodeColumn(encoded.subarray(0, encoded.length - 1), 'string'), /truncated|length/);
  }
  const integers = [null, -2147483648, -1, -1, 0, 1, 2147483647, null];
  for (const encoding of ['plain', 'rle', 'dictionary', 'delta', 'auto']) {
    assert.deepEqual(decodeColumn(encodeColumn(integers, 'int32', encoding), 'int32'), integers, `int ${encoding}`);
  }
  const floats = [null, Number.MAX_VALUE, -Number.MAX_VALUE, -0, Number.MIN_VALUE, Number.NaN, null];
  for (const encoding of ['plain', 'rle', 'dictionary', 'auto']) {
    assert.deepEqual(decodeColumn(encodeColumn(floats, 'float64', encoding), 'float64'), floats, `float ${encoding}`);
  }
  const booleans = [null, true, true, false, null, false, true];
  for (const encoding of ['plain', 'rle', 'dictionary', 'auto']) {
    assert.deepEqual(decodeColumn(encodeColumn(booleans, 'bool', encoding), 'bool'), booleans, `bool ${encoding}`);
  }

  const columnPath = join(directory, 'cycle3.agcf');
  const schema = [
    { name: 'id', type: 'int32' },
    { name: 'score', type: 'float64' },
    { name: 'text', type: 'string' },
    { name: 'active', type: 'bool' },
  ];
  const rows = Array.from({ length: 192 }, (_, id) => ({
    id,
    score: id === 0 ? Number.MAX_VALUE : id === 1 ? -Number.MAX_VALUE : id === 2 ? -0
      : id === 3 ? Number.MIN_VALUE : id % 29 === 0 ? Number.NaN : id % 19 === 0 ? null : random.int(4001) / 20 - 100,
    text: id % 23 === 0 ? null : id % 17 === 0 ? '' : id % 7 === 0 ? MAX_UNICODE : `row:${id}:${ASTRAL_LETTER}`,
    active: id % 31 === 0 ? null : id % 2 === 0,
  }));
  await ColumnFileWriter.write(columnPath, schema, rows, { rowGroupSize: 31, pageSize: 9, bloomFilters: true });
  const reader = await ColumnFileReader.open(columnPath);
  t.after(() => reader.close().catch(() => undefined));
  assert.deepEqual(await reader.scan(), rows);
  assert.equal(await reader.verifyChecksum(), true);
  const predicates = [
    { column: 'score', op: '<=', value: 0 },
    { column: 'score', op: '!=', value: 0 },
    { column: 'score', op: 'in', value: [0, null] },
    { column: 'score', op: 'not in', value: [0] },
    { column: 'text', op: '=', value: MAX_UNICODE },
    { column: 'text', op: 'is null' },
    { column: 'active', op: 'is not null' },
    { and: [{ column: 'id', op: '>=', value: 30 }, { column: 'id', op: '<', value: 60 }] },
    { or: [{ column: 'text', op: '=', value: '' }, { column: 'active', op: '=', value: false }] },
    { not: { column: 'id', op: '<', value: 120 } },
  ];
  for (const predicate of predicates) {
    const expected = rows.filter((row) => modelPredicate(predicate, row) === true).map((row) => row.id);
    const actual = (await reader.scan({ predicate, columns: ['id'] })).map((row) => row.id);
    assert.deepEqual(actual, expected, `predicate ${JSON.stringify(predicate)}`);
  }
  assert.deepEqual(await reader.scan({
    predicate: { column: 'id', op: '>=', value: 40 }, columns: ['id', 'text'], offset: 11, limit: 29,
  }), rows.filter((row) => row.id >= 40).slice(11, 40).map(({ id, text }) => ({ id, text })));
  assert.deepEqual(await reader.scan({ limit: 0 }), []);
});


test('CDC compaction pagination and restart reproduce independent aggregate and consumer models', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'cdc-compaction');
  const path = join(directory, 'changes.jsonl');
  let log = new CDCLog(path);
  t.after(() => log.close());
  const random = freshRandom();
  const model = new Map();
  for (let operation = 0; operation < 220; operation += 1) {
    const key = `c3:key:${operation % 31}`;
    if (operation % 23 === 22) {
      log.commitTransaction(`c3:tx:${operation}`, { timestamp: operation, glyph: ASTRAL_LETTER });
    } else if (operation % 8 === 7 || random.chance(0.1)) {
      log.delete(key, { timestamp: operation });
      model.delete(key);
    } else {
      const value = {
        bucket: `bucket:${operation % 7}`,
        amount: operation % 37 - 18,
        maximum: operation % 43 === 0 ? Number.MAX_SAFE_INTEGER : null,
        glyph: operation % 11 === 0 ? MAX_UNICODE : operation % 5 === 0 ? ASTRAL_LETTER : SURROGATE_PAIR,
        empty: operation % 17 === 0 ? '' : null,
      };
      log.put(key, value, { timestamp: operation });
      model.set(key, value);
    }
  }
  const expectedEntries = [...model].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => ({ key, value }));
  assert.deepEqual(MaterializedView.recompute(log.entries).entries(), expectedEntries);
  const definition = { groupBy: 'bucket', aggregates: { count: 'count', total: ['sum', 'amount'] } };
  const expectedGroups = new Map();
  for (const { bucket, amount } of model.values()) {
    const aggregate = expectedGroups.get(bucket) ?? { bucket, count: 0, total: 0 };
    aggregate.count += 1;
    aggregate.total += amount;
    expectedGroups.set(bucket, aggregate);
  }
  const expectedRows = [...expectedGroups.values()].sort((left, right) => left.bucket.localeCompare(right.bucket));
  assert.deepEqual(MaterializedView.recompute(log.entries, definition).rows(), expectedRows);

  const allEvents = log.entries.map((event) => event.lsn);
  const paged = [];
  let cursor = 0;
  do {
    const page = log.paginate(cursor, 9);
    assert.ok(page.events.length > 0 && page.events.length <= 9);
    paged.push(...page.events.map((event) => event.lsn));
    cursor = page.nextCursor;
    if (!page.hasMore) break;
  } while (true);
  assert.deepEqual(paged, allEvents);
  assert.equal(new Set(paged).size, paged.length);
  const committed = allEvents[Math.floor(allEvents.length * 0.4)];
  log.commit('c3:consumer', committed);
  assert.deepEqual(log.readGroup('c3:consumer').map((event) => event.lsn), allEvents.filter((lsn) => lsn > committed));
  assert.ok(log.compact({ keepTransactions: true }).removed > 0);
  assert.deepEqual(MaterializedView.recompute(log.entries).entries(), expectedEntries);
  assert.deepEqual(MaterializedView.recompute(log.entries, definition).rows(), expectedRows);
  const compactedEvents = log.entries.map((event) => event.lsn);
  log.close();
  log = new CDCLog(path);
  assert.deepEqual(log.entries.map((event) => event.lsn), compactedEvents);
  assert.equal(log.offset('c3:consumer'), committed);
  assert.deepEqual(log.readGroup('c3:consumer').map((event) => event.lsn), compactedEvents.filter((lsn) => lsn > committed));
  assert.deepEqual(MaterializedView.recompute(log.entries).entries(), expectedEntries);
});

/** @param {Set<number>} vertices @param {Map<string, { source: number, target: number, directed: boolean }>} edges @param {number} source @param {'out'|'in'|'both'} direction */
function naiveReachable(vertices, edges, source, direction = 'out') {
  const reached = new Set([source]);
  const queue = [source];
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    for (const edge of edges.values()) {
      const candidates = [];
      if (direction !== 'in' && edge.source === current) candidates.push(edge.target);
      if (direction !== 'out' && edge.target === current) candidates.push(edge.source);
      if (!edge.directed) {
        if (direction !== 'in' && edge.target === current) candidates.push(edge.source);
        if (direction !== 'out' && edge.source === current) candidates.push(edge.target);
      }
      for (const target of candidates) {
        if (!vertices.has(target) || reached.has(target)) continue;
        reached.add(target);
        queue.push(target);
      }
    }
  }
  return reached;
}

/** @param {Set<number>} vertices @param {Map<string, { source: number, target: number, directed: boolean, weight: number }>} edges @param {number} source */
function naiveDistances(vertices, edges, source) {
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

test('graph vector and dateline geo indexes match exact reachability distance and ranking oracles', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t, 'graph-vector-dateline');
  const random = freshRandom();
  const graph = new GraphStore();
  const vertices = new Set();
  for (let id = 0; id < 48; id += 1) {
    graph.addVertex(id, id % 3 === 0 ? ['Cycle3', 'Triple'] : ['Cycle3'], {
      name: `vertex:${id}:${MAX_UNICODE}`, empty: id % 16 === 0 ? '' : null,
    });
    vertices.add(id);
  }
  const edges = new Map();
  for (let id = 0; id < 135; id += 1) {
    const source = random.int(48);
    const target = random.int(48);
    const directed = random.chance(0.78);
    const weight = 1 + id % 11;
    graph.addEdge(`c3:edge:${id}`, source, target, 'LINK', { weight, glyph: ASTRAL_LETTER }, { directed });
    edges.set(`c3:edge:${id}`, { source, target, directed, weight });
  }
  for (let id = 0; id < 135; id += 12) {
    assert.equal(graph.deleteEdge(`c3:edge:${id}`), true);
    edges.delete(`c3:edge:${id}`);
  }
  for (const id of [5, 22, 43]) {
    assert.equal(graph.deleteVertex(id), true);
    vertices.delete(id);
    for (const [edgeId, edge] of edges) {
      if (edge.source === id || edge.target === id) edges.delete(edgeId);
    }
  }
  const restoredGraph = GraphStore.fromBinary(graph.toBinary());
  assert.deepEqual(restoredGraph.toJSON(), graph.toJSON());
  for (const source of [0, 3, 9, 20, 41]) {
    if (!vertices.has(source)) continue;
    const expected = naiveReachable(vertices, edges, source);
    assert.deepEqual(new Set(bfs(graph, source)), expected);
    assert.deepEqual(new Set(bfs(restoredGraph, source)), expected);
    const distances = naiveDistances(vertices, edges, source);
    for (const target of [1, 12, 30, 47]) {
      if (!vertices.has(target)) continue;
      assert.equal(dijkstra(graph, source, target).distance, distances.get(target), `${source} -> ${target}`);
      const path = bidirectionalBFS(graph, source, target);
      if (expected.has(target)) {
        assert.ok(path !== null && path[0] === source && path.at(-1) === target);
      } else assert.equal(path, null);
    }
  }
  const components = stronglyConnectedComponents(graph).map((component) => new Set(component));
  for (const vertex of vertices) {
    const component = components.find((entry) => entry.has(vertex));
    const forward = naiveReachable(vertices, edges, vertex);
    const expected = new Set([...forward].filter((target) => naiveReachable(vertices, edges, target).has(vertex)));
    assert.deepEqual(component, expected, `SCC ${vertex}`);
  }
  const ranks = pageRank(graph, { tolerance: 1e-12, maxIterations: 200 });
  assert.equal(ranks.size, vertices.size);
  assert.ok(Math.abs([...ranks.values()].reduce((sum, rank) => sum + rank, 0) - 1) < 1e-9);

  const vectors = new HNSWIndex({ dimension: 5, metric: 'cosine', M: 7, efConstruction: 72, efSearch: 512, seed: SEED });
  const vectorModel = new Map();
  for (let id = 0; id < 90; id += 1) {
    const vector = id === 0 ? Float32Array.of(0, 0, 0, 0, 0)
      : id === 1 ? Float32Array.of(Number.MAX_SAFE_INTEGER, 1, -0, 0, -1)
        : Float32Array.from({ length: 5 }, () => random.next() * 60 - 30);
    vectors.add(id, vector, { id, group: id % 3, glyph: id % 2 === 0 ? MAX_UNICODE : ASTRAL_LETTER });
    vectorModel.set(id, vector);
  }
  for (let id = 0; id < 90; id += 10) {
    assert.equal(vectors.delete(id), true);
    vectorModel.delete(id);
  }
  for (let id = 0; id < 90; id += 13) {
    const vector = Float32Array.of(id / 9, -id / 3, id % 5, Number.MAX_SAFE_INTEGER, -0);
    vectors.upsert(id, vector, { id, group: id % 3, glyph: SURROGATE_PAIR, updated: true });
    vectorModel.set(id, vector);
  }
  const restoredVectors = HNSWIndex.deserialize(vectors.serialize());
  for (let queryIndex = 0; queryIndex < 18; queryIndex += 1) {
    const query = queryIndex === 0 ? Float32Array.of(0, 0, 0, 0, 0)
      : Float32Array.from({ length: 5 }, () => random.next() * 60 - 30);
    for (const group of [null, 0, 1, 2]) {
      const expected = [...vectorModel].filter(([id]) => group === null || id % 3 === group)
        .map(([id, vector]) => ({ id, distance: cosineDistance(query, vector) }))
        .sort((left, right) => left.distance - right.distance || left.id - right.id)
        .slice(0, 11).map((entry) => entry.id);
      for (const index of [vectors, restoredVectors]) {
        const options = { efSearch: 512 };
        if (group !== null) options.filter = (metadata) => metadata.group === group;
        assert.deepEqual(index.search(query, 11, options).map((entry) => entry.id), expected,
          `cosine query ${queryIndex} group ${group}`);
      }
    }
  }
  assert.deepEqual(vectors.search([0, 0, 0, 0, 0], 0), []);

  const tree = new RTree({ maxEntries: 5, minEntries: 2 });
  const geoModel = new Map();
  for (let id = 0; id < 72; id += 1) {
    const lat = random.next() * 178 - 89;
    const lon = random.next() * 360 - 180;
    const width = random.next() * 12;
    const bbox = {
      minLat: lat,
      maxLat: Math.min(90, lat + random.next() * 6),
      minLon: lon,
      maxLon: id % 9 === 0 ? lon - width : Math.min(180, lon + width),
    };
    const value = { id, bbox, glyph: id % 8 === 0 ? MAX_UNICODE : SURROGATE_PAIR };
    tree.insert(bbox, value);
    geoModel.set(id, value);
  }
  for (let id = 0; id < 72; id += 9) {
    const value = geoModel.get(id);
    assert.equal(tree.remove(value, value.bbox), true);
    geoModel.delete(id);
  }
  for (let queryIndex = 0; queryIndex < 20; queryIndex += 1) {
    const lat = random.next() * 180 - 90;
    const lon = random.next() * 360 - 180;
    const query = queryIndex % 5 === 0
      ? { minLat: lat, maxLat: Math.min(90, lat + 16), minLon: 170, maxLon: -170 }
      : { minLat: lat, maxLat: Math.min(90, lat + 16), minLon: lon, maxLon: Math.min(180, lon + 20) };
    const expected = [...geoModel.values()].filter((entry) => naiveBBoxIntersects(entry.bbox, query))
      .map((entry) => entry.id).sort((left, right) => left - right);
    assert.deepEqual(tree.search(query).map((entry) => entry.id).sort((left, right) => left - right), expected);
  }
  const center = { lat: 40.7128, lon: -74.006 };
  const nearest = tree.knn(center, 10, { withDistances: true });
  const expectedNearest = [...geoModel.values()]
    .map((entry) => ({ id: entry.id, distance: distanceToBoundingBox(center, entry.bbox) }))
    .sort((left, right) => left.distance - right.distance || left.id - right.id).slice(0, 10);
  assert.deepEqual(nearest.map((entry) => ({ id: entry.value.id, distance: entry.distance })), expectedNearest);
  const polygon = {
    type: 'Polygon',
    coordinates: [
      [{ lon: 0, lat: 0 }, { lon: 10, lat: 0 }, { lon: 10, lat: 10 }, { lon: 0, lat: 10 }, { lon: 0, lat: 0 }],
      [{ lon: 2, lat: 2 }, { lon: 4, lat: 2 }, { lon: 4, lat: 4 }, { lon: 2, lat: 4 }, { lon: 2, lat: 2 }],
    ],
  };
  assert.equal(pointInPolygon({ lon: 1, lat: 1 }, polygon), true);
  assert.equal(pointInPolygon({ lon: 3, lat: 3 }, polygon), false);
  assert.equal(pointInPolygon({ lon: 20, lat: 3 }, polygon), false);
  for (const point of [
    { lat: 0, lon: 0 }, { lat: 90, lon: 180 }, { lat: -90, lon: -180 },
    { lat: Number.MIN_VALUE, lon: -Number.MIN_VALUE }, { lat: -33.8688, lon: 151.2093 },
  ]) {
    const hash = encodeGeohash(point, 22);
    const decoded = decodeGeohash(hash);
    assert.ok(decoded.bounds.minLat <= point.lat && point.lat <= decoded.bounds.maxLat);
    const normalizedLon = point.lon === 180 ? -180 : point.lon;
    assert.ok(decoded.bounds.minLon <= normalizedLon && normalizedLon <= decoded.bounds.maxLon);
  }
  assert.equal(haversineDistance(center, center), 0);
});
