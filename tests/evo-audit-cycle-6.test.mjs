import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ColumnFileWriter,
  openColumnFile,
  writeColumnFile,
} from '../src/columnar/column-file.mjs';
import {
  MAX_COLUMN_VALUES,
  decodeColumn,
  decodeInt32,
  deltaDecode,
  deltaEncode,
  encodeColumn,
  encodeInt32,
  bitUnpack,
  rleDecode,
} from '../src/columnar/encodings.mjs';
import { slidingWindow } from '../src/tsdb/analytics.mjs';
import { PersistentBlock } from '../src/tsdb/block.mjs';
import {
  FloatCodec,
  Simple8b,
  TimestampCodec,
  Varint,
} from '../src/tsdb/compression.mjs';
import { PostingList } from '../src/tsdb/index.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-audit-c6-'));
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

/** @param {number} timestamp @param {number} value */
function sample(timestamp, value = 1) {
  return { timestamp, value };
}

/** @param {string} id @param {number} timestamp */
async function createBlock(directory, id, timestamp, parents = []) {
  return PersistentBlock.create(directory, [{
    labels: { __name__: 'cpu', host: id },
    samples: [sample(timestamp)],
  }], { id, createdAt: timestamp + 1, parents });
}

test('compression decoders reject hostile counts and unsafe numeric timestamps before returning data', () => {
  const unsafe = new Uint8Array(21);
  const unsafeView = new DataView(unsafe.buffer);
  unsafeView.setUint32(1, 2, false);
  unsafeView.setBigUint64(5, 0n, false);
  unsafeView.setBigUint64(13, 1n << 53n, false);
  assert.throws(() => TimestampCodec.decode(unsafe), /safe integers/);

  const truncatedFloats = new Uint8Array(12);
  new DataView(truncatedFloats.buffer).setUint32(0, 0xffffffff, false);
  assert.throws(() => FloatCodec.decode(truncatedFloats), /truncated float stream/);

  const impossibleSimple8b = new Uint8Array(1 + Varint.encode(Number.MAX_SAFE_INTEGER).length + 8);
  impossibleSimple8b.set(Varint.encode(Number.MAX_SAFE_INTEGER), 1);
  assert.throws(() => Simple8b.decode(impossibleSimple8b), /exceeds the available words/);

  const boundary = [Number.MIN_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER];
  assert.deepEqual(TimestampCodec.decode(TimestampCodec.encode(boundary)), boundary);
});

test('columnar decoders enforce count ceilings and validate payload lengths before allocation', () => {
  const excessive = MAX_COLUMN_VALUES + 1;
  assert.throws(() => bitUnpack(new Uint8Array(), excessive, 0), /decoded value limit/);
  assert.throws(() => rleDecode([{ value: 'x', count: excessive }]), /decoded value limit/);

  const excessiveDelta = deltaEncode([]).slice();
  new DataView(excessiveDelta.buffer).setUint32(8, excessive, true);
  assert.throws(() => deltaDecode(excessiveDelta), /decoded value limit/);

  const excessiveColumn = encodeInt32([1]).slice();
  new DataView(excessiveColumn.buffer).setUint32(8, excessive, true);
  assert.throws(() => decodeColumn(excessiveColumn), /decoded value limit/);

  const shortPlain = encodeInt32([1], 'plain').slice();
  const plainView = new DataView(shortPlain.buffer);
  plainView.setUint32(8, 2, true);
  plainView.setUint32(12, 2, true);
  shortPlain[24] = 0b11;
  assert.throws(() => decodeInt32(shortPlain), /plain column payload length/);

  const excessiveDictionary = encodeColumn(['a', 'b'], 'string', 'dictionary').slice();
  const payloadOffset = 25;
  const dictionaryView = new DataView(excessiveDictionary.buffer);
  dictionaryView.setUint32(payloadOffset, 3, true);
  excessiveDictionary[payloadOffset + 4] = 2;
  assert.throws(() => decodeColumn(excessiveDictionary), /dictionary size/);

  assert.deepEqual(decodeInt32(encodeInt32([1, 2], 'plain')), [1, 2]);
});

