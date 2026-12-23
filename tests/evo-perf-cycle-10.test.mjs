import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';

import ConsistentHashRing, { fnv1a32, murmur3_32 } from '../src/raft/consistent-hash.mjs';
import { detectStaleReads } from '../src/raft/linearizability.mjs';
import { stableStringify } from '../src/raft/simulator.mjs';
import { StreamingQuantileEstimator } from '../src/tsdb/analytics.mjs';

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

/** @param {(string | number)[]} nodes @param {number} replicas @param {(value: unknown) => number} [hashFunction] */
function legacyRing(nodes, replicas, hashFunction = murmur3_32) {
  const ring = new ConsistentHashRing([], { replicas, hashFunction });
  for (const node of nodes) ring.addNode(node, replicas);
  return ring;
}

/** @param {ConsistentHashRing} ring @param {unknown} key @param {number} replicationFactor */
function legacyPreferenceList(ring, key, replicationFactor) {
  if (ring._points.length === 0) return [];
  const target = Math.min(replicationFactor, ring._nodes.size);
  const result = [];
  const seen = new Set();
  for (let offset = 0; offset < ring._points.length && result.length < target; offset += 1) {
    const point = ring._points[(ring._startIndex(ring.hash(key)) + offset) % ring._points.length];
    if (seen.has(point.key)) continue;
    seen.add(point.key);
    result.push(point.nodeId);
  }
  return result;
}

/** @param {any} operation @param {number} index */
function referenceInvocation(operation, index) {
  return operation.invokeTime ?? operation.startTime ?? operation.start ?? operation.invocation ?? index * 2;
}

/** @param {any} operation @param {number} index */
function referenceCompletion(operation, index) {
  if (Object.hasOwn(operation, 'completeTime')) return operation.completeTime;
  if (Object.hasOwn(operation, 'endTime')) return operation.endTime;
  if (Object.hasOwn(operation, 'end')) return operation.end;
  if (Object.hasOwn(operation, 'completion')) return operation.completion;
  return index * 2 + 1;
}

/** @param {any[]} history */
function referenceNormalizedHistory(history) {
  const operations = [];
  for (let index = 0; index < history.length; index += 1) {
    const source = history[index];
    const invokeTime = referenceInvocation(source, index);
    const completeTime = referenceCompletion(source, index);
    if (completeTime === null || completeTime === undefined || source.ok === false) continue;
    const arg = source.arg !== undefined ? source.arg : source.value;
    const result = Object.hasOwn(source, 'result') ? source.result : source.output;
    operations.push({
      ...structuredClone(source),
      opId: source.opId ?? source.id ?? index + 1,
      type: source.type ?? source.op,
      arg: structuredClone(arg),
      result: structuredClone(result),
      invokeTime,
      completeTime,
      ok: source.ok ?? true,
    });
  }
  operations.sort((left, right) => left.invokeTime - right.invokeTime
    || left.completeTime - right.completeTime
    || stableStringify(left.opId).localeCompare(stableStringify(right.opId)));
  return operations;
}

/** @param {any} operation */
function referenceCasValue(operation) {
  if (Array.isArray(operation.arg)) return operation.arg[1];
  if (operation.arg !== null && typeof operation.arg === 'object') return operation.arg.value;
  return undefined;
}

/** @param {any} operation */
function referenceCompletedWrite(operation) {
  switch (operation.type) {
    case 'put': return { changed: true, value: structuredClone(operation.arg) };
    case 'delete': return { changed: operation.result === true, value: null };
    case 'cas': return { changed: operation.result === true, value: structuredClone(referenceCasValue(operation)) };
    default: return { changed: false };
  }
}

/** @param {any[]} history */
function referenceStaleReads(history) {
  const operations = referenceNormalizedHistory(history);
  const stale = [];
  for (const read of operations) {
    if (read.type !== 'get') continue;
    const priorWrites = operations.filter((operation) => operation.completeTime <= read.invokeTime
      && stableStringify(operation.key) === stableStringify(read.key)
      && referenceCompletedWrite(operation).changed);
    if (priorWrites.length === 0) continue;
    const latestTime = Math.max(...priorWrites.map((operation) => operation.completeTime));
    const writes = priorWrites.filter((operation) => operation.completeTime === latestTime);
    const expectedValues = [];
    for (const write of writes) {
      const value = referenceCompletedWrite(write).value;
      if (!expectedValues.some((expected) => isDeepStrictEqual(expected, value))) expectedValues.push(value);
    }
    if (!expectedValues.some((expected) => isDeepStrictEqual(expected, read.result))) {
      stale.push({
        read: structuredClone(read),
        writes: structuredClone(writes),
        expectedValues: structuredClone(expectedValues),
        actual: structuredClone(read.result),
      });
    }
  }
  return stale;
}

