import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  openColumnFile,
  writeColumnFile,
} from '../src/columnar/column-file.mjs';
import {
  histogramQuantile,
  quantileOverTime,
} from '../src/tsdb/analytics.mjs';
import { PersistentBlock } from '../src/tsdb/block.mjs';
import {
  FloatCodec,
  TimestampCodec,
} from '../src/tsdb/compression.mjs';
import { InvertedIndex } from '../src/tsdb/index.mjs';
import { TSDB, TSDBWAL } from '../src/tsdb/tsdb.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-audit-c10-'));
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

/** @param {number} timestamp @param {number} value */
function sample(timestamp, value = 1) {
  return { timestamp, value };
}

test('timestamp and float decoders require canonical termination and zero padding', () => {
  for (const [codec, values] of [[TimestampCodec, [1, 2, 3]], [FloatCodec, [1, 1]]]) {
    const encoded = codec.encode(values);
    assert.deepEqual(codec.decode(encoded), values);

    const trailing = new Uint8Array(encoded.length + 8);
    trailing.set(encoded);
    assert.throws(() => codec.decode(trailing), /trailing bytes/);

    const padding = encoded.slice();
    padding[padding.length - 1] |= 1;
    assert.throws(() => codec.decode(padding), /non-zero padding/);
  }
});

test('persistent blocks reject non-finite sample values at the storage boundary', async (t) => {
  const directory = await temporaryDirectory(t);
  const input = (value) => [{ labels: { __name__: 'cpu' }, samples: [sample(1, value)] }];
  for (const value of [NaN, Infinity, -Infinity]) {
    await assert.rejects(PersistentBlock.create(directory, input(value), { id: 'invalid' }), /finite number/);
  }
  const block = await PersistentBlock.create(directory, input(Number.MAX_VALUE), { id: 'valid' });
  const loaded = await PersistentBlock.open(block.directory);
  assert.deepEqual(loaded.allSeries()[0].samples, [sample(1, Number.MAX_VALUE)]);
});

test('regex safety propagates nested group alternation and quantification', () => {
  const index = new InvertedIndex();
  index.getOrCreateSeries({ value: 'abcabc' });
  for (const pattern of ['((a*))*', '((a|b))*', '((a*)b)*']) {
    assert.throws(() => index.findSeries([
      { label: 'value', operator: '=~', value: pattern },
    ]), /unsafe repeated group/);
  }
  assert.deepEqual(index.findSeries([
    { label: 'value', operator: '=~', value: '((ab)c)*' },
  ]), [0]);
});

test('quantile interpolation remains finite across opposite extreme bounds', () => {
  assert.equal(quantileOverTime(0.5, [-1e308, 1e308]), 0);
  assert.equal(histogramQuantile(0.5, [
    { le: -1e308, count: 0 },
    { le: 1e308, count: 2 },
  ]), 0);
  assert.equal(quantileOverTime(0.25, [0, 8]), 2);
});

test('readColumn supports large row groups without argument spreading', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'large.acf');
  const rowCount = 130_000;
  await writeColumnFile(path, [{ name: 'id', type: 'int32' }], Array.from({ length: rowCount }, (_unused, id) => ({ id })), {
    rowGroupSize: 65_536,
    pageSize: 1024,
  });
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  const values = await reader.readColumn('id');
  assert.equal(values.length, rowCount);
  assert.equal(values[0], 0);
  assert.equal(values[65_536], 65_536);
  assert.equal(values.at(-1), rowCount - 1);
});

test('column predicates reject cycles and excessive nesting but allow shared subtrees', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'predicates.acf');
  await writeColumnFile(path, [{ name: 'id', type: 'int32' }], [{ id: 1 }, { id: 2 }]);
  const reader = await openColumnFile(path);
  t.after(() => reader.close());

  const cyclic = { not: null };
  cyclic.not = cyclic;
  await assert.rejects(reader.scan({ predicate: cyclic }), /must not contain cycles/);

  let deep = { column: 'id', op: '>', value: 0 };
  for (let index = 0; index < 129; index += 1) deep = { not: deep };
  await assert.rejects(reader.scan({ predicate: deep }), /nesting exceeds 128 levels/);

  const shared = { column: 'id', op: '>', value: 0 };
  assert.deepEqual(await reader.scan({ predicate: { and: [shared, shared] } }), [{ id: 1 }, { id: 2 }]);
});

