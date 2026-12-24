import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  decodeColumn,
  deltaDecode,
  deltaEncode,
  dictionaryEncode,
  bitPack,
  bitWidth,
  encodeColumn,
} from '../src/columnar/encodings.mjs';
import { openColumnFile, writeColumnFile } from '../src/columnar/column-file.mjs';
import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import { canonicalSeriesKey } from '../src/tsdb/index.mjs';
import { LEADER, FOLLOWER } from '../src/raft/raft.mjs';
import { RaftSimulator, stableStringify } from '../src/raft/simulator.mjs';

/** @param {number} seed */
function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** @param {number[]} values */
function median(values) {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

/** @param {RaftSimulator} simulator @param {Set<any>|null} [eligible=null] */
function legacyLeader(simulator, eligible = null) {
  return [...simulator.nodes.values()]
    .filter((node) => simulator.running.has(node.id) && node.role === LEADER && (!eligible || eligible.has(node.id)))
    .sort((left, right) => right.currentTerm - left.currentTerm
      || stableStringify(left.id).localeCompare(stableStringify(right.id)))[0] ?? null;
}

/** @param {any[]} samples @param {number} timestamp */
function legacyInstant(samples, timestamp) {
  return {
    resultType: 'vector',
    result: samples.map((sample) => ({
      metric: { ...sample.labels },
      value: [timestamp / 1000, Number.isNaN(sample.value) ? 'NaN'
        : sample.value === Infinity ? '+Inf' : sample.value === -Infinity ? '-Inf' : String(sample.value)],
    })),
  };
}

/** @param {any[]} samples @param {'topk'|'bottomk'} operation @param {number} count */
function legacyTopk(samples, operation, count) {
  const direction = operation === 'topk' ? 1 : -1;
  return [...samples].sort((left, right) => (right.value - left.value) * direction
    || canonicalSeriesKey(left.labels).localeCompare(canonicalSeriesKey(right.labels)))
    .slice(0, count);
}

/** @param {any[]} samples @param {'topk'|'bottomk'} operation @param {number} count */
function cachedTopk(samples, operation, count) {
  const direction = operation === 'topk' ? 1 : -1;
  const ordered = samples.map((sample) => ({ sample, key: canonicalSeriesKey(sample.labels) }));
  ordered.sort((left, right) => (right.sample.value - left.sample.value) * direction
    || left.key.localeCompare(right.key));
  return ordered.slice(0, count).map((entry) => entry.sample);
}

/** @param {Map<string, any>} series @param {boolean} cached */
function formatMatrix(series, cached) {
  const entries = [...series.values()];
  entries.sort(cached
    ? (left, right) => left.key.localeCompare(right.key)
    : (left, right) => canonicalSeriesKey(left.labels).localeCompare(canonicalSeriesKey(right.labels)));
  return entries.map((entry) => ({
    metric: entry.labels,
    values: entry.samples.map((sample) => [sample.timestamp / 1000, Number.isNaN(sample.value) ? 'NaN'
      : sample.value === Infinity ? '+Inf' : sample.value === -Infinity ? '-Inf' : String(sample.value)]),
  }));
}

/** @param {string[]} columns @param {Record<string, any[]>} decoded @param {number} count */
function legacyRows(columns, decoded, count) {
  return Array.from({ length: count }, (_unused, row) => (
    Object.fromEntries(columns.map((name) => [name, decoded[name][row]]))
  ));
}

/** @param {string[]} columns @param {Record<string, any[]>} decoded @param {number} count */
function directRows(columns, decoded, count) {
  const rows = new Array(count);
  for (let index = 0; index < count; index += 1) {
    const row = {};
    for (const name of columns) {
      const value = decoded[name][index];
      if (name === '__proto__') Object.defineProperty(row, name, { value, enumerable: true, configurable: true, writable: true });
      else row[name] = value;
    }
    rows[index] = row;
  }
  return rows;
}

const textEncoder = new TextEncoder();

/** @param {any} value @param {string} type */
function legacyScalar(value, type) {
  if (type === 'int32') {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setInt32(0, value, true);
    return bytes;
  }
  if (type === 'float64') {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setFloat64(0, value, true);
    return bytes;
  }
  if (type === 'bool') return Uint8Array.of(value ? 1 : 0);
  const encoded = textEncoder.encode(value);
  const bytes = new Uint8Array(4 + encoded.length);
  new DataView(bytes.buffer).setUint32(0, encoded.length, true);
  bytes.set(encoded, 4);
  return bytes;
}

/** @param {Uint8Array[]} chunks */
function legacyConcatenate(chunks) {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

/** @param {any[]} values @param {string} type */
function legacyDictionaryPayload(values, type) {
  const { dictionary, indices } = dictionaryEncode(values);
  const width = bitWidth(Math.max(0, dictionary.length - 1));
  const count = new Uint8Array(5);
  new DataView(count.buffer).setUint32(0, dictionary.length, true);
  count[4] = width;
  return legacyConcatenate([
    count,
    ...dictionary.map((value) => legacyScalar(value, type)),
    bitPack(indices, width),
  ]);
}

/** @param {any[]} values @param {string} type */
function legacyDictionaryColumn(values, type) {
  const normalized = values.map((value) => value === undefined ? null : value);
  const present = normalized.filter((value) => value !== null);
  const validity = new Uint8Array(Math.ceil(normalized.length / 8));
  for (let index = 0; index < normalized.length; index += 1) {
    if (normalized[index] !== null) validity[index >>> 3] |= 1 << (index & 7);
  }
  const payload = legacyDictionaryPayload(present, type);
  const output = new Uint8Array(24 + validity.length + payload.length);
  output.set([0x41, 0x47, 0x43, 0x45, 1, { int32: 1, float64: 2, string: 3, bool: 4 }[type], 3], 0);
  const view = new DataView(output.buffer);
  view.setUint32(8, normalized.length, true);
  view.setUint32(12, present.length, true);
  view.setUint32(16, validity.length, true);
  view.setUint32(20, payload.length, true);
  output.set(validity, 24);
  output.set(payload, 24 + validity.length);
  return output;
}

test('Raft leader selection matches term and stable-ID ordering without sorting candidates', () => {
  const ids = ['n10', 'n2', 'n1', 10, 2, 1, 'é', 'e\u0301', '__proto__'];
  const simulator = new RaftSimulator({ nodeIds: ids, autoStart: false });
  const random = randomSource(0xc16a);
  for (let round = 0; round < 250; round += 1) {
    simulator.running.clear();
    for (const id of ids) {
      const node = simulator.nodes.get(id);
      node.role = random() < 0.55 ? LEADER : FOLLOWER;
      node.currentTerm = Math.floor(random() * 5);
      if (random() < 0.8) simulator.running.add(id);
    }
    const eligible = new Set(ids.filter(() => random() < 0.65));
    const expected = legacyLeader(simulator);
    const eligibleExpected = legacyLeader(simulator, eligible);
    assert.equal(simulator.getLeader(), expected, `leader round ${round}`);
    const steps = simulator.steps;
    const time = simulator.time;
    if (eligibleExpected !== null) {
      assert.equal(simulator.waitForLeader({ nodeIds: [...eligible], timeoutMs: 0 }), eligibleExpected);
      assert.equal(simulator.steps, steps);
      assert.equal(simulator.time, time);
    }
  }
  simulator.running.clear();
  assert.equal(simulator.getLeader(), null);
  assert.throws(() => simulator.waitForLeader({ timeoutMs: 0 }), /No leader elected/u);

  const elected = new RaftSimulator({ clusterSize: 3, seed: 16, electionTimeoutMs: [20, 30], heartbeatIntervalMs: 5 });
  assert.equal(elected.waitForLeader({ timeoutMs: 1000 }), elected.getLeader());
});

test('PromQL range and top-k ordering reuse canonical keys with exact tie semantics', async () => {
  const random = randomSource(0xc16b);
  const labelValues = ['alpha', 'beta', 'é', 'e\u0301', '__proto__', '0', ''];
  const values = [NaN, Infinity, -Infinity, -0, 0, 1, -1, 2.5];
  for (let round = 0; round < 120; round += 1) {
    const count = 2 + Math.floor(random() * 35);
    const series = Array.from({ length: count }, (_unused, index) => {
      const labels = {
        __name__: 'metric',
        instance: labelValues[Math.floor(random() * labelValues.length)],
        shard: String(index % 7),
      };
      if (index % 11 === 0) Object.defineProperty(labels, '__proto__', {
        value: labelValues[index % labelValues.length], enumerable: true, configurable: true, writable: true,
      });
      return {
        labels,
        samples: [{ timestamp: 0, value: values[Math.floor(random() * values.length)] }],
      };
    });
    const snapshot = structuredClone(series);
    const executor = new PromQLExecutor({ options: {}, queryLatest: () => series });
    const samples = series.map((entry) => ({ labels: entry.labels, timestamp: 5000, value: entry.samples[0].value }));
    for (const operation of ['topk', 'bottomk']) {
      const result = await executor.executeInstant(`${operation}(5, metric)`, { time: 5000 });
      assert.deepEqual(result, legacyInstant(legacyTopk(samples, operation, 5), 5000), `${operation} round ${round}`);
    }

    const expectedSeries = new Map();
    for (const timestamp of [0, 1000, 2000]) {
      for (const sample of series) {
        const key = canonicalSeriesKey(sample.labels);
        const entry = expectedSeries.get(key) ?? { labels: { ...sample.labels }, samples: [] };
        entry.samples.push({ timestamp, value: sample.samples[0].value });
        expectedSeries.set(key, entry);
      }
    }
    const ranged = await executor.executeRange('metric', { start: 0, end: 2000, step: 1000 });
    assert.deepEqual(ranged.result, formatMatrix(expectedSeries, false), `range round ${round}`);
    assert.deepEqual(series, snapshot);
  }
  const scalar = await new PromQLExecutor({ options: {} }).executeRange('1', { start: 0, end: 1000, step: 500 });
  assert.equal(scalar.result.length, 1);
  assert.deepEqual(scalar.result[0].values, [[0, '1'], [0.5, '1'], [1, '1']]);
});

test('columnar row materialization preserves values, prototypes, duplicates, and scan projection', async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-cycle16-columns-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'rows.agc');
  const schema = [
    { name: 'id', type: 'int32' },
    { name: '__proto__', type: 'string' },
    { name: 'constructor', type: 'string' },
    { name: 'score', type: 'float64' },
    { name: 'active', type: 'bool' },
  ];
  const rows = Array.from({ length: 517 }, (_unused, index) => ({
    id: index,
    ['__proto__']: index % 13 === 0 ? null : `proto-${index}`,
    constructor: `ctor-${index % 5}`,
    score: index % 17 === 0 ? null : index * 0.25,
    active: index % 2 === 0,
  }));
  await writeColumnFile(path, schema, rows, { rowGroupSize: 64, pageSize: 17 });
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  const selected = ['__proto__', 'id', 'constructor', 'score', 'active'];
  for (let group = 0; group < reader.rowGroups.length; group += 1) {
    const expected = rows.slice(group * 64, group * 64 + 64).map((row) => (
      Object.fromEntries(selected.map((name) => [name, row[name] ?? null]))
    ));
    const actual = await reader.readRowGroup(group, selected);
    assert.deepEqual(actual, expected, `row group ${group}`);
    for (const row of actual) {
      assert.equal(Object.getPrototypeOf(row), Object.prototype);
      assert.equal(Object.hasOwn(row, '__proto__'), true);
      assert.equal(Object.hasOwn(row, 'constructor'), true);
    }
    const duplicated = await reader.readRowGroup(group, ['id', 'id', '__proto__']);
    assert.deepEqual(duplicated, expected.map((row) => ({ id: row.id, ['__proto__']: row.__proto__ })));
  }
  assert.deepEqual(await reader.readRowGroup(0, []), rows.slice(0, 64).map(() => ({})));
  const projected = await reader.scan({
    columns: selected,
    predicate: (row, index) => index % 3 === 0 && row.id >= 100,
    offset: 7,
    limit: 23,
  });
  const expectedProjection = rows.filter((row, index) => index % 3 === 0 && row.id >= 100)
    .slice(7, 30).map((row) => Object.fromEntries(selected.map((name) => [name, row[name] ?? null])));
  assert.deepEqual(projected, expectedProjection);
});

