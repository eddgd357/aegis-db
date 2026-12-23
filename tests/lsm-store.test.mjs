import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DirectoryLockError,
  LSMStore,
  VersionEdit,
  WriteConflictError,
} from '../src/storage/index.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-lsm-store-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

const quietOptions = {
  backgroundFlush: false,
  backgroundCompaction: false,
};

/** @param {string} directory @param {object} [options] */
function openStore(directory, options = {}) {
  return LSMStore.open(directory, { ...quietOptions, ...options });
}

/** @param {number} seed */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value >>> 7, value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** @param {AsyncIterable<[Buffer, Buffer]>} iterator */
function collect(iterator) {
  return Array.fromAsync(iterator);
}

/** @param {Map<string, string>} oracle */
function oracleEntries(oracle) {
  return [...oracle].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
    .map(([key, value]) => [Buffer.from(key), Buffer.from(value)]);
}

/** @param {LSMStore} store @param {Map<string, string>} oracle @param {object} [options] */
async function assertStoreEquals(store, oracle, options = {}) {
  assert.deepEqual(await collect(store.scan(undefined, undefined, options)), oracleEntries(oracle));
}

/** @param {LSMStore} store @param {number} from @param {number} to */
async function moveSingleFile(store, from, to) {
  const file = store.versions.current.getFiles(from)[0];
  assert.ok(file, `expected a file at L${from}`);
  await store.versions.logAndApply(new VersionEdit({
    deleteFiles: [{ level: from, fileNumber: file.fileNumber }],
    addFiles: [{ ...file, level: to }],
  }));
}

test('full lifecycle persists atomic batches through flushes and multiple restarts', async (t) => {
  const directory = await temporaryDirectory(t);
  let store = await openStore(directory, { syncOnWrite: true, writeBufferSize: 128 });
  t.after(() => store.close().catch(() => undefined));

  await store.put('alpha', 'one');
  await store.put('empty', '');
  assert.deepEqual(await store.get('alpha'), Buffer.from('one'));
  assert.equal(await store.has('alpha'), true);
  assert.deepEqual(await store.get('empty'), Buffer.alloc(0));
  assert.equal(await store.has('missing'), false);

  const sequence = await store.writeBatch([
    { type: 'put', key: 'alpha', value: 'two' },
    { type: 'put', key: 'beta', value: 'batch-b' },
    { type: 'put', key: 'gamma', value: 'batch-g' },
    { type: 'delete', key: 'empty' },
    { type: 'put', key: 'beta', value: 'final-b' },
  ]);
  assert.equal((await store.getEntry('alpha')).seq, sequence);
  assert.equal((await store.getEntry('beta')).seq, sequence);
  assert.equal((await store.getEntry('gamma')).seq, sequence);
  assert.deepEqual(await store.get('beta'), Buffer.from('final-b'));
  assert.equal(await store.get('empty'), null);
  await store.delete('gamma');
  assert.equal(await store.has('gamma'), false);
  await store.flush();
  assert.ok(store.stats().sstables.fileCount > 0);
  await store.close();

  for (let restart = 0; restart < 3; restart += 1) {
    store = await openStore(directory, { syncOnWrite: true });
    assert.deepEqual(await store.get('alpha'), Buffer.from('two'));
    assert.deepEqual(await store.get('beta'), Buffer.from('final-b'));
    assert.equal(await store.get('gamma'), null);
    await store.put(`restart-${restart}`, `value-${restart}`);
    if (restart % 2 === 0) {
      await store.flush();
    }
    await store.close();
  }

  store = await openStore(directory);
  await assertStoreEquals(store, new Map([
    ['alpha', 'two'],
    ['beta', 'final-b'],
    ['restart-0', 'value-0'],
    ['restart-1', 'value-1'],
    ['restart-2', 'value-2'],
  ]));
  await store.put('memory-probe', 'resident');
  const stats = store.stats();
  assert.equal(stats.closed, false);
  assert.ok(stats.memory.totalBytes > 0);
  assert.ok(stats.wal.recoveredSegments >= 1);
  assert.ok(stats.sstables.fileCount >= 1);
  assert.ok(stats.blockCache.capacityBytes > 0);
  assert.ok(stats.flush.flushesCompleted >= 0);
  assert.ok(stats.compaction.compactionsCompleted >= 0);
  assert.equal(stats.mvcc.activeTransactions, 0);
  assert.doesNotThrow(() => JSON.stringify(stats));
  await store.close();
  await store.close();
  assert.equal(store.closed, true);
});

