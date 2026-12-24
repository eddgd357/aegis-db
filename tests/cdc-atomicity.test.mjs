import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AegisEngine } from '../src/engine/aegis-engine.mjs';

const QUIET_LSM = {
  backgroundFlush: false,
  backgroundCompaction: false,
};

/** @param {import('node:test').TestContext} t */
async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-cdc-atomicity-'));
  const engines = new Set();
  t.after(async () => {
    for (const engine of engines) await engine.close().catch(() => undefined);
    await fs.rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    async open(extra = {}) {
      const engine = await AegisEngine.open(directory, {
        lsm: QUIET_LSM,
        tsdb: { syncOnWrite: false },
        search: false,
        graph: false,
        vectors: false,
        rtree: false,
        cdc: { syncOnWrite: false },
        ...options,
        ...extra,
      });
      engines.add(engine);
      return engine;
    },
  };
}

/** @param {AegisEngine} engine @param {string[]} keys */
async function assertValues(engine, keys) {
  for (const key of keys) assert.equal((await engine.get(key)).toString(), `value-${key}`);
}

test('three-key batch commits atomically and replays every event exactly once after reopen', async (t) => {
  const errors = [];
  const env = await fixture(t, {
    syncOnWrite: true,
    onCDCError(error, context) {
      errors.push({ error, context });
    },
  });
  let engine = await env.open();
  let fail = true;
  const put = engine.cdc.put;
  engine.cdc.put = function injectSecondEventFailure(...args) {
    if (fail && args[0] === 'b') throw new Error('injected CDC event #2 failure');
    return put.apply(this, args);
  };

  const sequence = await engine.writeBatch(['a', 'b', 'c'].map((key) => ({
    type: 'put', key, value: `value-${key}`,
  })));
  assert.equal(Number.isSafeInteger(sequence), true);
  await assertValues(engine, ['a', 'b', 'c']);
  assert.deepEqual(engine.cdc.read().map((event) => event.key), ['a']);
  assert.equal(engine.stats().cdcPendingOutbox, 2);
  assert.equal(engine.stats().cdcDrainErrors, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].context.phase, 'append');
  assert.match(errors[0].error.message, /event #2/u);

  await engine.close();
  fail = false;
  engine = await env.open();
  await assertValues(engine, ['a', 'b', 'c']);
  const events = engine.cdc.read();
  assert.deepEqual(events.map((event) => event.key), ['a', 'b', 'c']);
  assert.deepEqual(events.map((event) => event.value), ['value-a', 'value-b', 'value-c']);
  assert.deepEqual(events.map((event) => event.metadata.sequence), [sequence, sequence, sequence]);
  assert.deepEqual(events.map((event) => event.metadata.batchIndex), [0, 1, 2]);
  assert.equal(new Set(events.map((event) => event.metadata.outboxId)).size, 3);
  assert.equal(engine.stats().cdcPendingOutbox, 0);

  assert.deepEqual(await engine.drainCDCOutbox(), { drained: 0, duplicates: 0, pending: 0 });
  assert.deepEqual(engine.cdc.read(), events);
  await engine.close();
  engine = await env.open();
  assert.deepEqual(engine.cdc.read(), events);
});

test('MVCC commit stays committed through CDC failure and recovers its event on open', async (t) => {
  const env = await fixture(t);
  let engine = await env.open();
  let fail = true;
  const append = engine.cdc.append;
  engine.cdc.append = function injectCommitEventFailure(...args) {
    if (fail) throw new Error('injected MVCC CDC failure');
    return append.apply(this, args);
  };
  const tx = engine.store.beginTransaction();
  await tx.put('mvcc-key', 'value-mvcc-key');

  const sequence = await tx.commit();
  assert.equal(tx.state, 'committed');
  assert.equal(tx.commitSeq, sequence);
  assert.equal((await engine.get('mvcc-key')).toString(), 'value-mvcc-key');
  assert.deepEqual(engine.cdc.read(), []);
  assert.equal(engine.stats().cdc.pendingOutbox, 1);
  assert.equal(engine.stats().cdc.drainErrors, 1);

  await engine.close();
  fail = false;
  engine = await env.open();
  assert.equal((await engine.get('mvcc-key')).toString(), 'value-mvcc-key');
  const events = engine.cdc.read();
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'PUT');
  assert.equal(events[0].key, 'mvcc-key');
  assert.equal(events[0].value, 'value-mvcc-key');
  assert.equal(events[0].transactionId, tx.id);
  assert.equal(events[0].metadata.sequence, sequence);
  assert.equal(events[0].metadata.batchSize, 1);
  await engine.drainCDC();
  assert.deepEqual(engine.cdc.read(), events);

  const successful = engine.store.beginTransaction();
  await successful.put('mvcc-success', 'value-mvcc-success');
  const successfulSequence = await successful.commit();
  assert.equal(successful.state, 'committed');
  assert.equal(engine.cdc.read().at(-1).key, 'mvcc-success');
  assert.equal(engine.cdc.read().at(-1).metadata.sequence, successfulSequence);
});

