import test from 'node:test';
import assert from 'node:assert/strict';

import RaftSimulator, {
  EventQueue,
  FaultInjectingNetwork,
  KVStateMachine,
  MinHeap,
  Mulberry32,
  SafetyViolationError,
  checkLinearizability,
} from '../src/raft/simulator.mjs';
import { LEADER } from '../src/raft/raft.mjs';

const FAST = {
  minLatencyMs: 1,
  maxLatencyMs: 3,
  electionTimeoutMs: [40, 80],
  heartbeatIntervalMs: 10,
};

function makeCluster(clusterSize = 3, options = {}) {
  return new RaftSimulator({ seed: 12345, clusterSize, ...FAST, ...options });
}

function put(simulator, key, value, nodeId = simulator.getLeader()?.id) {
  assert.ok(nodeId, 'a leader is required for a proposal');
  const opId = simulator.propose(nodeId, { clientId: 'test-client', type: 'put', key, arg: value });
  const result = simulator.waitForCommit(opId, 3000);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

function waitForClusterCommit(simulator, commitIndex, nodeIds = simulator.nodeIds, timeoutMs = 4000) {
  const deadline = simulator.time + timeoutMs;
  while (true) {
    const caughtUp = nodeIds.every((id) => {
      const node = simulator.nodes.get(id);
      return simulator.running.has(id) && node.commitIndex >= commitIndex && node.lastApplied >= commitIndex;
    });
    if (caughtUp) return;
    assert.ok(simulator.time < deadline, `cluster did not apply index ${commitIndex} by ${deadline}`);
    simulator.step();
  }
}

test('Mulberry32, MinHeap, and EventQueue reproduce stable ordering', () => {
  const first = new Mulberry32(12345);
  const second = new Mulberry32(12345);
  const sequence = Array.from({ length: 20 }, () => first.nextUint32());
  assert.deepEqual(sequence, Array.from({ length: 20 }, () => second.nextUint32()));
  const clone = first.clone();
  assert.equal(first.next(), clone.next());
  assert.ok(sequence.every((value) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff));

  const heap = new MinHeap((a, b) => a - b);
  for (const value of [9, 2, 7, 1, 2]) heap.push(value);
  assert.deepEqual(Array.from({ length: 5 }, () => heap.pop()), [1, 2, 2, 7, 9]);
  assert.equal(heap.pop(), undefined);

  const queue = new EventQueue();
  queue.schedule(10, 'later', { order: 'first-at-10' });
  queue.schedule(5, 'first');
  queue.schedule(10, 'later', { order: 'second-at-10' });
  assert.equal(queue.nextTime, 5);
  assert.deepEqual([queue.pop(), queue.pop(), queue.pop()].map((event) => [event.time, event.sequence, event.type]), [
    [5, 2, 'first'], [10, 1, 'later'], [10, 3, 'later'],
  ]);
});

test('fault-injecting network supports directional links, partitions, loss, and duplication', () => {
  const deliveries = [];
  const network = new FaultInjectingNetwork({
    seed: 7,
    nodeIds: ['A', 'B', 'C'],
    minLatencyMs: 2,
    maxLatencyMs: 2,
    schedule: (message, delay) => deliveries.push({ message, delay }),
  });
  network.dropLink('A', 'B');
  assert.equal(network.allows('A', 'B'), false);
  assert.equal(network.allows('B', 'A'), true);
  assert.equal(network.send({ from: 'A', to: 'B', type: 'AppendEntries', payload: {} }), 0);
  assert.equal(network.send({ from: 'B', to: 'A', type: 'AppendEntries', payload: {} }), 1);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].delay, 2);
  assert.equal(network.stats.blocked, 1);

  network.partition(['A'], ['B', 'C']);
  assert.equal(network.allows('C', 'A'), false);
  assert.equal(network.allows('B', 'C'), true);
  network.isolate('B');
  assert.equal(network.allows('B', 'C'), false);
  network.healAll();
  assert.equal(network.allows('A', 'B'), true);
  assert.equal(network.allows('C', 'A'), true);

  network.configure({ dropRate: 1 });
  assert.equal(network.send({ from: 'A', to: 'B', type: 'x', payload: {} }), 0);
  network.configure({ dropRate: 0, duplicateRate: 1, reorderProbability: 1, maxLatencyMs: 5 });
  assert.equal(network.send({ from: 'A', to: 'B', type: 'x', payload: {} }), 2);
  assert.equal(network.stats.duplicated, 1);
  assert.equal(network.stats.reordered, 2);
  assert.throws(() => network.configure({ dropRate: 1.1 }), RangeError);
});