test('atomic batch visibility is all-or-nothing and external writes conflict with OCC transactions', async (t) => {
  const directory = await temporaryDirectory(t);
  const store = await openStore(directory);
  t.after(() => store.close());

  const originalAppend = store.wal.append.bind(store.wal);
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const waiting = new Promise((resolve) => { entered = resolve; });
  store.wal.append = async (payload) => {
    entered();
    await gate;
    return originalAppend(payload);
  };
  const writing = store.writeBatch([
    { type: 'put', key: 'a', value: 'atomic-a' },
    { type: 'put', key: 'b', value: 'atomic-b' },
  ]);
  await waiting;
  assert.deepEqual(await collect(store.scan()), []);
  release();
  await writing;
  assert.deepEqual(await collect(store.scan()), [
    [Buffer.from('a'), Buffer.from('atomic-a')],
    [Buffer.from('b'), Buffer.from('atomic-b')],
  ]);

  assert.throws(() => store.writeBatch([
    { type: 'put', key: 'valid-before-error', value: 'lost' },
    { type: 'invalid', key: 'bad' },
  ]), /Unknown write operation/);
  assert.equal(await store.get('valid-before-error'), null);

  const tx = store.beginTransaction();
  await tx.put('a', 'transaction-value');
  await store.put('a', 'external-value');
  await assert.rejects(tx.commit(), WriteConflictError);
  assert.deepEqual(await store.get('a'), Buffer.from('external-value'));
});

test('merged scans honor boundaries, reverse, limit, binary prefixes, snapshots, and L0/L1/L2/memory', async (t) => {
  const directory = await temporaryDirectory(t);
  const store = await openStore(directory);
  t.after(() => store.close());

  await store.writeBatch([
    { type: 'put', key: 'a', value: 'l2-a' },
    { type: 'put', key: 'd', value: 'l2-d' },
    { type: 'put', key: 'h', value: 'l2-h' },
    { type: 'put', key: 'gone', value: 'deleted-in-memory' },
  ]);
  await store.flush();
  await moveSingleFile(store, 0, 2);
  await store.writeBatch([
    { type: 'put', key: 'b', value: 'l1-b' },
    { type: 'put', key: 'e', value: 'l1-e' },
    { type: 'put', key: 'd', value: 'l1-d-new' },
  ]);
  await store.flush();
  await moveSingleFile(store, 0, 1);
  await store.writeBatch([
    { type: 'put', key: 'c', value: 'l0-c' },
    { type: 'put', key: 'f', value: 'l0-f' },
    { type: 'delete', key: 'e' },
  ]);
  await store.flush();
  await store.writeBatch([
    { type: 'put', key: 'd', value: 'memory-d-newest' },
    { type: 'put', key: 'g', value: 'memory-g' },
    { type: 'delete', key: 'gone' },
    { type: 'put', key: 'prefix/a', value: 'prefix-a' },
    { type: 'put', key: 'prefix/b', value: 'prefix-b' },
    { type: 'put', key: 'other', value: 'other' },
  ]);

  assert.deepEqual((await collect(store.scan('a', 'h'))).map(([key, value]) => [key.toString(), value.toString()]), [
    ['a', 'l2-a'],
    ['b', 'l1-b'],
    ['c', 'l0-c'],
    ['d', 'memory-d-newest'],
    ['f', 'l0-f'],
    ['g', 'memory-g'],
  ]);
  assert.deepEqual((await collect(store.scan('b', 'g', {
    inclusiveStart: false,
    inclusiveEnd: true,
  }))).map(([key]) => key.toString()), ['c', 'd', 'f', 'g']);
  assert.deepEqual((await collect(store.scan('a', 'h', { reverse: true, limit: 3 })))
    .map(([key]) => key.toString()), ['g', 'f', 'd']);
  assert.deepEqual(await collect(store.scan('d', 'd')), []);
  assert.deepEqual(await collect(store.scan('z', 'a')), []);
  assert.deepEqual(await collect(store.scan(undefined, undefined, { limit: 0 })), []);
  assert.deepEqual((await collect(store.scan(undefined, undefined, { prefix: 'prefix/' })))
    .map(([key, value]) => [key.toString(), value.toString()]), [
    ['prefix/a', 'prefix-a'],
    ['prefix/b', 'prefix-b'],
  ]);

  const binaryPrefix = Buffer.from([0, 255]);
  const highKey = Buffer.from([0, 255, 1]);
  await store.put(highKey, Buffer.from([9, 0, 255]));
  assert.deepEqual(await collect(store.scan(undefined, undefined, { prefix: binaryPrefix })), [
    [highKey, Buffer.from([9, 0, 255])],
  ]);
  const snapshot = store.createSnapshot();
  await store.put('a', 'not-visible-to-snapshot');
  assert.deepEqual(await store.get('a', { snapshot }), Buffer.from('l2-a'));
  assert.equal((await collect(store.scan('a', 'b', { snapshot })))[0][1].toString(), 'l2-a');
  store.releaseSnapshot(snapshot);
});