test('reader metadata is deeply immutable and cannot corrupt later reads', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'metadata.acf');
  await writeColumnFile(path, [{ name: 'id', type: 'int32' }], [{ id: 7 }]);
  const reader = await openColumnFile(path);
  t.after(() => reader.close());

  assert.equal(Object.isFrozen(reader.metadata), true);
  assert.equal(Object.isFrozen(reader.rowGroups), true);
  assert.equal(Object.isFrozen(reader.rowGroups[0].columns.id.pages), true);
  assert.throws(() => {
    reader.rowGroups[0].columns.id.pages[0].offset = 0;
  }, TypeError);
  assert.deepEqual(await reader.scan(), [{ id: 7 }]);
});

test('reader close and detach failures retain retryable handles', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'close.acf');
  await writeColumnFile(path, [{ name: 'id', type: 'int32' }], [{ id: 1 }]);

  const reader = await openColumnFile(path);
  t.after(() => reader.close().catch(() => undefined));
  const file = reader._file;
  const originalClose = file.close.bind(file);
  let attempts = 0;
  const closeMock = t.mock.method(file, 'close', async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('injected column close failure');
    return originalClose();
  });
  await assert.rejects(reader.close(), /injected column close failure/);
  assert.equal(reader.closed, false);
  await reader.close();
  assert.equal(attempts, 2);
  assert.equal(reader.closed, true);
  await reader.close();
  closeMock.mock.restore();

  const detaching = await openColumnFile(path);
  t.after(() => detaching.close().catch(() => undefined));
  const detachingFile = detaching._file;
  const detachCloseMock = t.mock.method(detachingFile, 'close', async () => {
    throw new Error('injected detach close failure');
  });
  await assert.rejects(detaching._detach(), /injected detach close failure/);
  assert.equal(detaching._file, detachingFile);
  detachCloseMock.mock.restore();
  await detaching._detach();
  assert.equal(detaching._file.detached, true);
  assert.deepEqual(await detaching.scan(), [{ id: 1 }]);
  await detaching.close();
});

test('failed tombstone-only compaction retains failed parents and retries cleanly', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await TSDB.open(directory, { syncOnWrite: false });
  t.after(() => db.close().catch(() => undefined));
  await db.ingest('cpu', { host: 'a' }, 1, 10);
  await db.flush();
  const parent = db.blocks[0];
  await db.deleteSeries([], 0, 10);

  const originalRemove = fs.rm;
  const removeMock = t.mock.method(fs, 'rm', async (path, options) => {
    if (path === parent.directory) throw new Error('injected tombstone compaction removal failure');
    return originalRemove(path, options);
  });
  await assert.rejects(db.compact(), /injected tombstone compaction removal failure/);
  assert.deepEqual(db.blocks, [parent]);
  assert.deepEqual(db.query([], 0, 10), []);
  removeMock.mock.restore();

  assert.deepEqual(await db.compact(), []);
  assert.deepEqual(db.blocks, []);
  await assert.rejects(fs.stat(parent.directory), { code: 'ENOENT' });
  await db.close();
  const reopened = await TSDB.open(directory, { syncOnWrite: false });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.blocks, []);
  assert.deepEqual(reopened.query([], 0, 10), []);
});

test('compaction waits for all parent removals and preserves the durable replacement on failure', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await TSDB.open(directory, { syncOnWrite: false });
  t.after(() => db.close().catch(() => undefined));
  await db.ingest('cpu', { host: 'a' }, 1, 10);
  await db.flush();
  const first = db.blocks[0];
  await db.ingest('cpu', { host: 'a' }, 2, 20);
  await db.flush();
  const second = db.blocks.find((block) => block.id !== first.id);

  const originalRemove = fs.rm;
  let markSecondStarted;
  const secondStarted = new Promise((resolve) => { markSecondStarted = resolve; });
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  let secondFinished = false;
  const removeMock = t.mock.method(fs, 'rm', async (path, options) => {
    if (path === first.directory) throw new Error('injected replacement compaction removal failure');
    if (path === second.directory) {
      markSecondStarted();
      await secondGate;
      secondFinished = true;
    }
    return originalRemove(path, options);
  });
  const operation = db.compact();
  await secondStarted;
  let settled = false;
  operation.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  releaseSecond();
  await assert.rejects(operation, /injected replacement compaction removal failure/);
  assert.equal(secondFinished, true);
  removeMock.mock.restore();

  assert.equal(db.blocks.length, 1);
  const replacement = db.blocks[0];
  assert.deepEqual(new Set(replacement.parents), new Set([first.id, second.id]));
  assert.deepEqual(db.query([], 0, 10)[0].samples, [sample(1, 10), sample(2, 20)]);
  await db.close();

  const reopened = await TSDB.open(directory, { syncOnWrite: false });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.blocks.map((block) => block.id), [replacement.id]);
  assert.deepEqual(reopened.query([], 0, 10)[0].samples, [sample(1, 10), sample(2, 20)]);
  await assert.rejects(fs.stat(first.directory), { code: 'ENOENT' });
});


