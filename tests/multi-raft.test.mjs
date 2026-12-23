import test from 'node:test';
import assert from 'node:assert/strict';

import ConsistentHashRing, {
  fnv1a32,
  murmur3_32,
} from '../src/raft/consistent-hash.mjs';
import MultiRaftCluster, {
  MVCCStateMachine,
  TimestampOracle,
} from '../src/raft/multi-raft.mjs';

function makeCluster(options = {}) {
  return new MultiRaftCluster({
    nodeCount: 12,
    shardCount: 4,
    replicationFactor: 3,
    seed: 41,
    ...options,
  });
}

function keysOnDistinctShards(cluster, count) {
  const byShard = new Map();
  for (let index = 0; byShard.size < count && index < 10000; index += 1) {
    const key = `distinct-${index}`;
    const shardId = cluster.getShardId(key);
    if (!byShard.has(shardId)) byShard.set(shardId, key);
  }
  assert.equal(byShard.size, count, `needed ${count} occupied shards`);
  return [...byShard.values()];
}

function allLocks(cluster) {
  return [...cluster.shards.values()].flatMap((shard) => shard.canonicalStore().getLocks());
}

test('Murmur3/FNV placement is deterministic and preference lists contain distinct physical nodes', () => {
  assert.equal(murmur3_32('hello'), 613153351);
  assert.equal(fnv1a32('hello'), 1335831723);
  const first = new ConsistentHashRing(['a', 'b', 'c'], { replicas: 32 });
  const second = new ConsistentHashRing(['c', 'a', 'b'], { replicas: 32 });
  assert.deepEqual(first.points, second.points);
  assert.equal(first.size, 3);
  assert.equal(first.points.length, 96);
  for (let index = 0; index < 100; index += 1) {
    const preference = first.getPreferenceList(`key-${index}`, 3);
    assert.equal(new Set(preference).size, 3);
    assert.deepEqual(preference, second.getPreferenceList(`key-${index}`, 3));
    assert.equal(first.getNode(`key-${index}`), preference[0]);
  }
  assert.deepEqual(first.getPreferenceList('key', 20).sort(), ['a', 'b', 'c']);
  assert.equal(first.getBalanceStats([]).coefficientOfVariation, 0);

  const fnv = new ConsistentHashRing(['a', 'b'], { replicas: 7, hash: 'fnv1a' });
  assert.equal(fnv.points.length, 14);
  assert.equal(fnv.points[0].hash, fnv1a32(`string:${fnv.points[0].nodeId}#${fnv.points[0].replica}`));
  fnv.removeNode('a');
  assert.equal(fnv.getNode('anything'), 'b');
  fnv.removeNode('b');
  assert.equal(fnv.getNode('anything'), null);
  assert.deepEqual(fnv.getPreferenceList('anything', 2), []);
});

test('consistent hashing balances keys and only moves keys to an added node, restoring them on removal', () => {
  const keys = Array.from({ length: 12000 }, (_, index) => `account:${index}`);
  const ring = new ConsistentHashRing(['n1', 'n2', 'n3', 'n4', 'n5'], { replicas: 96 });
  const balance = ring.getBalanceStats(keys);
  assert.ok(balance.coefficientOfVariation < 0.2, `CV was ${balance.coefficientOfVariation}`);
  const before = new Map(keys.map((key) => [key, ring.getNode(key)]));

  ring.addNode('n6');
  let moved = 0;
  for (const key of keys) {
    const after = ring.getNode(key);
    if (after !== before.get(key)) {
      moved += 1;
      assert.equal(after, 'n6', 'an existing key moved between two old nodes');
    }
  }
  const fraction = moved / keys.length;
  assert.ok(fraction > 0.1 && fraction < 0.24, `unexpected remapping fraction ${fraction}`);

  assert.equal(ring.removeNode('n6'), true);
  for (const key of keys) assert.equal(ring.getNode(key), before.get(key));
  const stable = new Map(keys.map((key) => [key, ring.getNode(key)]));
  ring.removeNode('n3');
  for (const key of keys) {
    const after = ring.getNode(key);
    if (stable.get(key) !== 'n3') assert.equal(after, stable.get(key));
    else assert.notEqual(after, 'n3');
  }
});

