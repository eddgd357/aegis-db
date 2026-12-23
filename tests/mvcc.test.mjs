import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import {
  LockManager,
  SnapshotRegistry,
  TransactionManager,
  WaitForGraph,
  WriteBatch,
  DeadlockError,
  LockTimeoutError,
  WriteConflictError,
} from '../src/storage/mvcc.mjs';

test('SnapshotRegistry allocates sequences and protects the oldest referenced snapshot', () => {
  const registry = new SnapshotRegistry({ initialSequence: 10 });
  assert.equal(registry.currentSequence, 10);
  assert.equal(registry.nextSequence(), 11);
  assert.equal(registry.nextTimestamp(), 12);
  assert.equal(registry.oldestActiveSnapshot(), 12);

  const older = registry.createSnapshot();
  const newer = registry.acquire();
  assert.equal(older.sequence, 12);
  assert.equal(older.refCount, 1);
  assert.equal(registry.oldestActiveSnapshot(), 12);
  assert.equal(registry.activeSnapshots, 2);

  older.ref();
  assert.equal(older.refCount, 2);
  assert.equal(registry.releaseSnapshot(older), 1);
  assert.equal(registry.oldestActiveSnapshot(), 12);
  assert.equal(older.unref(), 0);
  assert.equal(registry.oldestActiveSnapshot(), 12);
  newer.release();
  assert.equal(registry.activeSnapshots, 0);
  assert.equal(registry.oldestActiveSnapshot(), registry.currentSequence);
  assert.throws(() => older.release(), /zero/i);
});

test('transactions buffer puts and deletes with read-your-own-writes and savepoints', async () => {
  const manager = new TransactionManager();
  const tx = manager.beginTransaction();
  await tx.put('a', 'one');
  assert.equal((await tx.get('a')).toString(), 'one');
  assert.equal(await manager.get('a'), null);

  tx.savepoint('before-delete');
  await tx.delete('a');
  await tx.put('b', 'two');
  assert.equal(await tx.get('a'), null);
  tx.rollbackTo('before-delete');
  assert.equal((await tx.get('a')).toString(), 'one');
  assert.equal(await tx.get('b'), null);

  tx.savepoint('overwrite');
  await tx.put('a', 'changed');
  tx.rollbackTo('overwrite');
  assert.equal((await tx.get('a')).toString(), 'one');
  await tx.commit();
  assert.equal((await manager.get('a')).toString(), 'one');
  assert.equal(await manager.get('b'), null);
});

test('commit publishes the entire batch atomically at one sequence', async () => {
  let releaseWrite;
  let enteredWrite;
  const entered = new Promise((resolve) => { enteredWrite = resolve; });
  const gate = new Promise((resolve) => { releaseWrite = resolve; });
  const committed = new Map();
  const store = {
    async get(key, { snapshotSeq }) {
      const entry = committed.get(key.toString());
      return entry === undefined || entry.sequence > snapshotSeq ? null : Buffer.from(entry.value);
    },
    async writeBatch(operations, options) {
      enteredWrite();
      await gate;
      for (const operation of operations) {
        committed.set(operation.key.toString(), { value: Buffer.from(operation.value), sequence: options.seq });
      }
      assert.equal(options.seq, 1);
    },
  };
  const manager = new TransactionManager(store);
  const before = manager.createSnapshot();
  const tx = manager.beginTransaction();
  await tx.put('a', 'one');
  await tx.put('b', 'two');
  const committing = tx.commit();
  await entered;
  assert.equal(await manager.get('a'), null);
  assert.equal(await manager.get('b'), null);
  assert.equal(manager.snapshots.currentSequence, 0);
  releaseWrite();
  const sequence = await committing;
  assert.equal(sequence, 1);
  assert.equal((await manager.get('a')).toString(), 'one');
  assert.equal((await manager.get('b')).toString(), 'two');
  assert.equal(await manager.get('a', { snapshotSeq: before.sequence }), null);
  assert.equal(manager.oldestActiveSnapshot(), 0);
  before.release();
});