/** @param {{ compression: number, count: number, min: number, max: number, centroids: Array<{ mean: number, weight: number }>, buffer: number[] }} state */
function referenceCompress(state) {
  if (state.buffer.length === 0) return;
  const entries = [...state.centroids, ...state.buffer.map((mean) => ({ mean, weight: 1 }))]
    .sort((left, right) => left.mean - right.mean);
  state.buffer = [];
  const merged = [];
  let current = { ...entries[0] };
  let cumulativeWeight = 0;
  for (let index = 1; index < entries.length; index += 1) {
    const next = entries[index];
    const q = state.count === 0 ? 0 : cumulativeWeight / state.count;
    const maximumWeight = Math.max(1, 4 * state.count * q * (1 - q) / state.compression);
    if (current.mean === next.mean || current.weight + next.weight <= maximumWeight) {
      const weight = current.weight + next.weight;
      current.mean = (current.mean * current.weight + next.mean * next.weight) / weight;
      current.weight = weight;
    } else {
      merged.push(current);
      cumulativeWeight += current.weight;
      current = { ...next };
    }
  }
  merged.push(current);
  const maximumCentroids = state.compression * 2;
  while (merged.length > maximumCentroids) {
    let mergeIndex = 0;
    let smallestWeight = Number.POSITIVE_INFINITY;
    for (let index = 0; index < merged.length - 1; index += 1) {
      const combinedWeight = merged[index].weight + merged[index + 1].weight;
      if (combinedWeight < smallestWeight) {
        smallestWeight = combinedWeight;
        mergeIndex = index;
      }
    }
    const left = merged[mergeIndex];
    const right = merged[mergeIndex + 1];
    merged.splice(mergeIndex, 2, {
      mean: (left.mean * left.weight + right.mean * right.weight) / smallestWeight,
      weight: smallestWeight,
    });
  }
  state.centroids = merged;
}

/** @param {number} compression */
function referenceEstimator(compression) {
  return { compression, count: 0, min: Number.POSITIVE_INFINITY, max: Number.NEGATIVE_INFINITY, centroids: [], buffer: [] };
}

/** @param {ReturnType<typeof referenceEstimator>} state @param {number} value */
function referenceAdd(state, value) {
  state.buffer.push(value);
  state.count += 1;
  state.min = Math.min(state.min, value);
  state.max = Math.max(state.max, value);
  if (state.buffer.length >= state.compression) referenceCompress(state);
}

/** @param {ReturnType<typeof referenceEstimator>} state @param {number} q */
function referenceQuantile(state, q) {
  if (state.count === 0) return Number.NaN;
  referenceCompress(state);
  if (q === 0) return state.min;
  if (q === 1) return state.max;
  if (state.centroids.length === 1) return state.centroids[0].mean;
  const target = q * state.count;
  const positions = [];
  let cumulative = 0;
  for (const centroid of state.centroids) {
    positions.push(cumulative + centroid.weight / 2);
    cumulative += centroid.weight;
  }
  if (target <= positions[0]) {
    if (positions[0] === 0) return state.centroids[0].mean;
    return state.min + (target / positions[0]) * (state.centroids[0].mean - state.min);
  }
  if (target >= positions.at(-1)) {
    const last = state.centroids.at(-1);
    const remaining = state.count - positions.at(-1);
    if (remaining === 0) return last.mean;
    return last.mean + ((target - positions.at(-1)) / remaining) * (state.max - last.mean);
  }
  for (let index = 1; index < positions.length; index += 1) {
    if (target <= positions[index]) {
      const fraction = (target - positions[index - 1]) / (positions[index] - positions[index - 1]);
      const left = state.centroids[index - 1].mean;
      return left + fraction * (state.centroids[index].mean - left);
    }
  }
  return state.centroids.at(-1).mean;
}

/** @param {StreamingQuantileEstimator} actual @param {ReturnType<typeof referenceEstimator>} expected */
function assertEstimatorState(actual, expected) {
  assert.equal(actual.count, expected.count);
  assert.equal(actual.min, expected.min);
  assert.equal(actual.max, expected.max);
  assert.deepEqual(actual._centroids, expected.centroids);
  assert.deepEqual(actual._buffer, expected.buffer);
}