test('columnar encoders retain exact bytes and validation across large and randomized inputs', () => {
  const cases = [
    ['int32', [null, -2147483648, -1, -0, 0, 1, 2147483647, undefined, 17, 17]],
    ['float64', [null, NaN, Infinity, -Infinity, -0, 0, Math.PI, undefined, Math.PI]],
    ['string', [null, '', 'ascii', 'héllo 世界', '🚀'.repeat(20), undefined, 'ascii']],
    ['bool', [null, true, false, false, true, undefined, true]],
  ];
  for (const [type, values] of cases) {
    const actual = encodeColumn(values, type, 'dictionary');
    assert.deepEqual(actual, legacyDictionaryColumn(values, type), type);
    assert.deepEqual(decodeColumn(actual, type), values.map((value) => (
      type === 'int32' && value === -0 ? 0 : value ?? null
    )));
  }

  const random = randomSource(0xc16c);
  for (let round = 0; round < 100; round += 1) {
    const values = Array.from({ length: 1 + Math.floor(random() * 300) }, () => (
      Math.floor(random() * 0x100000000) - 0x80000000
    ));
    const input = values.values();
    const encoded = deltaEncode(input);
    assert.deepEqual(deltaDecode(encoded), values, `delta round ${round}`);
  }
  assert.throws(() => deltaEncode([null, 'invalid']), new TypeError('int32 values must be integers or null'));
  assert.throws(() => deltaEncode([1, null, 2]), new TypeError('delta encoding does not accept null values'));
  assert.throws(() => deltaEncode([undefined]), /does not accept null/u);

  const large = Array.from({ length: 300_000 }, (_unused, index) => index * 7 - 1_000_000);
  const encoded = encodeColumn(large, 'int32', 'dictionary');
  assert.deepEqual(decodeColumn(encoded, 'int32'), large);
});