test('snapshots prevent dirty reads, non-repeatable reads, and phantoms', async () => {
  const manager = new TransactionManager();
  await manager.put('a', 'initial-a');
  await manager.put('c', 'initial-c');
  const reader = manager.beginTransaction();
  const writer = manager.beginTransaction();

  await writer.put('a', 'uncommitted');
  await writer.put('b', 'uncommitted-b');
  assert.equal((await reader.get('a')).toString(), 'initial-a');
  assert.deepEqual((await reader.scan('a', 'z')).map(([key]) => key.toString()), ['a', 'c']);

  await writer.commit();
  assert.equal((await reader.get('a')).toString(), 'initial-a');
  assert.equal((await reader.get('a')).toString(), 'initial-a');
  assert.equal(await reader.get('b'), null);
  assert.deepEqual((await reader.scan('a', 'z')).map(([key]) => key.toString()), ['a', 'c']);
  assert.deepEqual((await reader.scan('a', 'z')).map(([key]) => key.toString()), ['a', 'c']);

  const nextReader = manager.beginTransaction();
  assert.equal((await nextReader.get('a')).toString(), 'uncommitted');
  assert.deepEqual((await nextReader.scan('a', 'z')).map(([key]) => key.toString()), ['a', 'b', 'c']);
  await reader.rollback();
  await nextReader.rollback();
});

test('OCC rejects concurrent writes to the same key and preserves the first commit', async () => {
  const manager = new TransactionManager();
  await manager.put('shared', 'initial');
  const first = manager.beginTransaction();
  const second = manager.beginTransaction();
  await first.put('shared', 'first');
  await second.put('shared', 'second');
  await first.commit();
  await assert.rejects(second.commit(), (error) => {
    assert.ok(error instanceof WriteConflictError);
    assert.equal(error.transactionId, second.id);
    assert.equal(error.key.toString(), 'shared');
    assert.equal(error.reason, 'write-write');
    return true;
  });
  assert.equal(second.state, 'aborted');
  assert.equal((await manager.get('shared')).toString(), 'first');
  assert.equal(manager.metrics.conflicts, 1);
  assert.equal(manager.metrics.txCommitted, 1);
  assert.equal(manager.metrics.txAborted, 1);
  assert.equal(manager.metrics.activeTransactions, 0);
});

test('OCC blind writes also use first-committer-wins validation', async () => {
  const manager = new TransactionManager();
  const first = manager.beginTransaction();
  const second = manager.beginTransaction();
  await first.delete('missing');
  await second.put('missing', 'second');
  await first.commit();
  await assert.rejects(second.commit(), WriteConflictError);
  assert.equal(await manager.get('missing'), null);
});

test('read-only serializable transactions reject a changed read dependency', async () => {
  const manager = new TransactionManager({ isolation: 'SERIALIZABLE' });
  await manager.put('dependency', 'old');
  const reader = manager.beginTransaction();
  const writer = manager.beginTransaction();
  assert.equal((await reader.get('dependency')).toString(), 'old');
  await writer.put('dependency', 'new');
  await writer.commit();
  await assert.rejects(reader.commit(), (error) => {
    assert.ok(error instanceof WriteConflictError);
    assert.equal(error.reason, 'read-write');
    return true;
  });
});

test('serializable validation rejects phantoms in a previously scanned predicate', async () => {
  const manager = new TransactionManager({ isolation: 'SERIALIZABLE' });
  await manager.put('a', 'a');
  const reader = manager.beginTransaction();
  assert.deepEqual((await reader.scan('a', 'z')).map(([key]) => key.toString()), ['a']);
  await reader.put('outside', 'reader-write');
  const writer = manager.beginTransaction();
  await writer.put('b', 'phantom');
  await writer.commit();
  await assert.rejects(reader.commit(), (error) => {
    assert.ok(error instanceof WriteConflictError);
    assert.equal(error.reason, 'phantom-read-write');
    assert.equal(error.key.toString(), 'b');
    return true;
  });
});


test('classic write skew is allowed under snapshot isolation', async () => {
  const manager = new TransactionManager({ isolation: 'SNAPSHOT_ISOLATION' });
  await manager.put('a', 'on-call');
  await manager.put('b', 'on-call');
  const first = manager.beginTransaction();
  const second = manager.beginTransaction();
  assert.equal((await first.get('b')).toString(), 'on-call');
  assert.equal((await second.get('a')).toString(), 'on-call');
  await first.put('a', 'off-call');
  await second.put('b', 'off-call');
  await first.commit();
  await second.commit();
  assert.equal((await manager.get('a')).toString(), 'off-call');
  assert.equal((await manager.get('b')).toString(), 'off-call');
});