test('deterministic KV supports put/get/cas/delete, snapshots, and linearizability checking', () => {
  const kv = new KVStateMachine();
  assert.deepEqual(kv.apply({ opId: 1, type: 'put', key: 'x', arg: 1 }), { ok: true, result: 1 });
  assert.deepEqual(kv.apply({ opId: 2, type: 'get', key: 'x' }), { ok: true, result: 1 });
  assert.deepEqual(kv.apply({ opId: 3, type: 'cas', key: 'x', arg: { expected: 0, value: 2 } }), { ok: true, result: false });
  assert.deepEqual(kv.apply({ opId: 4, type: 'cas', key: 'x', arg: { expected: 1, value: 2 } }), { ok: true, result: true });
  assert.deepEqual(kv.apply({ opId: 1, type: 'put', key: 'x', arg: 100 }), { ok: true, result: 1 });
  assert.equal(kv.get('x'), 2);

  const restored = new KVStateMachine({ snapshot: kv.snapshot() });
  assert.deepEqual(restored.getState(), { x: 2 });
  assert.deepEqual(restored.apply({ opId: 4, type: 'cas', key: 'x', arg: { expected: 1, value: 9 } }), { ok: true, result: true });
  assert.equal(restored.get('x'), 2);
  assert.deepEqual(restored.apply({ opId: 5, type: 'delete', key: 'x' }), { ok: true, result: true });
  assert.equal(restored.get('x'), null);

  const history = [
    { opId: 1, clientId: 'a', type: 'put', key: 'x', arg: 1, invokeTime: 0, completeTime: 2, result: 1, ok: true },
    { opId: 2, clientId: 'b', type: 'get', key: 'x', arg: undefined, invokeTime: 3, completeTime: 4, result: 1, ok: true },
  ];
  assert.deepEqual(checkLinearizability(history), { ok: true, linearization: [1, 2] });
  history[1].result = 2;
  assert.equal(checkLinearizability(history).ok, false);
});

test('seed 12345 produces byte-identical traces and final states', () => {
  function run(seed) {
    const simulator = makeCluster(5, {
      seed,
      dropRate: 0.1,
      duplicateRate: 0.15,
      reorderProbability: 0.5,
      electionTimeoutMs: [50, 100],
      heartbeatIntervalMs: 15,
    });
    for (let index = 0; index < 12; index += 1) {
      simulator.submit({ clientId: `client-${index % 3}`, type: 'put', key: `k${index}`, arg: index, atTime: 100 + index * 35 });
    }
    simulator.schedule(250, 'fault', { action: 'crash', nodeId: 'n2' });
    simulator.schedule(400, 'fault', { action: 'restart', nodeId: 'n2' });
    simulator.schedule(500, 'fault', { action: 'partition', groupA: ['n1', 'n2'], groupB: ['n3', 'n4', 'n5'] });
    simulator.schedule(650, 'fault', { action: 'healAll' });
    simulator.runUntil(900);
    return simulator;
  }

  const first = run(12345);
  const second = run(12345);
  assert.equal(first.formatTrace(), second.formatTrace());
  assert.equal(first.exportState(), second.exportState());
  assert.deepEqual(first.getState(), second.getState());
  assert.notEqual(first.formatTrace(), run(54321).formatTrace());
  assert.ok(first.formatTrace(10).split('\n').length <= 10);
  assert.equal(first.formatTrace(0), '');
});

