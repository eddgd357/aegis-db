import test from 'node:test';
import assert from 'node:assert/strict';

import RaftSimulator, { Mulberry32 } from '../src/raft/simulator.mjs';
import {
  checkLinearizability,
  checkStrictSerializability,
  counterSpec,
  detectStaleReads,
  historyToASCII,
  historyToSVG,
  isLinearizable,
  kvRegisterSpec,
  visualizeHistory,
} from '../src/raft/linearizability.mjs';

/** @param {number} opId @param {string} type @param {number} invokeTime @param {number | null} completeTime @param {unknown} result @param {unknown} [arg] @param {unknown} [key] */
function operation(opId, type, invokeTime, completeTime, result, arg, key = 'x') {
  return { opId, clientId: `client-${opId}`, type, key, arg, invokeTime, completeTime, result, ok: true };
}

/** @param {unknown[]} history @param {(string | number)[]} order */
function assertWitnessPrecedence(history, order) {
  const completed = history.filter((entry) => entry.completeTime !== null && entry.ok !== false);
  assert.deepEqual([...order].sort((a, b) => String(a).localeCompare(String(b))),
    completed.map((entry) => entry.opId).sort((a, b) => String(a).localeCompare(String(b))));
  const positions = new Map(order.map((opId, index) => [opId, index]));
  for (const first of completed) {
    for (const second of completed) {
      if (first.completeTime <= second.invokeTime) {
        assert.ok(positions.get(first.opId) < positions.get(second.opId),
          `${first.opId} must precede ${second.opId} in the witness`);
      }
    }
  }
}

test('overlapping reads and writes have a valid real-time linearization', () => {
  const history = [
    operation(1, 'put', 0, 10, 1, 1),
    operation(2, 'get', 1, 2, null),
    operation(3, 'get', 4, 5, 1),
    operation(4, 'put', 6, 8, 2, 2),
    operation(5, 'get', 9, 11, 2),
  ];
  const result = checkLinearizability(history);
  assert.equal(result.linearizable, true);
  assertWitnessPrecedence(history, result.linearizationOrder);
  assert.equal(isLinearizable(history, { spec: kvRegisterSpec }), true);
});

test('CAS chains, failed CAS, deletion, and missing-key reads are linearizable', () => {
  const history = [
    operation(1, 'put', 0, 1, 0, 0),
    operation(2, 'cas', 2, 8, true, { expected: 0, value: 1 }),
    operation(3, 'cas', 3, 4, true, [1, 2]),
    operation(4, 'cas', 5, 6, false, { expected: 7, value: 9 }),
    operation(5, 'get', 9, 10, 2),
    operation(6, 'delete', 11, 12, true),
    operation(7, 'delete', 13, 14, false),
    operation(8, 'get', 15, 16, null),
  ];
  const result = checkLinearizability(history);
  assert.equal(result.linearizable, true);
  assertWitnessPrecedence(history, result.linearizationOrder);
});

test('a stale read after a completed write is non-linearizable', () => {
  const history = [
    operation(1, 'put', 0, 2, 'committed', 'committed'),
    operation(2, 'get', 3, 4, null),
  ];
  const result = checkLinearizability(history);
  assert.equal(result.linearizable, false);
  assert.equal(result.counterexample.length, 2);
  assert.match(result.reason, /No legal sequential ordering/);
});

test('split-brain write reordering cannot overwrite real-time precedence', () => {
  const history = [
    operation(1, 'put', 0, 2, 'old-leader', 'old-leader'),
    operation(2, 'put', 3, 5, 'new-leader', 'new-leader'),
    operation(3, 'get', 6, 7, 'old-leader'),
  ];
  assert.equal(checkLinearizability(history).linearizable, false);
});

test('a phantom CAS success cannot occur against the wrong predecessor value', () => {
  const history = [
    operation(1, 'put', 0, 1, 1, 1),
    operation(2, 'cas', 2, 3, true, { expected: 0, value: 2 }),
  ];
  const result = checkLinearizability(history);
  assert.equal(result.linearizable, false);
  assert.equal(result.counterexample.at(-1).opId, 2);
});

test('counterSpec orders concurrent increments and subsequent reads', () => {
  const history = [
    operation(1, 'increment', 0, 10, 1, 1, undefined),
    operation(2, 'inc', 1, 2, 2, 1, undefined),
    operation(3, 'add', 11, 12, 5, 3, undefined),
    operation(4, 'read', 13, 14, 5, undefined, undefined),
    operation(5, 'get', 15, 16, 5, undefined, undefined),
  ];
  const result = checkLinearizability(history, counterSpec);
  assert.equal(result.linearizable, true);
  assertWitnessPrecedence(history, result.linearizationOrder);
  history[3].result = 4;
  assert.equal(checkLinearizability(history, { spec: 'counter' }).linearizable, false);
});