test('classic write skew is rejected under serializable isolation', async () => {
  const manager = new TransactionManager({ isolation: 'SERIALIZABLE' });
  await manager.put('a', 'on-call');
  await manager.put('b', 'on-call');
  const first = manager.beginTransaction();
  const second = manager.beginTransaction();
  assert.equal((await first.get('b')).toString(), 'on-call');
  assert.equal((await second.get('a')).toString(), 'on-call');
  await first.put('a', 'off-call');
  await second.put('b', 'off-call');
  await first.commit();
  await assert.rejects(second.commit(), WriteConflictError);
  assert.equal((await manager.get('a')).toString(), 'off-call');
  assert.equal((await manager.get('b')).toString(), 'on-call');
});

test('pessimistic locking serializes read-modify-write transactions', async () => {
  const manager = new TransactionManager({ mode: 'PESSIMISTIC' });
  await manager.put('counter', '0');
  const first = manager.beginTransaction();
  const second = manager.beginTransaction();
  assert.equal((await first.getForUpdate('counter')).toString(), '0');
  const waiting = second.getForUpdate('counter');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.locks.owner('counter'), first.id);
  assert.equal(manager.locks.waitingCount('counter'), 1);
  await first.put('counter', '1');
  await first.commit();
  assert.equal((await waiting).toString(), '1');
  await second.put('counter', '2');
  await second.commit();
  assert.equal((await manager.get('counter')).toString(), '2');
  assert.equal(manager.metrics.conflicts, 0);
  assert.equal(manager.metrics.activeTransactions, 0);
});

test('a two-transaction deadlock aborts the youngest victim and lets the survivor commit', { timeout: 2000 }, async () => {
  const manager = new TransactionManager({ mode: '2PL' });
  const first = manager.beginTransaction();
  const second = manager.beginTransaction();
  await first.put('x', 'first-x');
  await second.put('y', 'second-y');
  const firstWaiting = first.put('y', 'first-y');
  await new Promise((resolve) => setImmediate(resolve));
  const secondWaiting = second.put('x', 'second-x');
  await assert.rejects(secondWaiting, (error) => {
    assert.ok(error instanceof DeadlockError);
    assert.equal(error.victim, second.id);
    assert.deepEqual(error.cycle, [second.id, first.id, second.id]);
    return true;
  });
  await firstWaiting;
  await first.commit();
  assert.equal(second.state, 'aborted');
  assert.equal((await manager.get('x')).toString(), 'first-x');
  assert.equal((await manager.get('y')).toString(), 'first-y');
  assert.equal(manager.metrics.deadlocksDetected, 1);
  assert.equal(manager.metrics.txAborted, 1);
  assert.equal(manager.metrics.txCommitted, 1);
  assert.equal(manager.activeTransactions, 0);
});

test('a three-transaction deadlock releases the cycle without hanging survivors', { timeout: 2000 }, async () => {
  const manager = new TransactionManager({ mode: 'PESSIMISTIC' });
  const first = manager.beginTransaction();
  const second = manager.beginTransaction();
  const third = manager.beginTransaction();
  await first.put('x', 'first-x');
  await second.put('y', 'second-y');
  await third.put('z', 'third-z');
  const firstWaiting = first.put('y', 'first-y');
  await new Promise((resolve) => setImmediate(resolve));
  const secondWaiting = second.put('z', 'second-z');
  await new Promise((resolve) => setImmediate(resolve));
  const thirdWaiting = third.put('x', 'third-x');
  await assert.rejects(thirdWaiting, (error) => {
    assert.ok(error instanceof DeadlockError);
    assert.equal(error.victim, third.id);
    assert.equal(error.cycle.length, 4);
    return true;
  });
  await secondWaiting;
  await second.commit();
  await firstWaiting;
  await first.commit();
  assert.equal((await manager.get('x')).toString(), 'first-x');
  assert.equal((await manager.get('y')).toString(), 'first-y');
  assert.equal((await manager.get('z')).toString(), 'second-z');
  assert.equal(manager.metrics.deadlocksDetected, 1);
  assert.equal(manager.activeTransactions, 0);
});