test('snapshots remain isolated across writes, flushes, full compactions, and obsolete-file cleanup', async (t) => {
  const directory = await temporaryDirectory(t);
  const options = {
    writeBufferSize: 96,
    l0FileTrigger: 1,
    l1MaxBytes: 128,
    levelMultiplier: 4,
    targetFileSizeBase: 512,
    maxGrandparentOverlapBytes: 2048,
  };
  const store = await openStore(directory, options);
  t.after(() => store.close());

  for (let index = 0; index < 20; index += 1) {
    await store.put(`key-${String(index).padStart(2, '0')}`, `old-${index}`);
  }
  await store.flush();
  const snapshot = store.createSnapshot();
  const expected = await collect(store.scan(undefined, undefined, { snapshot }));
  for (let index = 0; index < 20; index += 1) {
    if (index % 3 === 0) {
      await store.delete(`key-${String(index).padStart(2, '0')}`);
    } else {
      await store.put(`key-${String(index).padStart(2, '0')}`, `new-${index}`);
    }
    await store.put(`added-${index}`, `added-${index}`);
  }
  await store.flush();
  await store.compact({ full: true });
  assert.deepEqual(await collect(store.scan(undefined, undefined, { snapshot })), expected);
  assert.deepEqual(await store.get('key-00', { snapshot }), Buffer.from('old-0'));
  assert.equal(await store.get('key-00'), null);
  assert.deepEqual(await store.get('key-01', { snapshot }), Buffer.from('old-1'));
  assert.deepEqual(await store.get('key-01'), Buffer.from('new-1'));
  store.releaseSnapshot(snapshot);
  await store.compact({ full: true });
  assert.equal((await collect(store.scan())).some(([key]) => key.toString() === 'key-00'), false);
  assert.ok(store.stats().compaction.compactionsCompleted > 0);
});

test('unclosed crash recovery truncates a torn active WAL, preserves synced entries, and accepts new writes', async (t) => {
  const directory = await temporaryDirectory(t);
  const options = { syncOnWrite: true, writeBufferSize: 4096 };
  let store = await openStore(directory, options);
  const oracle = new Map();
  for (let index = 0; index < 80; index += 1) {
    const key = `key-${String(index).padStart(3, '0')}`;
    const value = `value-${index}-${'x'.repeat(index % 11)}`;
    if (index === 30) {
      await store.flush();
    }
    if (index % 9 === 0) {
      await store.writeBatch([
        { type: 'put', key, value },
        { type: 'put', key: `${key}-batch`, value: `${value}-batch` },
      ]);
      oracle.set(key, value);
      oracle.set(`${key}-batch`, `${value}-batch`);
    } else {
      await store.put(key, value);
      oracle.set(key, value);
    }
    if (index % 7 === 0) {
      await store.delete(key);
      oracle.delete(key);
    }
  }
  await store.put('torn-tail', 'must-not-recover');
  const activeWal = store.wal.path;
  const raw = await fs.readFile(activeWal);
  await fs.writeFile(activeWal, raw.subarray(0, raw.length - 5));

  store = await openStore(directory, options);
  t.after(() => store.close().catch(() => undefined));
  await assertStoreEquals(store, oracle);
  assert.equal(await store.get('torn-tail'), null);
  assert.ok(store.stats().wal.recovery.some((entry) => entry.reason !== null));
  await store.put('after-crash', 'persisted');
  oracle.set('after-crash', 'persisted');
  await store.close();

  store = await openStore(directory, options);
  await assertStoreEquals(store, oracle);
  await store.close();
});