test('Cycle 16 microbenchmarks measure leader scans, canonical sorting, row creation, and encoders', async (t) => {
  const ids = Array.from({ length: 256 }, (_unused, index) => `node-${index.toString().padStart(3, '0')}`);
  const simulator = new RaftSimulator({ nodeIds: ids, autoStart: false });
  for (const [index, id] of ids.entries()) {
    const node = simulator.nodes.get(id);
    node.role = LEADER;
    node.currentTerm = index % 17;
  }
  const sortingLeaderTimes = [];
  const scanningLeaderTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 250; run += 1) legacyLeader(simulator);
    sortingLeaderTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 250; run += 1) simulator.getLeader();
    scanningLeaderTimes.push(performance.now() - started);
  }

  const samples = Array.from({ length: 1200 }, (_unused, index) => ({
    labels: { __name__: 'metric', instance: `host-${index % 97}`, shard: `shard-${index}` },
    timestamp: 0,
    value: index % 23,
  }));
  const sortingTopkTimes = [];
  const cachedTopkTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 50; run += 1) legacyTopk(samples, 'topk', 10);
    sortingTopkTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 50; run += 1) cachedTopk(samples, 'topk', 10);
    cachedTopkTimes.push(performance.now() - started);
  }

  const matrix = new Map();
  for (const sample of samples) {
    const key = canonicalSeriesKey(sample.labels);
    matrix.set(key, { key, labels: sample.labels, samples: Array.from({ length: 8 }, (_unused, index) => ({ timestamp: index * 1000, value: sample.value })) });
  }
  const sortingMatrixTimes = [];
  const cachedMatrixTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 40; run += 1) formatMatrix(matrix, false);
    sortingMatrixTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 40; run += 1) formatMatrix(matrix, true);
    cachedMatrixTimes.push(performance.now() - started);
  }

  const columns = Array.from({ length: 8 }, (_unused, column) => `column-${column}`);
  const decoded = Object.fromEntries(columns.map((name, column) => [name,
    Array.from({ length: 6000 }, (_unused, row) => row * 8 + column),
  ]));
  const legacyRowTimes = [];
  const directRowTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 20; run += 1) legacyRows(columns, decoded, 6000);
    legacyRowTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 20; run += 1) directRows(columns, decoded, 6000);
    directRowTimes.push(performance.now() - started);
  }

  const dictionaryValues = Array.from({ length: 5000 }, (_unused, index) => `unique-${index}-世界`);
  const spreadDictionaryTimes = [];
  const iterativeDictionaryTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 20; run += 1) legacyDictionaryColumn(dictionaryValues, 'string');
    spreadDictionaryTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 20; run += 1) encodeColumn(dictionaryValues, 'string', 'dictionary');
    iterativeDictionaryTimes.push(performance.now() - started);
  }

  t.diagnostic(`250 leader selections over 256 nodes, sort / single pass: ${median(sortingLeaderTimes).toFixed(3)} / ${median(scanningLeaderTimes).toFixed(3)} ms`);
  t.diagnostic(`50 top-k sorts over 1,200 samples, recanonicalizing / cached keys: ${median(sortingTopkTimes).toFixed(3)} / ${median(cachedTopkTimes).toFixed(3)} ms`);
  t.diagnostic(`40 matrix formats over 1,200 series, recanonicalizing / cached keys: ${median(sortingMatrixTimes).toFixed(3)} / ${median(cachedMatrixTimes).toFixed(3)} ms`);
  t.diagnostic(`20 materializations of 6,000 eight-column rows, entry arrays / direct rows: ${median(legacyRowTimes).toFixed(3)} / ${median(directRowTimes).toFixed(3)} ms`);
  t.diagnostic(`20 dictionary encodes of 5,000 unique strings, spread / iterative chunks: ${median(spreadDictionaryTimes).toFixed(3)} / ${median(iterativeDictionaryTimes).toFixed(3)} ms`);
});