test('sparse uint32 posting lists stay compact and set operations preserve every ID', () => {
  const sparseIds = Array.from({ length: 4097 }, (_unused, index) => (
    index === 4096 ? 0xffffffff : index * 2
  ));
  const sparse = new PostingList(sparseIds);
  assert.equal(sparse.containerType, 'array');
  assert.equal(sparse.has(0xffffffff), true);
  assert.deepEqual(PostingList.deserialize(sparse.serialize()).toArray(), sparseIds);

  sparse.add(0xfffffffe);
  assert.equal(sparse.containerType, 'array');
  assert.equal(sparse.remove(0xfffffffe), true);

  const dense = new PostingList(Array.from({ length: 4097 }, (_unused, index) => index));
  assert.equal(dense.containerType, 'bitmap');
  const expectedUnion = Array.from(new Set([...sparseIds, ...dense.toArray()])).sort((a, b) => a - b);
  const expectedIntersection = sparseIds.filter((id) => dense.has(id));
  const expectedDifference = sparseIds.filter((id) => !dense.has(id));
  assert.deepEqual(PostingList.union(sparse, dense).toArray(), expectedUnion);
  assert.deepEqual(PostingList.intersect(sparse, dense).toArray(), expectedIntersection);
  assert.deepEqual(PostingList.difference(sparse, dense).toArray(), expectedDifference);
});

test('large persistent blocks avoid argument-spread limits and validate parent metadata', async (t) => {
  const directory = await temporaryDirectory(t);
  const input = [{ labels: { __name__: 'cpu' }, samples: [sample(1)] }];
  await assert.rejects(PersistentBlock.create(directory, input, {
    id: 'self', parents: ['self'],
  }), /must not include the block itself/);
  await assert.rejects(PersistentBlock.create(directory, input, {
    id: 'duplicate', parents: ['parent', 'parent'],
  }), /must be unique/);

  const seriesCount = 130_000;
  const series = Array.from({ length: seriesCount }, (_unused, index) => ({
    labels: { __name__: 'load', shard: String(index) },
    samples: [sample(index % 1000, index)],
  }));
  const block = await PersistentBlock.create(directory, series, { id: 'large', createdAt: 1 });
  assert.equal(block.numSeries, seriesCount);
  assert.equal(block.minTime, 0);
  assert.equal(block.maxTime, 999);

  const loaded = await PersistentBlock.open(block.directory);
  assert.equal(loaded.numSamples, seriesCount);
  assert.deepEqual(loaded.queryRange([
    { label: 'shard', operator: '=', value: String(seriesCount - 1) },
  ], 0, 1000)[0].samples, [sample(999, seriesCount - 1)]);
});

test('column files support prototype-named columns without inherited option lookups', async (t) => {
  const directory = await temporaryDirectory(t);
  assert.throws(() => new ColumnFileWriter(join(directory, 'invalid.acf'), [{ name: 'x', type: 'int32' }], {
    rowGroupSize: 0x100000000,
  }), /unsigned 32-bit/);
  assert.throws(() => new ColumnFileWriter(join(directory, 'invalid.acf'), [{ name: 'x', type: 'int32' }], {
    pageSize: 0x100000000,
  }), /unsigned 32-bit/);

  const schema = [
    { name: '__proto__', type: 'string' },
    { name: 'constructor', type: 'int32' },
    { name: 'toString', type: 'bool' },
  ];
  const rows = [Object.fromEntries([
    ['__proto__', 'safe'],
    ['constructor', 42],
    ['toString', true],
  ])];
  const bloomFilters = Object.defineProperty({}, '__proto__', {
    value: true, enumerable: true, configurable: true, writable: true,
  });
  const path = join(directory, 'prototype.acf');
  await writeColumnFile(path, schema, rows, {
    encoding: { constructor: 'plain' },
    bloomFilters,
  });

  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  const scanned = await reader.scan();
  const grouped = await reader.readRowGroup(0);
  for (const row of [scanned[0], grouped[0]]) {
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
    assert.equal(Object.hasOwn(row, '__proto__'), true);
    assert.equal(row.__proto__, 'safe');
    assert.equal(row.constructor, 42);
    assert.equal(row.toString, true);
  }
  assert.equal({}.polluted, undefined);
});