test('timestamp oracle and MVCC snapshots preserve committed history and deletes', () => {
  const tso = new TimestampOracle(10);
  assert.equal(tso.next(), 11);
  assert.equal(tso.nextTimestamp(), 12);
  tso.advanceTo(20);
  assert.equal(tso.now, 20);
  assert.throws(() => tso.advanceTo(19), RangeError);

  const store = new MVCCStateMachine();
  assert.equal(store.apply({ type: 'put', key: 'x', arg: { value: 1, startTs: 1, commitTs: 2 } }).ok, true);
  assert.equal(store.apply({ type: 'put', key: 'x', arg: { value: 2, startTs: 3, commitTs: 4 } }).ok, true);
  assert.equal(store.get('x', 1), null);
  assert.equal(store.get('x', 2), 1);
  assert.equal(store.get('x', 4), 2);
  store.apply({ type: 'delete', key: 'x', arg: { startTs: 5, commitTs: 6 } });
  assert.equal(store.get('x', 5), 2);
  assert.equal(store.get('x', 6), null);
  const restored = new MVCCStateMachine({ snapshot: store.snapshot() });
  assert.equal(restored.get('x', 4), 2);
  assert.deepEqual(restored.getState(), {});
});

test('multi-shard routing uses independent deterministic replica groups and replicates every write', () => {
  const cluster = makeCluster();
  const keys = Array.from({ length: 80 }, (_, index) => `route-${index}`);
  const occupied = new Set();
  for (let index = 0; index < keys.length; index += 1) {
    assert.deepEqual(cluster.put(keys[index], { index }), { index });
    occupied.add(cluster.getShardId(keys[index]));
  }
  assert.equal(occupied.size, 4);
  for (const shard of cluster.shards.values()) {
    assert.equal(shard.nodeIds.length, 3);
    assert.deepEqual(shard.nodeIds, cluster.ring.getPreferenceList(`shard:${shard.id}`, 3));
    shard.quiesce();
    const leader = shard.waitForLeader();
    const expected = leader ? shard.store(leader.id).getState() : {};
    for (const nodeId of shard.nodeIds) assert.deepEqual(shard.store(nodeId).getState(), expected);
  }
  for (let index = 0; index < keys.length; index += 1) {
    assert.deepEqual(cluster.get(keys[index]), { index });
  }
});

test('leader failover is independent per shard and stale/down leaders are retried with redirects', () => {
  const cluster = makeCluster();
  const [keyA, keyB] = keysOnDistinctShards(cluster, 2);
  cluster.put(keyA, 'before-a');
  cluster.put(keyB, 'before-b');
  const shardA = cluster.route(keyA);
  const shardB = cluster.route(keyB);
  const oldLeaderA = shardA.waitForLeader().id;
  const oldLeaderB = shardB.waitForLeader().id;

  assert.equal(cluster.crashNode(shardA.id, oldLeaderA), true);
  assert.equal(cluster.put(keyB, 'other-group-still-works'), 'other-group-still-works');
  const newLeaderA = shardA.waitForLeader().id;
  assert.notEqual(newLeaderA, oldLeaderA);
  assert.equal(shardB.waitForLeader().id, oldLeaderB);
  assert.equal(cluster.put(keyA, 'after-failover', { nodeId: oldLeaderA }), 'after-failover');

  const follower = shardA.nodeIds.find((nodeId) => nodeId !== newLeaderA && shardA.simulator.running.has(nodeId));
  assert.equal(cluster.put(keyA, 'stale-redirect', { nodeId: follower, maxRetries: 4 }), 'stale-redirect');
  assert.equal(cluster.get(keyA), 'stale-redirect');
  assert.equal(cluster.restartNode(shardA.id, oldLeaderA), true);
});

test('cross-shard Percolator commit publishes one commit timestamp and clears all locks', () => {
  const cluster = makeCluster();
  const [primary, secondary, third] = keysOnDistinctShards(cluster, 3);
  cluster.put(primary, 'old-primary');
  cluster.put(secondary, 'old-secondary');
  cluster.put(third, 'old-third');
  const transaction = cluster.beginTransaction({ primaryKey: primary });
  transaction.set(primary, 'new-primary');
  transaction.set(secondary, 'new-secondary');
  transaction.delete(third);
  assert.equal(transaction.get(primary), 'new-primary');
  const result = transaction.commit();
  assert.equal(result.ok, true);
  assert.equal(result.committed, true);
  assert.equal(transaction.state, 'committed');
  assert.ok(result.commitTs > result.startTs);
  for (const key of [primary, secondary, third]) {
    assert.equal(cluster.getWriteRecord(key, result.startTs).commitTs, result.commitTs);
    assert.equal(cluster.getLock(key), null);
  }
  assert.equal(cluster.get(primary), 'new-primary');
  assert.equal(cluster.get(secondary), 'new-secondary');
  assert.equal(cluster.get(third), null);
  assert.equal(cluster.get(primary, { snapshotTs: result.startTs }), 'old-primary');
});