test('reader close drains in-flight page reads before releasing the file handle', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'concurrent-close.acf');
  await writeColumnFile(path, [{ name: 'id', type: 'int32' }], [{ id: 7 }]);
  const reader = await openColumnFile(path);
  t.after(() => reader.close().catch(() => undefined));

  let markReadStarted;
  const readStarted = new Promise((resolve) => { markReadStarted = resolve; });
  let releaseRead;
  const readGate = new Promise((resolve) => { releaseRead = resolve; });
  const file = reader._file;
  const originalRead = file.read.bind(file);
  t.mock.method(file, 'read', async (...args) => {
    markReadStarted();
    await readGate;
    return originalRead(...args);
  });

  const scanning = reader.scan();
  await readStarted;
  let closeSettled = false;
  const closing = reader.close();
  closing.then(() => { closeSettled = true; }, () => { closeSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closeSettled, false);
  await assert.rejects(reader.scan(), /closed/);
  releaseRead();
  assert.deepEqual(await scanning, [{ id: 7 }]);
  await closing;
  assert.equal(reader.closed, true);
});

test('TSDB WAL close and reset retain handles after close failures', async (t) => {
  const wal = new TSDBWAL('/unused');
  const handle = {
    async sync() {},
    async close() { throw new Error('injected WAL close failure'); },
  };
  wal._handle = handle;
  await assert.rejects(wal.close(), /injected WAL close failure/);
  assert.equal(wal._handle, handle);
  handle.close = async () => {};
  await wal.close();
  assert.equal(wal._handle, null);

  const directory = await temporaryDirectory(t);
  const resetting = new TSDBWAL(join(directory, 'head.wal'));
  await resetting.open();
  t.after(() => resetting.close().catch(() => undefined));
  await resetting.append({ type: 'append', labels: {}, timestamp: 1, value: 1 });
  const file = resetting._handle;
  const originalClose = file.close.bind(file);
  let attempts = 0;
  const closeMock = t.mock.method(file, 'close', async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('injected reset close failure');
    return originalClose();
  });
  await assert.rejects(resetting.reset(), /injected reset close failure/);
  assert.equal(resetting._handle, file);
  assert.equal((await fs.readFile(resetting.path)).length > 0, true);
  await resetting.reset();
  assert.deepEqual(resetting.records, []);
  assert.equal((await fs.readFile(resetting.path)).length, 0);
  closeMock.mock.restore();
  await resetting.close();
});

test('late WAL reset failure retains the durable block and recovers every sample', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await TSDB.open(directory, { syncOnWrite: false });
  t.after(() => db.close().catch(() => undefined));
  await db.ingest('cpu', { host: 'a' }, 1, 10);
  await db.ingest('cpu', { host: 'a' }, 2, 20);

  const originalOpen = fs.open;
  const openMock = t.mock.method(fs, 'open', async (path, options) => {
    if (path === db._wal.path && options === 'a') {
      throw new Error('injected post-truncation WAL open failure');
    }
    return originalOpen(path, options);
  });
  await assert.rejects(db.flush(), /injected post-truncation WAL open failure/);
  openMock.mock.restore();

  assert.equal(db.blocks.length, 1);
  assert.equal(db.head.numSamples, 0);
  assert.equal((await fs.readFile(db._wal.path)).length, 0);
  assert.deepEqual(db.query([], 0, 10)[0].samples, [sample(1, 10), sample(2, 20)]);
  await db.close();

  const reopened = await TSDB.open(directory, { syncOnWrite: false });
  t.after(() => reopened.close());
  assert.equal(reopened.blocks.length, 1);
  assert.deepEqual(reopened.query([], 0, 10)[0].samples, [sample(1, 10), sample(2, 20)]);
});