test('sliding windows reject positive steps that cannot advance the timestamp', () => {
  const first = 1e308;
  const last = 1.0000000000000002e308;
  assert.throws(() => slidingWindow([
    sample(first),
    sample(last),
  ], 1, Number.MIN_VALUE), /too small to advance/);
  assert.deepEqual(slidingWindow([sample(3, 3), sample(1, 1), sample(2, 2)], 2, 1), [
    [1, 3, [sample(1, 1), sample(2, 2)]],
    [2, 4, [sample(2, 2), sample(3, 3)]],
    [3, 5, [sample(3, 3)]],
  ]);
});

test('reopen removes superseded blocks and rejects mismatched directories and parent cycles', async (t) => {
  const directory = await temporaryDirectory(t);
  const recovery = join(directory, 'recovery');
  const parent = await createBlock(recovery, 'parent', 1);
  await createBlock(recovery, 'child', 1, [parent.id]);
  const recovered = await TSDB.open(recovery);
  assert.deepEqual(recovered.blocks.map((block) => block.id), ['child']);
  await assert.rejects(fs.stat(parent.directory), { code: 'ENOENT' });
  await recovered.close();

  const cycle = join(directory, 'cycle');
  await createBlock(cycle, 'a', 1, ['b']);
  await createBlock(cycle, 'b', 2, ['a']);
  await assert.rejects(TSDB.open(cycle), /parent graph contains a cycle/);

  const mismatched = join(directory, 'mismatched');
  const block = await createBlock(mismatched, 'actual', 1);
  await fs.rename(block.directory, join(mismatched, 'block-other'));
  await assert.rejects(TSDB.open(mismatched), /directory does not match its metadata id/);
});

test('retention preserves strict cutoff semantics and keeps failed removals active', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await TSDB.open(directory, { retentionMs: 100, syncOnWrite: false });
  t.after(() => db.close().catch(() => undefined));
  await db.ingest('cpu', { host: 'removed' }, 0, 1);
  await db.flush();
  await db.ingest('cpu', { host: 'failed' }, 0, 2);
  await db.flush();
  const failed = db.blocks.find((block) => block.allSeries()[0].labels.host === 'failed');

  const originalRemove = fs.rm;
  const removeMock = t.mock.method(fs, 'rm', async (path, options) => {
    if (path === failed.directory) throw new Error('injected retention removal failure');
    return originalRemove(path, options);
  });
  await assert.rejects(db.applyRetention(101), /injected retention removal failure/);
  assert.deepEqual(db.blocks.map((block) => block.id), [failed.id]);
  assert.deepEqual(db.query([], 0, 0).map((series) => series.labels.host), ['failed']);
  removeMock.mock.restore();

  assert.deepEqual(await db.applyRetention(100), []);
  assert.deepEqual(await db.applyRetention(101), [failed.id]);
  assert.equal(db.blocks.length, 0);
});

test('very large compaction groups preserve levels, precedence metadata, and every parent', async (t) => {
  const directory = await temporaryDirectory(t);
  const removeMock = t.mock.method(fs, 'rm', async () => undefined);
  t.after(() => removeMock.mock.restore());
  const db = new TSDB(directory);
  const parentCount = 130_000;
  const group = Array.from({ length: parentCount }, (_unused, index) => ({
    id: `parent-${index}`,
    minTime: 0,
    maxTime: 1,
    createdAt: index,
    compactionLevel: 0,
    resolutionMs: 0,
    directory: join(directory, `block-parent-${index}`),
    allSeries: () => index === 0
      ? [{ labels: { __name__: 'cpu', host: 'a' }, samples: [sample(1, 7)] }]
      : [],
  }));
  db.blocks = [...group];

  const replacement = await db._compactGroup(group);
  assert.equal(replacement.compactionLevel, 1);
  assert.equal(replacement.createdAt, parentCount - 1);
  assert.equal(replacement.parents.length, parentCount);
  assert.equal(replacement.parents.at(-1), `parent-${parentCount - 1}`);
  assert.deepEqual(replacement.allSeries()[0].samples, [sample(1, 7)]);
  assert.deepEqual(db.blocks, [replacement]);
});