for (const size of [3, 5]) {
  test(`clean ${size}-node cluster converges to a stable leader and replicates commits`, () => {
    const simulator = makeCluster(size, { seed: 100 + size });
    const leader = simulator.waitForLeader();
    const term = leader.currentTerm;
    const operation = put(simulator, 'answer', 42, leader.id);
    waitForClusterCommit(simulator, simulator.nodes.get(leader.id).commitIndex);
    simulator.runFor(250);

    assert.equal(simulator.getLeader().id, leader.id);
    assert.equal(simulator.getLeader().currentTerm, term);
    assert.equal(operation.result, 42);
    for (const node of simulator.nodes.values()) {
      assert.equal(node.currentTerm, term);
      assert.equal(node.leaderId, leader.id);
      assert.equal(node.getEntry(1).type, 'NOOP');
      assert.deepEqual(simulator.stateMachines.get(node.id).getState(), { answer: 42 });
    }
    assert.deepEqual(simulator.verifySafety(), {
      ok: true,
      electionSafety: true,
      logMatching: true,
      stateMachineSafety: true,
      leaderCompleteness: true,
    });
  });
}

test('majority commits while an old leader in the minority cannot commit stale writes', () => {
  const simulator = makeCluster(5, { seed: 88 });
  const oldLeader = simulator.waitForLeader();
  put(simulator, 'before', 'committed', oldLeader.id);
  waitForClusterCommit(simulator, oldLeader.commitIndex);

  const otherNodes = simulator.nodeIds.filter((id) => id !== oldLeader.id);
  const minority = [oldLeader.id, otherNodes[0]];
  const majority = otherNodes.slice(1);
  simulator.partition(minority, majority);
  const oldCommit = oldLeader.commitIndex;
  const staleOp = simulator.propose(oldLeader.id, { type: 'put', key: 'winner', arg: 'stale' });
  simulator.runFor(150);
  assert.equal(oldLeader.commitIndex, oldCommit);
  assert.equal(oldLeader.role, LEADER);
  assert.equal(oldLeader.log.at(-1).command.arg, 'stale');
  assert.equal(simulator.history.find((entry) => entry.opId === staleOp).completeTime, null);

  const newLeader = simulator.waitForLeader({ nodeIds: majority, timeoutMs: 2000 });
  assert.notEqual(newLeader.id, oldLeader.id);
  assert.ok(newLeader.currentTerm > oldLeader.currentTerm);
  put(simulator, 'winner', 'majority', newLeader.id);
  const majorityCommit = newLeader.commitIndex;
  waitForClusterCommit(simulator, majorityCommit, majority);
  for (const id of minority) assert.ok(simulator.nodes.get(id).commitIndex < majorityCommit);
  assert.equal(simulator.history.find((entry) => entry.opId === staleOp).completeTime, null);

  simulator.healAll();
  waitForClusterCommit(simulator, majorityCommit, simulator.nodeIds, 5000);
  simulator.runFor(100);
  for (const id of simulator.nodeIds) {
    assert.equal(simulator.stateMachines.get(id).get('winner'), 'majority');
    assert.equal(simulator.stateMachines.get(id).get('before'), 'committed');
  }
  assert.notEqual(simulator.nodes.get(oldLeader.id).role, LEADER);
  simulator.verifySafety();
});

test('asymmetric one-way partition still delivers allowed traffic and healing converges', () => {
  const simulator = makeCluster(3, { seed: 991 });
  const leader = simulator.waitForLeader();
  const [follower] = simulator.nodeIds.filter((id) => id !== leader.id);
  simulator.dropLink(follower, leader.id);
  assert.equal(simulator.network.allows(leader.id, follower), true);
  assert.equal(simulator.network.allows(follower, leader.id), false);

  put(simulator, 'directional', 'delivered', leader.id);
  const committedIndex = leader.commitIndex;
  simulator.runFor(100);
  assert.equal(simulator.nodes.get(follower).commitIndex, 0);
  assert.ok(simulator.network.stats.blocked > 0);

  simulator.healAll();
  waitForClusterCommit(simulator, committedIndex);
  simulator.runFor(200);
  for (const id of simulator.nodeIds) {
    assert.equal(simulator.stateMachines.get(id).get('directional'), 'delivered');
  }
  simulator.verifySafety();
});