test('WaitForGraph reports the exact cycle and removes aborted transactions', () => {
  const graph = new WaitForGraph();
  graph.addWait(1, 2);
  graph.addWait(2, 3);
  assert.equal(graph.detectCycle(), null);
  assert.throws(() => graph.addWait(3, 1), (error) => {
    assert.ok(error instanceof DeadlockError);
    assert.deepEqual(error.path, [3, 1, 2, 3]);
    assert.equal(error.victim, 3);
    return true;
  });
  assert.equal(graph.size, 2);
  graph.removeTransaction(2);
  assert.equal(graph.size, 0);
  assert.equal(graph.detectCycle(), null);
});

test('LockManager wakes exclusive waiters in FIFO order', async () => {
  const locks = new LockManager({ timeout: 100 });
  await locks.acquire('key', 1);
  const second = locks.acquire('key', 2);
  const third = locks.acquire(Buffer.from('key'), 3);
  assert.equal(locks.waitingCount('key'), 2);
  assert.equal(locks.release('key', 1), true);
  assert.equal(await second, true);
  assert.equal(locks.owner('key'), 2);
  assert.equal(locks.waitingCount('key'), 1);
  locks.releaseAll(2);
  assert.equal(await third, true);
  assert.equal(locks.owner('key'), 3);
  assert.equal(locks.releaseAll(3), undefined);
  assert.equal(locks.isLocked('key'), false);
});

test('lock timeout aborts only the waiter and releases all of its locks', { timeout: 2000 }, async () => {
  const manager = new TransactionManager({ mode: 'PESSIMISTIC', lockTimeout: 20 });
  const holder = manager.beginTransaction();
  const waiter = manager.beginTransaction();
  await holder.put('held', 'holder');
  await waiter.put('owned-before-wait', 'waiter');
  await assert.rejects(waiter.put('held', 'waiter'), (error) => {
    assert.ok(error instanceof LockTimeoutError);
    assert.equal(error.transactionId, waiter.id);
    assert.equal(error.timeout, 20);
    return true;
  });
  assert.equal(waiter.state, 'aborted');
  assert.equal(manager.locks.owner('held'), holder.id);
  assert.equal(manager.locks.owner('owned-before-wait'), null);
  assert.equal(manager.metrics.lockTimeouts, 1);
  assert.equal(manager.metrics.txAborted, 1);
  await holder.commit();
  assert.equal(manager.locks.isLocked('held'), false);
});

test('rollback releases locks and leaves no buffered operation visible', async () => {
  const manager = new TransactionManager({ mode: 'PESSIMISTIC' });
  const tx = manager.beginTransaction();
  await tx.put('key', 'discarded');
  await tx.rollback();
  assert.equal(await manager.get('key'), null);
  assert.equal(manager.locks.isLocked('key'), false);
  assert.equal(manager.snapshots.activeSnapshots, 0);
  assert.equal(manager.metrics.txAborted, 1);
});

test('prepare blocks further writes and commit completes the two-phase lifecycle', async () => {
  const calls = [];
  const store = {
    async get() { return null; },
    async prepareTransaction(id, operations, options) {
      calls.push(['prepare', id, operations.length, options.snapshotSeq]);
    },
    async writeBatch() { calls.push(['write']); },
    async commitTransaction(id, sequence) { calls.push(['commit', id, sequence]); },
  };
  const manager = new TransactionManager(store);
  const tx = manager.beginTransaction();
  await tx.put('key', 'value');
  assert.equal(await tx.prepare(), tx);
  assert.equal(tx.state, 'prepared');
  await assert.rejects(tx.put('other', 'rejected'), /state preparing|state prepared/i);
  assert.equal(await manager.get('key'), null);
  assert.equal(await tx.commit(), 1);
  assert.equal(tx.state, 'committed');
  assert.deepEqual(calls, [
    ['prepare', tx.id, 1, 0],
    ['write'],
    ['commit', tx.id, 1],
  ]);
});