test('arbitrary sequential specifications support custom state and transitions', () => {
  const setSpec = {
    initialState: () => new Set(),
    apply(state, entry) {
      switch (entry.type) {
        case 'add': {
          const added = !state.has(entry.arg);
          state.add(entry.arg);
          return { state, result: added };
        }
        case 'contains':
          return { state, result: state.has(entry.arg) };
        default:
          return { state, valid: false };
      }
    },
  };
  const history = [
    operation(1, 'add', 0, 5, true, 'a', undefined),
    operation(2, 'contains', 1, 2, false, 'a', undefined),
    operation(3, 'contains', 6, 7, true, 'a', undefined),
    operation(4, 'add', 8, 9, false, 'a', undefined),
  ];
  const result = checkLinearizability(history, setSpec, { maxSteps: 1000 });
  assert.equal(result.linearizable, true);
  assertWitnessPrecedence(history, result.linearizationOrder);
  history[2].result = false;
  assert.equal(checkLinearizability(history, setSpec).linearizable, false);
});

test('independent keys are searched separately and merged without violating precedence', () => {
  const history = [];
  let opId = 1;
  for (let keyIndex = 0; keyIndex < 20; keyIndex += 1) {
    const key = `key-${keyIndex}`;
    history.push(operation(opId++, 'put', 0, 1, 0, 0, key));
    history.push(operation(opId++, 'put', 2, 10, 1, 1, key));
    history.push(operation(opId++, 'get', 3, 4, 0, undefined, key));
    history.push(operation(opId++, 'get', 11, 12, 1, undefined, key));
  }
  const result = checkLinearizability(history, { maxSteps: 250 });
  assert.equal(result.linearizable, true);
  assert.equal(result.linearizationOrder.length, 80);
  assertWitnessPrecedence(history, result.linearizationOrder);
});

test('memoized search honors expansion budgets and reports an inconclusive counterexample', () => {
  const history = [
    operation(1, 'put', 0, 20, 1, 1),
    operation(2, 'put', 1, 21, 2, 2),
    operation(3, 'get', 2, 3, 1),
    operation(4, 'get', 4, 5, 2),
    operation(5, 'get', 22, 23, 1),
  ];
  const limited = checkLinearizability(history, { maxSteps: 1 });
  assert.equal(limited.linearizable, false);
  assert.match(limited.reason, /budget exhausted after 1/);
  assert.ok(limited.counterexample.length > 0);
  assert.equal(checkLinearizability(history, { maxSteps: 1000 }).linearizable, false);
});

test('incomplete and rejected records do not constrain the successful history', () => {
  const history = [
    operation(1, 'put', 0, 1, 1, 1),
    { ...operation(2, 'get', 2, 3, null), ok: false, result: { error: 'NOT_LEADER' } },
    operation(3, 'get', 2, null, null),
    operation(4, 'get', 4, 5, 1),
  ];
  const result = checkLinearizability(history);
  assert.equal(result.linearizable, true);
  assert.deepEqual(result.linearizationOrder, [1, 4]);
});

test('strict serializability helper detects mandatory-order stale reads', () => {
  const fresh = [
    operation(1, 'put', 0, 1, 1, 1),
    operation(2, 'get', 2, 3, 1),
  ];
  const freshResult = checkStrictSerializability(fresh);
  assert.equal(freshResult.strictSerializable, true);
  assert.equal(freshResult.ok, true);
  assert.deepEqual(freshResult.staleReads, []);

  const stale = [
    operation(1, 'put', 0, 1, 1, 1),
    operation(2, 'put', 2, 3, 2, 2),
    operation(3, 'get', 4, 5, 1),
  ];
  const witnesses = detectStaleReads(stale);
  assert.equal(witnesses.length, 1);
  assert.equal(witnesses[0].read.opId, 3);
  assert.deepEqual(witnesses[0].expectedValues, [2]);
  const result = checkStrictSerializability(stale);
  assert.equal(result.strictSerializable, false);
  assert.equal(result.linearizable, false);
  assert.equal(result.staleReads.length, 1);
});

test('ASCII and SVG timelines show intervals, pending operations, and escaped labels', () => {
  const history = [
    operation(1, 'put', 0, 5, '<ok>', '<ok>', '<x&>'),
    { ...operation(2, 'get', 2, null, null, undefined, 'y') },
    { ...operation(3, 'get', 6, 7, { error: 'NOT_LEADER' }, undefined, 'y'), ok: false },
  ];
  const ascii = historyToASCII(history, { width: 80 });
  assert.match(ascii, /Time 0 \.\. 7/);
  assert.match(ascii, /pending/);
  assert.match(ascii, /rejected/);
  assert.equal(visualizeHistory(history, { format: 'ascii', width: 80 }), ascii);

  const svg = historyToSVG(history);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /&lt;x&amp;&gt;/);
  assert.match(svg, /&lt;ok&gt;/);
  assert.doesNotMatch(svg, /<x&>/);
  assert.match(svg, /data-op-id="1"/);
  assert.equal(visualizeHistory(history, { format: 'svg' }), svg);
  assert.equal(historyToASCII([]), '(empty history)');
  assert.match(historyToSVG([]), /empty history/);
});