test('crash/restart preserves persistent entries and a compacted leader catches up a long-down follower', () => {
  const simulator = makeCluster(3, { seed: 5150 });
  const leader = simulator.waitForLeader();
  put(simulator, 'k0', 0, leader.id);
  waitForClusterCommit(simulator, leader.commitIndex);
  const followerId = simulator.nodeIds.find((id) => id !== leader.id);
  const persistedBefore = structuredClone(simulator.persistedStates.get(followerId));

  assert.equal(simulator.crashNode(followerId), true);
  assert.equal(simulator.running.has(followerId), false);
  assert.equal(simulator.nodes.has(followerId), false);
  assert.equal(simulator.stateMachines.has(followerId), false);
  assert.deepEqual(simulator.persistedStates.get(followerId), persistedBefore);
  assert.equal(simulator.crashNode(followerId), false);

  for (let index = 1; index <= 20; index += 1) put(simulator, `k${index}`, index, leader.id);
  const compacted = simulator.compactLog(leader.id, leader.commitIndex);
  assert.ok(compacted.lastIncludedIndex >= 21);
  assert.equal(simulator.nodes.get(leader.id).log.length, 0);

  assert.equal(simulator.restartNode(followerId), true);
  assert.deepEqual(simulator.nodes.get(followerId).persistedState, persistedBefore);
  assert.equal(simulator.restartNode(followerId), false);
  const deadline = simulator.time + 5000;
  while ((simulator.nodes.get(followerId).snapshot.lastIncludedIndex < compacted.lastIncludedIndex
    || simulator.nodes.get(followerId).commitIndex < leader.commitIndex) && simulator.time < deadline) {
    simulator.step();
  }
  assert.ok(simulator.nodes.get(followerId).snapshot.lastIncludedIndex >= compacted.lastIncludedIndex);
  waitForClusterCommit(simulator, leader.commitIndex);
  assert.deepEqual(simulator.stateMachines.get(followerId).getState(), simulator.stateMachines.get(leader.id).getState());
  assert.equal(Object.keys(simulator.stateMachines.get(followerId).getState()).length, 21);
  simulator.verifySafety();
});

test('20% loss, 15% duplication, and reordering preserve all four safety invariants', () => {
  const simulator = makeCluster(5, {
    seed: 2024,
    dropRate: 0.2,
    duplicateRate: 0.15,
    reorderProbability: 0.7,
    electionTimeoutMs: [50, 100],
    heartbeatIntervalMs: 15,
  });
  for (let index = 0; index < 16; index += 1) {
    simulator.submit({ clientId: `chaos-${index % 4}`, type: 'put', key: `key-${index}`, arg: index, atTime: 100 + index * 50 });
  }
  simulator.schedule(350, 'fault', { action: 'crash', nodeId: 'n5' });
  simulator.schedule(700, 'fault', { action: 'restart', nodeId: 'n5' });
  simulator.runUntil(1000, { maxEvents: 200000 });

  assert.ok(simulator.network.stats.dropped > 0);
  assert.ok(simulator.network.stats.duplicated > 0);
  assert.ok(simulator.network.stats.reordered > 0);
  assert.ok(simulator.history.some((entry) => entry.ok));
  assert.equal(checkLinearizability(simulator.history).ok, true);
  assert.deepEqual(simulator.checkInvariants(), {
    ok: true,
    electionSafety: true,
    logMatching: true,
    stateMachineSafety: true,
    leaderCompleteness: true,
  });

  simulator.healAll();
  const leader = simulator.waitForLeader({ timeoutMs: 3000 });
  put(simulator, 'after-chaos', 'committed', leader.id);
  waitForClusterCommit(simulator, leader.commitIndex, simulator.nodeIds, 6000);
  for (const id of simulator.nodeIds) {
    assert.equal(simulator.stateMachines.get(id).get('after-chaos'), 'committed');
  }
  simulator.verifySafety();
});

test('invariant verifier reports election and log-matching violations explicitly', () => {
  const election = makeCluster(3, { autoStart: false });
  for (const node of election.nodes.values()) {
    node.role = LEADER;
    node.currentTerm = 1;
  }
  assert.throws(() => election.verifySafety(), (error) => {
    assert.ok(error instanceof SafetyViolationError);
    assert.equal(error.invariant, 'Election Safety');
    return true;
  });

  const logs = makeCluster(2, { autoStart: false });
  const entry = { term: 1, index: 1, type: 'COMMAND', command: { value: 1 } };
  logs.nodes.get('n1').log = [structuredClone(entry)];
  logs.nodes.get('n2').log = [{ ...entry, command: { value: 2 } }];
  assert.throws(() => logs.verifySafety(), /Log Matching/);
});