test('same-size WAL checksum damage also permits stale same-process crash recovery', async (t) => {
  const directory = await temporaryDirectory(t);
  let store = await openStore(directory, { syncOnWrite: true });
  await store.put('intact', 'yes');
  await store.put('damaged-tail', 'no');
  const path = store.wal.path;
  const raw = await fs.readFile(path);
  raw[raw.length - 1] ^= 0x80;
  await fs.writeFile(path, raw);
  store = await openStore(directory, { syncOnWrite: true });
  t.after(() => store.close());
  assert.deepEqual(await store.get('intact'), Buffer.from('yes'));
  assert.equal(await store.get('damaged-tail'), null);
  await store.close();
});

test('checkpoint restores an equal independent database and clean concurrent opens are locked out', async (t) => {
  const root = await temporaryDirectory(t);
  const directory = join(root, 'source');
  const backup = join(root, 'backup');
  let store = await openStore(directory, { syncOnWrite: true });
  await assert.rejects(LSMStore.open(directory, quietOptions), DirectoryLockError);
  for (let index = 0; index < 50; index += 1) {
    await store.put(`key-${index}`, `value-${index}`);
    if (index === 20) {
      await store.flush();
    }
  }
  const expected = await collect(store.scan());
  const result = await store.checkpoint(backup);
  assert.equal(result.sequence, store.lastSequence);
  assert.deepEqual((await fs.readdir(backup)).filter((name) => name.endsWith('.sst')).sort(),
    expected.length === 0 ? [] : (await fs.readdir(directory)).filter((name) => name.endsWith('.sst')).sort());
  await store.put('after-checkpoint', 'source-only');
  await store.close();

  store = await openStore(backup);
  t.after(() => store.close().catch(() => undefined));
  assert.deepEqual(await collect(store.scan()), expected);
  assert.equal(await store.get('after-checkpoint'), null);
  await store.put('backup-only', 'independent');
  await store.close();
  store = await openStore(directory);
  assert.equal(await store.get('backup-only'), null);
  assert.deepEqual(await store.get('after-checkpoint'), Buffer.from('source-only'));
  await store.close();
});