test('lock conflict on a later shard rolls back partial prewrite without touching the owner lock', () => {
  const cluster = makeCluster();
  const [first, second] = keysOnDistinctShards(cluster, 2);
  cluster.put(first, 1);
  cluster.put(second, 2);
  const owner = cluster.beginTransaction({ primaryKey: second });
  owner.set(second, 20);
  assert.equal(owner.prewrite().ok, true);

  const contender = cluster.beginTransaction({ primaryKey: first });
  contender.set(first, 10);
  contender.set(second, 200);
  const result = contender.commit();
  assert.equal(result.ok, false);
  assert.equal(result.error, 'LOCK_CONFLICT');
  assert.equal(result.key, second);
  assert.equal(contender.state, 'aborted');
  assert.equal(cluster.getLock(first), null);
  assert.equal(cluster.getLock(second).txnId, owner.id);
  assert.equal(cluster.get(first), 1);
  assert.equal(cluster.get(second), 2);
  assert.equal(owner.rollback().ok, true);
  assert.equal(cluster.getLock(second), null);
});

test('a write committed after a transaction start causes clean write-write conflict abort', () => {
  const cluster = makeCluster();
  const key = 'write-write-conflict';
  cluster.put(key, 'initial');
  const transaction = cluster.beginTransaction({ primaryKey: key });
  assert.equal(transaction.get(key), 'initial');
  cluster.put(key, 'newer');
  transaction.set(key, 'stale-write');
  const result = transaction.commit();
  assert.equal(result.ok, false);
  assert.equal(result.error, 'WRITE_CONFLICT');
  assert.equal(cluster.get(key), 'newer');
  assert.equal(cluster.getLock(key), null);
  assert.equal(cluster.getWriteRecord(key, transaction.startTs).type, 'rollback');
});

test('interleaved concurrent transfers across four shards conserve the total balance', () => {
  const cluster = makeCluster();
  const accounts = keysOnDistinctShards(cluster, 4);
  for (const account of accounts) cluster.put(account, 100);
  const initialTotal = accounts.reduce((sum, account) => sum + cluster.get(account), 0);
  const transactions = accounts.map((from, index) => {
    const to = accounts[(index + 1) % accounts.length];
    const transaction = cluster.beginTransaction({ primaryKey: from });
    const fromBalance = transaction.get(from);
    const toBalance = transaction.get(to);
    transaction.set(from, fromBalance - 7);
    transaction.set(to, toBalance + 7);
    return transaction;
  });
  const reverse = cluster.beginTransaction({ primaryKey: accounts[0] });
  reverse.set(accounts[0], 93);
  reverse.set(accounts[accounts.length - 1], 107);
  transactions.push(reverse);

  const prewritten = [];
  let conflicts = 0;
  for (const transaction of transactions) {
    const result = transaction.prewrite();
    if (result.ok) prewritten.push(transaction);
    else conflicts += 1;
  }
  assert.ok(prewritten.length > 0);
  assert.ok(conflicts > 0, 'the interleaving should exercise lock conflicts');
  for (const transaction of prewritten) {
    assert.equal(transaction.commit().ok, true);
  }
  const finalTotal = accounts.reduce((sum, account) => sum + cluster.get(account), 0);
  assert.equal(finalTotal, initialTotal);
  assert.equal(allLocks(cluster).length, 0);
});

test('coordinator crash after primary commit rolls forward an orphan secondary lock', () => {
  const cluster = makeCluster();
  const [primary, secondary] = keysOnDistinctShards(cluster, 2);
  cluster.put(primary, 10);
  cluster.put(secondary, 20);
  const transaction = cluster.beginTransaction({ primaryKey: primary });
  transaction.set(primary, 11);
  transaction.set(secondary, 19);
  const crashed = transaction.commit({ crashAfterPrimaryCommit: true });
  assert.equal(crashed.ok, true);
  assert.equal(crashed.crashed, true);
  assert.equal(cluster.get(primary), 11);
  assert.equal(cluster.get(secondary), 20);
  assert.equal(cluster.getLock(primary), null);
  assert.equal(cluster.getLock(secondary).txnId, transaction.id);
  assert.equal(cluster.getWriteRecord(primary, transaction.startTs).type, 'commit');

  const recovered = cluster.resolveOrphanLock(secondary);
  assert.equal(recovered.status, 'ROLLED_FORWARD');
  assert.equal(recovered.commitTs, transaction.commitTs);
  assert.equal(cluster.get(primary), 11);
  assert.equal(cluster.get(secondary), 19);
  assert.equal(allLocks(cluster).length, 0);
  assert.equal(cluster.resolveOrphanLock(secondary).status, 'NO_LOCK');
});