/** @param {RaftSimulator} simulator @param {number} commitIndex */
function waitForAllApplied(simulator, commitIndex) {
  const deadline = simulator.time + 10000;
  while (true) {
    const converged = simulator.nodeIds.every((id) => {
      const node = simulator.nodes.get(id);
      return simulator.running.has(id) && node.lastApplied >= commitIndex;
    });
    if (converged) return;
    assert.ok(simulator.queue.nextTime !== null && simulator.time < deadline,
      `cluster did not apply ${commitIndex} by virtual time ${deadline}`);
    simulator.step();
  }
}

/** @param {Mulberry32} random @param {(string | number)[]} nodeIds */
function randomPartition(random, nodeIds) {
  const shuffled = [...nodeIds];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const other = random.int(index + 1);
    [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
  }
  const cut = random.range(1, Math.floor(shuffled.length / 2));
  return { groupA: shuffled.slice(0, cut), groupB: shuffled.slice(cut) };
}

/**
 * Run one deterministic campaign. The initial leader is killed immediately
 * after a targeted proposal, while later faults overlap concurrent clients.
 * @param {number} seed
 */
function runCampaignSeed(seed) {
  const random = new Mulberry32(seed * 0x9e3779b1);
  const clusterSize = seed % 2 === 0 ? 5 : 3;
  const simulator = new RaftSimulator({
    seed: seed * 7919 + clusterSize,
    clusterSize,
    minLatencyMs: 1,
    maxLatencyMs: random.range(5, 14),
    dropRate: 0.05 + random.next() * 0.1,
    duplicateRate: 0.08 + random.next() * 0.12,
    reorderProbability: 0.35 + random.next() * 0.55,
    electionTimeoutMs: [45, 90],
    heartbeatIntervalMs: 12,
    snapshotThreshold: 4,
    maxEntriesPerAppend: 2,
    maxInflightAppends: 4,
  });
  const initialLeader = simulator.waitForLeader({ timeoutMs: 3000 });
  const types = ['put', 'get', 'cas', 'delete'];
  for (let index = 0; index < 18; index += 1) {
    const type = types[(index + seed) % types.length];
    let arg;
    if (type === 'put') arg = random.range(0, 4);
    if (type === 'cas') arg = { expected: random.chance(0.25) ? null : random.range(0, 4), value: random.range(0, 4) };
    simulator.submit({
      clientId: `client-${index % 4}`,
      type,
      key: `key-${index % 3}`,
      arg,
      atTime: 120 + index * 65 + random.range(0, 20),
    });
  }

  simulator.submit({ clientId: 'leader-killer', type: 'put', key: 'leader-kill', arg: seed, nodeId: initialLeader.id, atTime: 295 });
  simulator.schedule(296, 'fault', { action: 'crash', nodeId: initialLeader.id });
  simulator.schedule(450, 'fault', { action: 'restart', nodeId: initialLeader.id });

  const firstPartition = randomPartition(random, simulator.nodeIds);
  simulator.schedule(520, 'fault', { action: 'partition', ...firstPartition });
  simulator.schedule(680, 'fault', { action: 'healAll' });
  const crashedNode = random.pick(simulator.nodeIds);
  simulator.schedule(700, 'fault', { action: 'crash', nodeId: crashedNode });
  simulator.schedule(850, 'fault', { action: 'restart', nodeId: crashedNode });

  const directedLinks = [];
  for (let index = 0; index < clusterSize; index += 1) {
    const from = random.pick(simulator.nodeIds);
    const to = random.pick(simulator.nodeIds.filter((id) => id !== from));
    directedLinks.push([from, to]);
    simulator.schedule(790, 'fault', { action: 'dropLink', from, to });
  }
  simulator.schedule(950, 'fault', { action: 'healAll' });

  const secondPartition = randomPartition(random, simulator.nodeIds);
  simulator.schedule(1040, 'fault', { action: 'partition', ...secondPartition });
  const lateCrash = random.pick(simulator.nodeIds);
  simulator.schedule(1100, 'fault', { action: 'crash', nodeId: lateCrash });
  simulator.schedule(1260, 'fault', { action: 'restart', nodeId: lateCrash });
  simulator.schedule(1240, 'fault', { action: 'healAll' });
  simulator.schedule(1400, 'fault', { action: 'healAll' });
  simulator.runUntil(1500, { maxEvents: 250000 });

  const safety = simulator.verifySafety();
  simulator.healAll();
  for (const id of simulator.nodeIds) {
    if (!simulator.running.has(id)) simulator.restartNode(id);
  }
  simulator.network.configure({
    minLatencyMs: 1,
    maxLatencyMs: 2,
    dropRate: 0,
    duplicateRate: 0,
    reorderProbability: 0,
  });
  simulator.runFor(150);
  const leader = simulator.waitForLeader({ timeoutMs: 5000 });
  const finalOp = simulator.propose(leader.id, {
    clientId: 'convergence-client', type: 'put', key: 'converged', arg: seed,
  });
  const committed = simulator.waitForCommit(finalOp, { timeoutMs: 8000 });
  assert.equal(committed.ok, true, `seed ${seed}: final proposal failed`);
  const finalIndex = simulator.nodes.get(leader.id).commitIndex;
  waitForAllApplied(simulator, finalIndex);
  simulator.runFor(150);

  const expected = simulator.stateMachines.get(leader.id).getState();
  for (const id of simulator.nodeIds) {
    assert.deepEqual(simulator.stateMachines.get(id).getState(), expected,
      `seed ${seed}: node ${id} did not converge`);
    assert.equal(simulator.stateMachines.get(id).get('converged'), seed,
      `seed ${seed}: node ${id} missed the final write`);
  }
  simulator.verifySafety();
  const historyResult = checkLinearizability(simulator.history, { maxSteps: 250000 });
  assert.equal(historyResult.linearizable, true,
    `seed ${seed}: ${historyResult.linearizable ? '' : historyResult.reason}`);
  if (historyResult.linearizable) assertWitnessPrecedence(simulator.history.filter((entry) => entry.completeTime !== null && entry.ok), historyResult.linearizationOrder);

  return {
    simulator,
    safety,
    clusterSize,
    directedLinks,
    historyResult,
  };
}