test('background schedulers flush and compact without leaking timers or losing writes', async (t) => {
  const directory = await temporaryDirectory(t);
  const store = await LSMStore.open(directory, {
    writeBufferSize: 64,
    backgroundFlushIntervalMs: 5,
    backgroundCompactionIntervalMs: 5,
    l0FileTrigger: 1,
    l1MaxBytes: 1024,
  });
  t.after(() => store.close());
  for (let index = 0; index < 20; index += 1) {
    await store.put(`key-${index}`, `value-${index}`);
  }
  for (let attempt = 0; attempt < 100 && store.stats().sstables.fileCount === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(store.stats().sstables.fileCount > 0);
  for (let index = 0; index < 20; index += 1) {
    assert.deepEqual(await store.get(`key-${index}`), Buffer.from(`value-${index}`));
  }
  await store.close();
  assert.equal(store._backgroundFlushTimer, null);
  assert.equal(store._backgroundCompactionTimer, null);
});

test('seeded 10,000-operation differential fuzz matches an oracle through scans, snapshots, reopens, flushes, and compactions', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const options = {
    syncOnWrite: false,
    writeBufferSize: 2048,
    l0FileTrigger: 3,
    l1MaxBytes: 4096,
    levelMultiplier: 4,
    targetFileSizeBase: 4096,
    maxCompactionBytes: 1024 * 1024,
    maxGrandparentOverlapBytes: 4096,
  };
  let store = await openStore(directory, options);
  t.after(() => store.close().catch(() => undefined));
  const random = mulberry32(0x06a61357);
  const oracle = new Map();
  const keyCount = 64;
  const keyAt = (index) => `key-${String(index).padStart(2, '0')}`;
  const randomKey = () => keyAt(Math.floor(random() * keyCount));
  let flushes = 0;
  let compactions = 0;
  let reopens = 0;
  let scans = 0;
  let snapshots = 0;

  for (let operation = 0; operation < 10000; operation += 1) {
    const choice = random();
    if (choice < 0.50) {
      const key = randomKey();
      const value = `value-${operation}-${'v'.repeat(Math.floor(random() * 12))}`;
      await store.put(key, value);
      oracle.set(key, value);
    } else if (choice < 0.64) {
      const key = randomKey();
      await store.delete(key);
      oracle.delete(key);
    } else if (choice < 0.74) {
      const operations = [];
      const count = 1 + Math.floor(random() * 4);
      for (let index = 0; index < count; index += 1) {
        const key = randomKey();
        if (random() < 0.3) {
          operations.push({ type: 'delete', key });
          oracle.delete(key);
        } else {
          const value = `batch-${operation}-${index}`;
          operations.push({ type: 'put', key, value });
          oracle.set(key, value);
        }
      }
      await store.writeBatch(operations);
    } else if (choice < 0.80) {
      let startIndex = Math.floor(random() * keyCount);
      let endIndex = Math.floor(random() * keyCount);
      if (startIndex > endIndex) {
        [startIndex, endIndex] = [endIndex, startIndex];
      }
      const inclusiveStart = random() < 0.5;
      const inclusiveEnd = random() < 0.5;
      const reverse = random() < 0.5;
      const limit = random() < 0.5 ? Math.floor(random() * 12) : undefined;
      const expected = [...oracle].filter(([key]) => {
        const startComparison = Buffer.compare(Buffer.from(key), Buffer.from(keyAt(startIndex)));
        const endComparison = Buffer.compare(Buffer.from(key), Buffer.from(keyAt(endIndex)));
        return (startComparison > 0 || (inclusiveStart && startComparison === 0))
          && (endComparison < 0 || (inclusiveEnd && endComparison === 0));
      }).sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
      if (reverse) {
        expected.reverse();
      }
      const actual = await collect(store.scan(keyAt(startIndex), keyAt(endIndex), {
        inclusiveStart,
        inclusiveEnd,
        reverse,
        limit,
      }));
      assert.deepEqual(actual, expected.slice(0, limit).map(([key, value]) => [Buffer.from(key), Buffer.from(value)]),
        `range scan at operation ${operation}`);
      scans += 1;
    } else if (choice < 0.84) {
      const snapshot = store.createSnapshot();
      const historical = new Map(oracle);
      for (let index = 0; index < 3; index += 1) {
        const key = randomKey();
        const value = `snapshot-shadow-${operation}-${index}`;
        await store.put(key, value);
        oracle.set(key, value);
      }
      await assertStoreEquals(store, historical, { snapshot });
      store.releaseSnapshot(snapshot);
      snapshots += 1;
    } else if (choice < 0.88) {
      await store.close();
      store = await openStore(directory, options);
      await assertStoreEquals(store, oracle);
      reopens += 1;
    } else if (choice < 0.93) {
      await store.flush();
      flushes += 1;
    } else if (choice < 0.97) {
      await store.compact({ full: true });
      compactions += 1;
    } else {
      for (let index = 0; index < 8; index += 1) {
        const key = keyAt(Math.floor(random() * keyCount));
        const expected = oracle.get(key);
        assert.deepEqual(await store.get(key), expected === undefined ? null : Buffer.from(expected),
          `${key} at operation ${operation}`);
      }
    }
    if (operation % 250 === 249) {
      await assertStoreEquals(store, oracle);
    }
  }

  await store.compact({ full: true });
  await assertStoreEquals(store, oracle);
  assert.ok(store.stats().compaction.compactionsCompleted > 0);
  await store.close();
  store = await openStore(directory, options);
  await assertStoreEquals(store, oracle);
  assert.ok(flushes > 100);
  assert.ok(compactions > 100);
  assert.ok(reopens > 100);
  assert.ok(scans > 500);
  assert.ok(snapshots > 100);
  assert.ok(store.stats().wal.recoveredRecords > 0);
  await store.close();
});