/** @param {number[]} values */
function median(values) {
  return values.sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

test('consistent-hash bulk construction and preference lookup match incremental ring semantics', () => {
  const nodes = ['node-a', 'node-b', 7, '7', -0, 0, 'node-c', 'node-a', 42, '🚀'];
  for (const hashFunction of [murmur3_32, fnv1a32, (value) => murmur3_32(value, 97)]) {
    for (const replicas of [1, 3, 17]) {
      const actual = new ConsistentHashRing(nodes, { replicas, hashFunction });
      const expected = legacyRing(nodes, replicas, hashFunction);
      assert.deepEqual(actual.nodes, expected.nodes);
      assert.deepEqual(actual.points, expected.points);
      for (let index = 0; index < 80; index += 1) {
        const key = { account: index, tags: [index % 3, `key-${index}`] };
        assert.equal(actual.getNode(key), expected.getNode(key));
        for (const factor of [1, 2, 5, actual.size, actual.size + 4]) {
          assert.deepEqual(actual.getPreferenceList(key, factor), legacyPreferenceList(expected, key, factor));
        }
      }
    }
  }

  let hashCalls = 0;
  const collisionRing = new ConsistentHashRing(['a', 'b', 'c'], {
    replicas: 8,
    hashFunction(value) {
      hashCalls += 1;
      return value === 'outside-ring' ? 0 : 100;
    },
  });
  const expectedPreference = legacyPreferenceList(collisionRing, 'outside-ring', 3);
  hashCalls = 0;
  assert.deepEqual(collisionRing.getPreferenceList('outside-ring', 3), expectedPreference);
  assert.equal(hashCalls, 1);
});

test('stale-read detection matches the complete rescan model across keys, ties, and operation types', () => {
  const tied = [
    { opId: 1, type: 'put', key: 'x', arg: { value: 1 }, result: { value: 1 }, invokeTime: 0, completeTime: 5 },
    { opId: 2, type: 'put', key: 'x', arg: { value: 1 }, result: { value: 1 }, invokeTime: 1, completeTime: 5 },
    { opId: 3, type: 'delete', key: 'x', result: true, invokeTime: 2, completeTime: 5 },
    { opId: 4, type: 'get', key: 'x', result: 'stale', invokeTime: 5, completeTime: 6 },
    { opId: 5, type: 'put', key: 'x', arg: 'ignored', result: 'ignored', invokeTime: 0, completeTime: 5, ok: false },
    { opId: 6, type: 'put', key: 'x', arg: 'pending', result: 'pending', invokeTime: 0, completeTime: null },
  ];
  const tiedResult = detectStaleReads(tied);
  assert.deepEqual(tiedResult, referenceStaleReads(tied));
  assert.equal(tiedResult.length, 1);
  assert.deepEqual(tiedResult[0].writes.map((write) => write.opId), [1, 2, 3]);
  assert.deepEqual(tiedResult[0].expectedValues, [{ value: 1 }, null]);

  const cyclicKey = { name: 'cycle' };
  cyclicKey.self = cyclicKey;
  const writeOnly = [{ opId: 7, type: 'put', key: cyclicKey, arg: 1, result: 1, invokeTime: 0, completeTime: 1 }];
  assert.deepEqual(detectStaleReads(writeOnly), referenceStaleReads(writeOnly));

  const random = randomSource(0xca10);
  const keys = ['a', 'b', { tenant: 1 }, ['tuple', 2], null];
  const values = [null, 0, -0, 1, 'value', { nested: [1, 2] }, ['x', { y: true }]];
  for (let round = 0; round < 100; round += 1) {
    const history = [];
    for (let index = 0; index < 45; index += 1) {
      const type = ['put', 'get', 'delete', 'cas'][Math.floor(random() * 4)];
      const invokeTime = Math.floor(random() * 100);
      const key = keys[Math.floor(random() * keys.length)];
      const value = values[Math.floor(random() * values.length)];
      const operation = {
        opId: index + 1,
        type,
        key,
        invokeTime,
        completeTime: random() < 0.08 ? null : invokeTime + Math.floor(random() * 15),
        ok: random() < 0.08 ? false : true,
      };
      if (type === 'put') {
        operation.arg = value;
        operation.result = value;
      } else if (type === 'delete') {
        operation.result = random() < 0.75;
      } else if (type === 'cas') {
        operation.arg = [values[Math.floor(random() * values.length)], value];
        operation.result = random() < 0.5;
      } else {
        operation.result = value;
      }
      history.push(operation);
    }
    for (let index = history.length - 1; index > 0; index -= 1) {
      const other = Math.floor(random() * (index + 1));
      [history[index], history[other]] = [history[other], history[index]];
    }
    const before = structuredClone(history);
    assert.deepEqual(detectStaleReads(history), referenceStaleReads(history), `round ${round}`);
    assert.deepEqual(history, before);
  }
});

test('streaming quantile sorted merges preserve every legacy centroid and quantile result', () => {
  const random = randomSource(0xca11);
  for (const compression of [1, 2, 3, 7, 20]) {
    const actual = new StreamingQuantileEstimator({ compression });
    const expected = referenceEstimator(compression);
    for (let index = 0; index < 350; index += 1) {
      const selector = random();
      const value = selector < 0.2 ? 0
        : selector < 0.35 ? Math.floor(random() * 5)
          : selector < 0.5 ? -0
            : random() * 2000 - 1000;
      if (index % 29 === 0) {
        const batch = [value, value + 0.25, value - 0.5];
        actual.addAll(batch);
        for (const item of batch) referenceAdd(expected, item);
      } else if (index % 31 === 0) {
        actual.observe(value);
        referenceAdd(expected, value);
      } else {
        actual.add(value);
        referenceAdd(expected, value);
      }
      assertEstimatorState(actual, expected);
      if (index % 11 === 0) {
        for (const q of [0, 0.01, 0.25, 0.5, 0.9, 0.99, 1]) {
          assert.deepEqual(actual.quantile(q), referenceQuantile(expected, q), `compression ${compression}, index ${index}, q ${q}`);
          assertEstimatorState(actual, expected);
        }
      }
      if (index % 47 === 0) {
        referenceCompress(expected);
        assert.equal(actual.size, expected.centroids.length);
        assertEstimatorState(actual, expected);
      }
    }
  }

  const reset = new StreamingQuantileEstimator(3);
  reset.addAll([3, 1, 2]);
  assert.equal(reset.quantile(0.5), 2);
  reset.reset();
  assert.ok(Number.isNaN(reset.quantile(0.5)));
  assert.equal(reset.size, 0);
});

test('Cycle 10 microbenchmark reports ring, stale-read, and quantile timings', async (t) => {
  const nodes = Array.from({ length: 160 }, (_, index) => `node-${index}`);
  const incrementalConstruction = [];
  const bulkConstruction = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    legacyRing(nodes, 24);
    incrementalConstruction.push(performance.now() - started);
    started = performance.now();
    new ConsistentHashRing(nodes, { replicas: 24 });
    bulkConstruction.push(performance.now() - started);
  }

  const ring = new ConsistentHashRing(nodes, { replicas: 24 });
  const repeatedPreference = [];
  const hoistedPreference = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let index = 0; index < 100; index += 1) legacyPreferenceList(ring, `key-${index}`, 12);
    repeatedPreference.push(performance.now() - started);
    started = performance.now();
    for (let index = 0; index < 100; index += 1) ring.getPreferenceList(`key-${index}`, 12);
    hoistedPreference.push(performance.now() - started);
  }

  const history = [];
  for (let index = 0; index < 400; index += 1) {
    history.push({ opId: `w${index}`, type: 'put', key: `key-${index % 40}`, arg: index, result: index, invokeTime: index * 2, completeTime: index * 2 + 1 });
    history.push({ opId: `r${index}`, type: 'get', key: `key-${index % 40}`, result: index - 1, invokeTime: 900 + index, completeTime: 1400 + index });
  }
  const rescanStaleReads = [];
  const indexedStaleReads = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    referenceStaleReads(history);
    rescanStaleReads.push(performance.now() - started);
    started = performance.now();
    detectStaleReads(history);
    indexedStaleReads.push(performance.now() - started);
  }

  const random = randomSource(0xca12);
  const values = Array.from({ length: 40_000 }, () => random() * 1000);
  const fullSortCompression = [];
  const sortedMergeCompression = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    const legacy = referenceEstimator(100);
    for (const value of values) referenceAdd(legacy, value);
    referenceQuantile(legacy, 0.5);
    fullSortCompression.push(performance.now() - started);
    started = performance.now();
    const estimator = new StreamingQuantileEstimator(100);
    estimator.addAll(values);
    estimator.quantile(0.5);
    sortedMergeCompression.push(performance.now() - started);
  }

  t.diagnostic(`160 nodes × 24 replicas, incremental / bulk construction: ${median(incrementalConstruction).toFixed(3)} / ${median(bulkConstruction).toFixed(3)} ms`);
  t.diagnostic(`100 preference lists over 3,840 points, repeated / hoisted lookup: ${median(repeatedPreference).toFixed(3)} / ${median(hoistedPreference).toFixed(3)} ms`);
  t.diagnostic(`800-operation stale-read history, full rescan / per-key index: ${median(rescanStaleReads).toFixed(3)} / ${median(indexedStaleReads).toFixed(3)} ms`);
  t.diagnostic(`40,000 quantile observations, full sorts / sorted merges: ${median(fullSortCompression).toFixed(3)} / ${median(sortedMergeCompression).toFixed(3)} ms`);
});