test('50-seed Raft chaos campaign preserves safety, convergence, and linearizability', { timeout: 120000 }, () => {
  const coverage = {
    seeds3: 0,
    seeds5: 0,
    symmetricPartitions: 0,
    asymmetricPartitions: 0,
    crashes: 0,
    restarts: 0,
    drops: 0,
    duplicates: 0,
    reordered: 0,
    compactions: 0,
    snapshotInstalls: 0,
    leaderKills: 0,
    operations: { put: 0, get: 0, cas: 0, delete: 0 },
  };
  for (let seed = 1; seed <= 50; seed += 1) {
    const report = runCampaignSeed(seed);
    const { simulator, safety } = report;
    assert.deepEqual(safety, {
      ok: true,
      electionSafety: true,
      logMatching: true,
      stateMachineSafety: true,
      leaderCompleteness: true,
    }, `seed ${seed}: Raft safety invariants`);
    if (report.clusterSize === 3) coverage.seeds3 += 1;
    else coverage.seeds5 += 1;
    coverage.symmetricPartitions += 2;
    coverage.asymmetricPartitions += report.directedLinks.length;
    for (const entry of simulator.trace) {
      if (entry.kind === 'crash') coverage.crashes += 1;
      if (entry.kind === 'restart') coverage.restarts += 1;
      if (entry.kind === 'compact') coverage.compactions += 1;
      if (entry.kind === 'snapshot_apply') coverage.snapshotInstalls += 1;
      if (entry.kind === 'crash' && entry.nodeId && simulator.trace.some((candidate) => candidate.kind === 'client_propose'
        && candidate.nodeId === entry.nodeId && candidate.time === 295)) coverage.leaderKills += 1;
    }
    coverage.drops += simulator.network.stats.dropped;
    coverage.duplicates += simulator.network.stats.duplicated;
    coverage.reordered += simulator.network.stats.reordered;
    for (const entry of simulator.history) {
      if (entry.ok) coverage.operations[entry.type] += 1;
    }
  }

  assert.equal(coverage.seeds3, 25);
  assert.equal(coverage.seeds5, 25);
  assert.ok(coverage.symmetricPartitions >= 100);
  assert.ok(coverage.asymmetricPartitions >= 150);
  assert.ok(coverage.crashes >= 150);
  assert.ok(coverage.restarts >= 150);
  assert.ok(coverage.drops > 0);
  assert.ok(coverage.duplicates > 0);
  assert.ok(coverage.reordered > 0);
  assert.ok(coverage.compactions > 0);
  assert.ok(coverage.snapshotInstalls > 0);
  assert.ok(coverage.leaderKills >= 50);
  for (const type of ['put', 'get', 'cas', 'delete']) assert.ok(coverage.operations[type] > 0, `${type} was not exercised`);
});
