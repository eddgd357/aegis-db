import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';
import { PromQLExecutor } from '../src/query/promql-executor.mjs';
import { RaftSimulator, SafetyViolationError } from '../src/raft/simulator.mjs';
import { ColumnFileManager } from '../src/engine/aegis-engine.mjs';

test('store-backed TransactionManager does not retain unbounded value buffers or idle versions', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'aegis-opt-mvcc-'));
  let store;
  try {
    store = await LSMStore.open(dir, {
      backgroundFlush: false,
      backgroundCompaction: false,
      syncOnWrite: false,
      writeBufferSize: 16 * 1024,
    });
    for (let i = 0; i < 200; i += 1) {
      await store.put(`k${String(i).padStart(4, '0')}`, Buffer.alloc(1024, i & 0xff));
    }
    assert.equal(store.transactions._versions.size, 0);

    // While a snapshot/transaction is active, only conflict sequences are tracked (no value buffers).
    const tx1 = store.beginTransaction();
    await tx1.put('k0001', 'tx1-val');
    await store.put('k0001', Buffer.alloc(2048, 0xaa));
    const tracked = [...store.transactions._versions.values()];
    assert.ok(tracked.length >= 1);
    for (const record of tracked) {
      assert.equal(record.versions.length, 1);
      assert.equal(record.versions[0].value, null);
    }
    await assert.rejects(() => tx1.commit(), /conflict/i);

    // Snapshot isolation still reads exact historical values straight from LSMStore.
    const snap = store.createSnapshot();
    const beforeOverwrite = await store.get('k0001', { snapshot: snap });
    await store.put('k0001', 'after-snap');
    await store.flush();
    assert.deepEqual(await store.get('k0001', { snapshot: snap }), beforeOverwrite);
    assert.equal((await store.get('k0001')).toString(), 'after-snap');
    store.releaseSnapshot(snap);
    assert.equal(store.transactions._versions.size, 0);
  } finally {
    await store?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('RaftSimulator incremental safety check still catches committed-entry and log-matching tampering', () => {
  const sim = new RaftSimulator({ seed: 42, clusterSize: 3, electionTimeoutMs: [40, 80], heartbeatIntervalMs: 10 });
  sim.waitForLeader({ timeoutMs: 2000 });
  const op1 = sim.submit({ clientId: 'c1', type: 'put', key: 'x', arg: 1 });
  sim.waitForCommit(op1, { timeoutMs: 2000 });
  const leader = sim.getLeader();
  assert.ok(leader !== null);

  // Tamper with a previously verified follower entry by replacing its object reference.
  const follower = [...sim.nodes.values()].find((n) => n.id !== leader.id && n.log.length > 0);
  assert.ok(follower !== undefined);
  const target = follower.log[0];
  follower.log[0] = { ...target, command: { ...target.command, arg: 999 } };
  assert.throws(() => sim.verifySafety(), SafetyViolationError);
});

test('TSDB head-only fast path and PromQL read-only matrix views preserve exact results and immutability', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'aegis-opt-tsdb-'));
  let db;
  try {
    db = await TSDB.open(dir, {
      syncOnWrite: false,
      maxHeadSamples: 10_000,
      blockDurationMs: 86_400_000,
      outOfOrderWindowMs: 86_400_000,
    });
    const base = 1_700_000_000_000;
    const batch = [];
    for (let t = 0; t < 20; t += 1) {
      batch.push({ metric: 'cpu', labels: { host: 'a', region: 'r1' }, timestamp: base + t * 1000, value: t + 1 });
      batch.push({ metric: 'cpu', labels: { host: 'b', region: 'r2' }, timestamp: base + t * 1000, value: (t + 1) * 10 });
    }
    await db.ingestBatch(batch);

    // Public query remains defensively cloned.
    const queried = db.query([{ label: '__name__', operator: '=', value: 'cpu' }], base, base + 19_000);
    assert.equal(queried.length, 2);
    queried[0].samples[0].value = -9999;
    queried[0].labels.host = 'mutated';

    const ex = new PromQLExecutor(db, { lookbackMs: 60_000 });
    const avgRes = await ex.executeInstant('avg by (region) (avg_over_time(cpu[30s]))', { time: base + 19_000 });
    assert.equal(avgRes.resultType, 'vector');
    const byRegion = Object.fromEntries(avgRes.result.map((r) => [r.metric.region, Number(r.value[1])]));
    assert.equal(byRegion.r1, 10.5);
    assert.equal(byRegion.r2, 105);

    const minMax = await Promise.all([
      ex.executeInstant('min_over_time(cpu{host="a"}[30s])', { time: base + 19_000 }),
      ex.executeInstant('max_over_time(cpu{host="a"}[30s])', { time: base + 19_000 }),
      ex.executeInstant('last_over_time(cpu{host="a"}[30s])', { time: base + 19_000 }),
    ]);
    assert.equal(Number(minMax[0].result[0].value[1]), 1);
    assert.equal(Number(minMax[1].result[0].value[1]), 20);
    assert.equal(Number(minMax[2].result[0].value[1]), 20);
  } finally {
    await db?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ColumnFileManager unregisters writers immediately after finish()', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'aegis-opt-col-'));
  const manager = new ColumnFileManager(dir);
  try {
    const schema = [{ name: 'id', type: 'int32' }];
    const writer = await manager.createWriter('sample.col', schema);
    assert.equal(manager.stats().writers, 1);
    writer.addRows([{ id: 1 }, { id: 2 }]);
    await writer.finish();
    assert.equal(manager.stats().writers, 0);
  } finally {
    await manager.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