test('coordinator crash before primary commit rolls back every orphan lock', () => {
  const cluster = makeCluster();
  const [primary, secondary] = keysOnDistinctShards(cluster, 2);
  cluster.put(primary, 'p0');
  cluster.put(secondary, 's0');
  const transaction = cluster.beginTransaction({ primaryKey: primary });
  transaction.set(primary, 'p1');
  transaction.set(secondary, 's1');
  const crashed = transaction.commit({ crashBeforePrimaryCommit: true });
  assert.equal(crashed.committed, false);
  assert.equal(cluster.getLock(primary).txnId, transaction.id);
  assert.equal(cluster.getLock(secondary).txnId, transaction.id);
  assert.equal(cluster.getWriteRecord(primary, transaction.startTs), null);

  const recovered = cluster.resolveOrphanLock(secondary);
  assert.equal(recovered.status, 'ROLLED_BACK');
  assert.equal(recovered.committed, false);
  assert.equal(cluster.get(primary), 'p0');
  assert.equal(cluster.get(secondary), 's0');
  assert.equal(allLocks(cluster).length, 0);
  assert.equal(cluster.getWriteRecord(primary, transaction.startTs).type, 'rollback');
  assert.equal(cluster.getWriteRecord(secondary, transaction.startTs).type, 'rollback');
});

test('asynchronous secondary commit is recoverable and can be flushed idempotently', () => {
  const cluster = makeCluster();
  const [primary, secondary] = keysOnDistinctShards(cluster, 2);
  const result = cluster.executeTransaction(new Map([[primary, 1], [secondary, 2]]), {
    primaryKey: primary,
    asyncSecondaryCommit: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.async, true);
  assert.equal(cluster.pendingSecondaryCommits.length, 1);
  assert.equal(cluster.get(primary), 1);
  assert.equal(cluster.get(secondary), null);
  assert.ok(cluster.getLock(secondary));
  assert.equal(cluster.recoverTransaction(primary, result.startTs).status, 'ROLLED_FORWARD');
  assert.equal(cluster.get(secondary), 2);
  assert.deepEqual(cluster.flushSecondaryCommits().map((entry) => entry.ok), [true]);
  assert.equal(cluster.pendingSecondaryCommits.length, 0);
  assert.equal(allLocks(cluster).length, 0);
});

test('shard split preserves every value with zero loss or duplication and reroutes subsequent writes', () => {
  const cluster = makeCluster({ shardCount: 4 });
  const expected = {};
  for (let index = 0; index < 240; index += 1) {
    const key = `split-key-${index}`;
    const value = { index, payload: `value-${index}` };
    expected[key] = value;
    cluster.put(key, value);
  }
  const originalShardCount = cluster.shards.size;
  const split = cluster.splitShard('shard-0');
  assert.ok(split.leftKeys > 0);
  assert.ok(split.transferredKeys > 0);
  assert.equal(cluster.shards.size, originalShardCount + 1);
  assert.equal(cluster.shards.get(split.leftShardId).end, split.splitPoint);
  assert.equal(cluster.shards.get(split.rightShardId).start, split.splitPoint);
  assert.deepEqual(cluster.getAll(), expected);
  assert.equal(cluster.entries().length, Object.keys(expected).length);
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(cluster.ring.hash(key) < split.splitPoint || cluster.getShardId(key) !== split.leftShardId, true);
    assert.deepEqual(cluster.get(key), value);
  }
  cluster.put('split-key-0', 'updated-after-split');
  assert.equal(cluster.get('split-key-0'), 'updated-after-split');
  assert.equal(Object.keys(cluster.getAll()).length, 240);
});

test('split transfers Percolator metadata so an orphan primary lock remains recoverable', () => {
  const cluster = makeCluster({ shardCount: 1, nodeCount: 3 });
  const transaction = cluster.beginTransaction();
  transaction.set('orphan-after-split', 'committed-value');
  transaction.set('orphan-secondary', 'secondary-value');
  assert.equal(transaction.prewrite().ok, true);
  const primaryShard = cluster.getShardId(transaction.primaryKey);
  const split = cluster.splitShard(primaryShard);
  assert.ok(cluster.getLock(transaction.primaryKey));
  const recovered = cluster.recoverTransaction(transaction.primaryKey, transaction.startTs);
  assert.equal(recovered.status, 'ROLLED_BACK');
  assert.equal(cluster.get(transaction.primaryKey), null);
  assert.equal(cluster.get('orphan-secondary'), null);
  assert.equal(allLocks(cluster).length, 0);
  assert.ok(cluster.shards.has(split.rightShardId));
});