test('a prepared transaction can roll back without publishing', async () => {
  const manager = new TransactionManager();
  const tx = manager.beginTransaction();
  await tx.put('key', 'discarded');
  await tx.prepare();
  await tx.rollback();
  assert.equal(tx.state, 'aborted');
  assert.equal(await manager.get('key'), null);
  assert.equal(manager.metrics.txCommitted, 0);
  assert.equal(manager.metrics.txAborted, 1);
});

test('WriteBatch savepoints, operation coalescing, and binary values are safe', () => {
  const key = Buffer.from([0, 255, 0]);
  const value = Buffer.from([1, 0, 255]);
  const batch = new WriteBatch();
  batch.put(key, value);
  key[0] = 99;
  value[0] = 99;
  batch.savepoint('nested');
  batch.put(Buffer.from([0, 255, 0]), 'replacement');
  batch.delete('other');
  batch.savepoint('last');
  batch.put('third', 'third');
  batch.rollbackTo('nested');
  assert.equal(batch.length, 1);
  assert.throws(() => batch.rollbackTo('last'), /unknown savepoint/i);
  const final = batch.finalOperations();
  assert.equal(final.length, 1);
  assert.deepEqual(final[0].key, Buffer.from([0, 255, 0]));
  assert.deepEqual(final[0].value, Buffer.from([1, 0, 255]));
  final[0].value[0] = 88;
  assert.deepEqual(batch.get(Buffer.from([0, 255, 0])), Buffer.from([1, 0, 255]));
});

test('transaction scans overlay buffered mutations and honor boundaries, reverse, and limit', async () => {
  const manager = new TransactionManager();
  await manager.writeBatch([
    { type: 'put', key: 'a', value: 'committed-a' },
    { type: 'put', key: 'c', value: 'committed-c' },
  ]);
  const tx = manager.beginTransaction();
  await tx.put('b', 'buffered-b');
  await tx.delete('c');
  await tx.put('d', 'buffered-d');
  assert.deepEqual((await tx.scan('a', 'd')).map(([key, value]) => [key.toString(), value.toString()]), [
    ['a', 'committed-a'],
    ['b', 'buffered-b'],
  ]);
  assert.deepEqual((await tx.scan('a', 'd', { inclusiveEnd: true, reverse: true, limit: 3 }))
    .map(([key]) => key.toString()), ['d', 'b', 'a']);
  await tx.commit();
  assert.deepEqual((await manager.scan('a', 'z')).map(([key]) => key.toString()), ['a', 'b', 'd']);
});

function randomGenerator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test('120 randomized concurrent OCC bank transfers strictly conserve the total balance', { timeout: 10000 }, async () => {
  const manager = new TransactionManager();
  const accountCount = 8;
  const initialBalance = 1000;
  for (let account = 0; account < accountCount; account += 1) {
    await manager.put(`account:${account}`, String(initialBalance));
  }
  const random = randomGenerator(0x5eed);
  let nextTransfer = 0;

  async function transferWorker() {
    while (nextTransfer < 120) {
      nextTransfer += 1;
      const from = Math.floor(random() * accountCount);
      let to = Math.floor(random() * accountCount);
      if (to === from) {
        to = (to + 1) % accountCount;
      }
      const amount = 1 + Math.floor(random() * 25);
      let completed = false;
      while (!completed) {
        const tx = manager.beginTransaction();
        try {
          const fromBalance = Number((await tx.get(`account:${from}`)).toString());
          const toBalance = Number((await tx.get(`account:${to}`)).toString());
          await tx.put(`account:${from}`, String(fromBalance - amount));
          await tx.put(`account:${to}`, String(toBalance + amount));
          await tx.commit();
          completed = true;
        } catch (error) {
          if (!(error instanceof WriteConflictError)) {
            throw error;
          }
        }
      }
    }
  }

  await Promise.all(Array.from({ length: 16 }, () => transferWorker()));
  const balances = await Promise.all(Array.from({ length: accountCount }, async (_, account) => (
    Number((await manager.get(`account:${account}`)).toString())
  )));
  assert.equal(balances.reduce((sum, balance) => sum + balance, 0), accountCount * initialBalance);
  assert.equal(manager.metrics.txCommitted, 120);
  assert.equal(manager.metrics.activeTransactions, 0);
  assert.ok(manager.metrics.conflicts > 0);
});