test('manual and next-write drains recover pending events without exposing outbox keys', async (t) => {
  const env = await fixture(t);
  const engine = await env.open({
    onCDCError() { throw new Error('callback failures are isolated'); },
  });
  let fail = true;
  const put = engine.cdc.put;
  engine.cdc.put = function injectDrainFailure(...args) {
    if (fail && (args[0] === 'b' || args[0] === 'd')) throw new Error('injected manual drain failure');
    return put.apply(this, args);
  };
  await engine.writeBatch(['a', 'b', 'c'].map((key) => ({
    type: 'put', key, value: `value-${key}`,
  })));
  assert.equal(engine.stats().cdcPendingOutbox, 2);
  assert.deepEqual((await Array.fromAsync(engine.scan())).map(([key]) => key.toString()), ['a', 'b', 'c']);
  assert.deepEqual((await Array.fromAsync(engine.store.scan())).map(([key]) => key.toString()), ['a', 'b', 'c']);
  const pendingOutbox = await engine._readCDCOutbox();
  assert.equal(pendingOutbox.length, 2);
  for (const entry of pendingOutbox) {
    assert.equal(await engine.store.get(entry.key), null);
    assert.equal(await engine.store.getEntry(entry.key), null);
    assert.equal(await engine.store.has(entry.key), false);
    assert.equal(await engine.get(entry.key), null);
  }

  fail = false;
  assert.deepEqual(await engine.drainCDCOutbox(), { drained: 2, duplicates: 0, pending: 0 });
  assert.deepEqual(engine.cdc.read().map((event) => event.key), ['a', 'b', 'c']);

  fail = true;
  const sequence = await engine.put('d', 'value-d');
  assert.equal(Number.isSafeInteger(sequence), true);
  assert.deepEqual(engine.cdc.read().map((event) => event.key), ['a', 'b', 'c']);
  assert.equal(engine.stats().cdcPendingOutbox, 1);
  fail = false;
  await engine.put('e', 'value-e');
  assert.deepEqual(engine.cdc.read().map((event) => event.key), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(engine.stats().cdcPendingOutbox, 0);
});

test('an appended event whose outbox delete fails is deduplicated across close and reopen', async (t) => {
  const env = await fixture(t);
  let engine = await env.open();
  const original = engine._cdcOriginalWriteBatch;
  let failDelete = true;
  engine._cdcOriginalWriteBatch = async function injectOutboxDeleteFailure(operations, options) {
    if (failDelete && Array.isArray(operations) && operations.length === 1
      && operations[0].type === 'delete'
      && operations[0].key.toString().startsWith('\0__aegis_cdc_outbox__:')) {
      throw new Error('injected outbox delete failure');
    }
    return original.call(this, operations, options);
  };

  await engine.put('exactly-once', 'value-exactly-once');
  assert.deepEqual(engine.cdc.read().map((event) => event.key), ['exactly-once']);
  assert.equal(engine.stats().cdcPendingOutbox, 1);
  assert.equal(engine.stats().lastCDCError, 'injected outbox delete failure');
  failDelete = false;
  assert.deepEqual(await engine.drainCDCOutbox(), { drained: 0, duplicates: 1, pending: 0 });
  assert.equal(engine.cdc.read().length, 1);

  failDelete = true;
  await engine.put('second', 'value-second');
  assert.equal(engine.cdc.read().length, 2);
  await engine.close();
  failDelete = false;
  engine = await env.open();
  assert.deepEqual(engine.cdc.read().map((event) => event.key), ['exactly-once', 'second']);
  assert.equal(new Set(engine.cdc.read().map((event) => event.metadata.outboxId)).size, 2);
  assert.equal(engine.stats().cdcPendingOutbox, 0);
});
