import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BLOCK_TRAILER_SIZE,
  DELETE,
  FOOTER_SIZE,
  PUT,
  SSTABLE_MAGIC,
  BlockCache,
  SSTableBuilder,
  SSTableChecksumError,
  SSTableFormatError,
  SSTableReader,
  compareInternalKeys,
  decodeInternalKey,
  encodeInternalKey,
} from '../src/storage/sstable.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-sstable-'));
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

/** @param {number} seed @returns {() => number} */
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

/** @param {number} length @param {() => number} random */
function randomBytes(length, random) {
  const result = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) {
    result[index] = Math.floor(random() * 256);
  }
  return result;
}

/** @param {Array<[Uint8Array, Uint8Array]>} actual @param {Array<[Uint8Array, Uint8Array]>} expected */
function assertEntries(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    assert.deepEqual(actual[index][0], Buffer.from(expected[index][0]), `key ${index}`);
    assert.deepEqual(actual[index][1], Buffer.from(expected[index][1]), `value ${index}`);
  }
}

/** @param {string} path @param {Array<[Uint8Array, Uint8Array]>} entries @param {object} [options] */
async function buildTable(path, entries, options = {}) {
  const builder = new SSTableBuilder(path, options);
  for (const [key, value] of entries) {
    builder.add(key, value);
  }
  return builder.finish();
}

async function collect(iterator) {
  const entries = [];
  for await (const entry of iterator) {
    entries.push(entry);
  }
  return entries;
}

function largeDataset(count = 10_000) {
  const random = mulberry32(0x5a17ab1e);
  const entries = [];
  const sharedPrefix = 'organizations/aegis/departments/database-engineering/services/';
  for (let index = 0; index < count; index += 1) {
    const key = Buffer.from(`${sharedPrefix}shards/00000001/records/${String(index).padStart(8, '0')}`);
    const value = randomBytes(12 + (index % 113), random);
    entries.push([key, value]);
  }
  return entries;
}

test('10,000 sorted keys roundtrip with binary values, metadata, and all point lookup boundaries', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'ten-thousand.sst');
  const entries = largeDataset();
  const expectedRawSize = entries.reduce((sum, [key, value]) => sum + key.length + value.length, 0);
  const builder = new SSTableBuilder(path, {
    blockSize: 4096,
    restartInterval: 16,
    compression: 'deflate',
    level: 2,
    createdAt: '2026-01-02T03:04:05.000Z',
  });
  for (const [key, value] of entries) {
    builder.add(key, value);
    assert.ok(Number.isSafeInteger(builder.estimatedSize) && builder.estimatedSize >= 0);
  }
  assert.ok(builder.estimatedSize > 0);
  const metadata = await builder.finish();
  assert.equal(builder.finished, true);
  assert.equal(await builder.finish(), metadata);
  assert.equal(metadata.entryCount, entries.length);
  assert.equal(metadata.rawSize, expectedRawSize);
  assert.equal(metadata.compressedSize, (await fs.stat(path)).size);
  assert.equal(metadata.fileSize, metadata.compressedSize);
  assert.equal(metadata.level, 2);
  assert.equal(metadata.createdAt, '2026-01-02T03:04:05.000Z');
  assert.equal(metadata.minSeq, 0);
  assert.equal(metadata.maxSeq, 0);
  assert.equal(metadata.tombstoneCount, 0);
  assert.ok(metadata.blockCount > 20);
  assert.deepEqual(metadata.minKey, entries[0][0]);
  assert.deepEqual(metadata.maxKey, entries.at(-1)[0]);
  assert.deepEqual(await fs.readdir(directory), ['ten-thousand.sst']);

  const cache = new BlockCache(64 * 1024 * 1024);
  const reader = await SSTableReader.open(path, { blockCache: cache });
  t.after(() => reader.close());
  assert.equal(reader.entryCount, entries.length);
  assert.equal(await reader.verifyChecksum(), true);
  for (let index = 0; index < entries.length; index += 1) {
    assert.deepEqual(await reader.get(entries[index][0]), entries[index][1], `lookup ${index}`);
    assert.deepEqual(await reader.get(new Uint8Array(entries[index][0])), entries[index][1]);
  }
  assert.equal(await reader.get(Buffer.from('organizations/aegis/departments/database-engineering/services/shards/00000001/records/00000000-absent')), null);
  assert.equal(await reader.get('a-before-minimum'), null);
  assert.equal(await reader.get('z-after-maximum'), null);
  assert.equal(await reader.get('definitely-not-present'), null);

  const cacheMisses = cache.misses;
  const diskReads = reader.stats.diskReads;
  const bloomSkips = reader.stats.bloomSkips;
  let absent = Buffer.from('absent-key-that-is-not-in-the-bloom-filter');
  for (let suffix = 0; reader.bloomFilter.mightContain(absent); suffix += 1) {
    absent = Buffer.from(`absent-key-that-is-not-in-the-bloom-filter-${suffix}`);
  }
  assert.equal(await reader.get(absent), null);
  assert.equal(reader.stats.diskReads, diskReads, 'Bloom-negative lookup must not read a data block');
  assert.equal(cache.misses, cacheMisses, 'Bloom-negative lookup must not query the block cache');
  assert.equal(reader.stats.bloomSkips, bloomSkips + 1);

  const raw = await fs.readFile(path);
  assert.equal(raw.readBigUInt64LE(raw.length - 12), SSTABLE_MAGIC);
  assert.equal(raw.length >= FOOTER_SIZE + BLOCK_TRAILER_SIZE, true);
});

test('full scans and bounded ranges exactly match the sorted source array', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'scans.sst');
  const entries = largeDataset();
  await buildTable(path, entries, { blockSize: 1024, restartInterval: 7 });
  const reader = await SSTableReader.open(path, { blockCache: new BlockCache(16 * 1024 * 1024) });
  t.after(() => reader.close());

  assertEntries(await collect(reader.newIterator()), entries);
  assertEntries(await collect(reader), entries);
  const start = 1234;
  const end = 6789;
  assertEntries(
    await collect(reader.range(entries[start][0], entries[end][0])),
    entries.slice(start, end),
  );
  assertEntries(
    await collect(reader.range(entries[start][0], entries[end][0], { inclusiveEnd: true })),
    entries.slice(start, end + 1),
  );
  assertEntries(
    await collect(reader.range(entries[start][0], entries[end][0], { inclusiveStart: false })),
    entries.slice(start + 1, end),
  );
  assertEntries(
    await collect(reader.range(entries[start][0], entries[start][0])),
    [],
  );
  assertEntries(
    await collect(reader.range(entries[start][0], entries[start][0], { inclusiveEnd: true })),
    [entries[start]],
  );
  assertEntries(await collect(reader.range(entries[end][0], entries[start][0])), []);
  assertEntries(await collect(reader.range(undefined, entries[10][0])), entries.slice(0, 10));
  assertEntries(await collect(reader.range(entries.at(-1)[0], undefined)), entries.slice(-1));

  const iterator = reader.newIterator();
  assert.deepEqual((await iterator.next()).value[0], entries[0][0]);
  await iterator.return();
  assert.equal((await iterator.next()).done, true);
});

test('data block corruption is detected even after the block was cached', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'corrupt-data.sst');
  const entries = Array.from({ length: 2000 }, (_, index) => [
    Buffer.from(`key-${String(index).padStart(5, '0')}`),
    Buffer.from(`value-${index}-${'x'.repeat(index % 31)}`),
  ]);
  await buildTable(path, entries, { blockSize: 512, compression: false });
  const cache = new BlockCache(1024 * 1024);
  const reader = await SSTableReader.open(path, { blockCache: cache });
  const handle = reader.dataBlockHandles[2];
  assert.deepEqual(await reader.get(entries.find(([key]) => key.equals(handle.key))[0]), entries.find(([key]) => key.equals(handle.key))[1]);
  const raw = await fs.readFile(path);
  raw[handle.offset + Math.min(3, handle.size - BLOCK_TRAILER_SIZE - 1)] ^= 0x80;
  await fs.writeFile(path, raw);
  await assert.rejects(reader.verifyChecksum(), (error) => {
    assert.ok(error instanceof SSTableChecksumError);
    assert.equal(error.blockType, 'data');
    assert.equal(error.offset, handle.offset);
    return true;
  });
  await reader.close();
  const corrupted = await SSTableReader.open(path);
  await assert.rejects(corrupted.get(handle.key), SSTableChecksumError);
  await corrupted.close();
});

test('filter block corruption raises a clean checksum error', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'corrupt-filter.sst');
  await buildTable(path, [['alpha', 'one'], ['beta', 'two']]);
  const reader = await SSTableReader.open(path);
  const raw = await fs.readFile(path);
  const filterOffset = Number(raw.readBigUInt64LE(raw.length - FOOTER_SIZE + 12));
  raw[filterOffset] ^= 0x01;
  await fs.writeFile(path, raw);
  await assert.rejects(reader.verifyChecksum(), (error) => {
    assert.ok(error instanceof SSTableChecksumError);
    assert.equal(error.blockType, 'filter');
    return true;
  });
  await reader.close();
  await assert.rejects(SSTableReader.open(path), SSTableChecksumError);
});

test('footer magic and footer checksum corruption are distinguished cleanly', async (t) => {
  const directory = await temporaryDirectory(t);
  const magicPath = join(directory, 'corrupt-magic.sst');
  await buildTable(magicPath, [['alpha', 'one']]);
  const reader = await SSTableReader.open(magicPath);
  const raw = await fs.readFile(magicPath);
  raw[raw.length - 12] ^= 0xff;
  await fs.writeFile(magicPath, raw);
  await assert.rejects(reader.verifyChecksum(), (error) => {
    assert.ok(error instanceof SSTableFormatError);
    assert.match(error.message, /magic/i);
    return true;
  });
  await reader.close();
  await assert.rejects(SSTableReader.open(magicPath), /magic/i);

  const checksumPath = join(directory, 'corrupt-footer-checksum.sst');
  await buildTable(checksumPath, [['alpha', 'one']]);
  const checksumRaw = await fs.readFile(checksumPath);
  checksumRaw[checksumRaw.length - 1] ^= 0x01;
  await fs.writeFile(checksumPath, checksumRaw);
  await assert.rejects(SSTableReader.open(checksumPath), (error) => {
    assert.ok(error instanceof SSTableChecksumError);
    assert.equal(error.blockType, 'footer');
    return true;
  });
});

test('unsorted and duplicate insertion is rejected without temporary files', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'sorted.sst');
  const builder = new SSTableBuilder(path);
  builder.add('beta', 'two');
  assert.throws(() => builder.add('alpha', 'one'), RangeError);
  assert.throws(() => builder.add('beta', 'duplicate'), RangeError);
  assert.throws(() => builder.add(Buffer.from([0]), null), TypeError);
  builder.add('gamma', 'three');
  await builder.finish();
  assert.throws(() => builder.add('omega', 'four'), /finish/i);
  assert.deepEqual(await fs.readdir(directory), ['sorted.sst']);
  const reader = await SSTableReader.open(path);
  t.after(() => reader.close());
  assertEntries(await collect(reader), [[Buffer.from('beta'), Buffer.from('two')], [Buffer.from('gamma'), Buffer.from('three')]]);
});

test('BlockCache enforces byte capacity, LRU order, replacement accounting, and stats', () => {
  const cache = new BlockCache(30);
  const value = (size) => Buffer.alloc(size, size);
  cache.set('a', value(10)).set('b', value(10)).set('c', value(10));
  assert.equal(cache.byteSize, 30);
  assert.equal(cache.size, 3);
  assert.deepEqual(cache.get('a'), value(10));
  assert.equal(cache.hits, 1);
  cache.set('d', value(10));
  assert.equal(cache.has('b'), false, 'least recently used entry must be evicted');
  assert.equal(cache.has('a'), true);
  assert.equal(cache.evictions, 1);
  assert.equal(cache.byteSize, 30);
  assert.equal(cache.get('missing'), undefined);
  assert.equal(cache.misses, 1);
  assert.equal(cache.lookups, 2);
  assert.equal(cache.hitRate, 0.5);
  assert.equal(cache.getStats().hitRate, 0.5);

  cache.set('a', value(5));
  assert.equal(cache.byteSize, 25);
  assert.equal(cache.delete('a'), true);
  assert.equal(cache.delete('a'), false);
  assert.equal(cache.byteSize, 20);
  cache.set('oversized', value(31));
  assert.equal(cache.has('oversized'), false);
  cache.set('explicit', { payload: true }, 10);
  assert.equal(cache.byteSize, 30);
  cache.clear().resetStats();
  assert.equal(cache.size, 0);
  assert.equal(cache.byteSize, 0);
  assert.equal(cache.hitRate, 0);
  assert.throws(() => new BlockCache(-1), RangeError);
  assert.throws(() => cache.set('bad', {}), RangeError);
});

test('reader block cache has a high hit rate and survives repeated scans', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'cache.sst');
  const entries = largeDataset(1500);
  const metadata = await buildTable(path, entries, { blockSize: 1024, restartInterval: 4 });
  const cache = new BlockCache(16 * 1024 * 1024);
  const reader = await SSTableReader.open(path, { blockCache: cache });
  t.after(() => reader.close());
  for (const [key, value] of entries) {
    assert.deepEqual(await reader.get(key), value);
  }
  for (const [key, value] of entries) {
    assert.deepEqual(await reader.get(key), value);
  }
  assert.equal(cache.misses, metadata.blockCount);
  assert.ok(cache.hits >= entries.length);
  assert.ok(cache.hitRate > 0.9, `hit rate ${cache.hitRate}`);
  const diskReads = reader.stats.diskReads;
  await collect(reader);
  assert.equal(reader.stats.diskReads, diskReads, 'fully cached scan must not reread blocks');
});

test('internal keys implement MVCC ordering and newest-visible snapshot lookup', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'mvcc.sst');
  const versions = [
    { userKey: 'alpha', seq: 7, type: PUT, value: 'seven' },
    { userKey: 'alpha', seq: 5, type: DELETE, value: '' },
    { userKey: 'alpha', seq: 3, type: PUT, value: 'three' },
    { userKey: 'alpha', seq: 3, type: DELETE, value: '' },
    { userKey: 'alpha', seq: 1, type: PUT, value: 'one' },
    { userKey: 'beta', seq: 9, type: PUT, value: Buffer.from([0, 255, 9]) },
    { userKey: 'beta', seq: 2, type: PUT, value: 'two' },
  ];
  const builder = new SSTableBuilder(path, { internalKeys: true, blockSize: 128, restartInterval: 2 });
  for (const version of versions) {
    builder.add(encodeInternalKey(version.userKey, version.seq, version.type), version.value);
  }
  const metadata = await builder.finish();
  assert.equal(metadata.minSeq, 1);
  assert.equal(metadata.maxSeq, 9);
  assert.equal(metadata.tombstoneCount, 2);

  const reader = await SSTableReader.open(path);
  t.after(() => reader.close());
  assert.equal(await reader.get('alpha', { snapshotSeq: 0 }), null);
  assert.deepEqual(await reader.get('alpha', { snapshotSeq: 1 }), Buffer.from('one'));
  assert.deepEqual(await reader.get('alpha', { snapshotSeq: 2 }), Buffer.from('one'));
  assert.deepEqual(await reader.get('alpha', { snapshotSeq: 3 }), Buffer.from('three'), 'type DESC places PUT before DELETE');
  assert.deepEqual(await reader.get('alpha', { snapshotSeq: 4 }), Buffer.from('three'));
  assert.equal(await reader.get('alpha', { snapshotSeq: 5 }), null);
  assert.equal(await reader.get('alpha', { snapshotSeq: 6 }), null);
  assert.deepEqual(await reader.get('alpha', { snapshotSeq: 7 }), Buffer.from('seven'));
  assert.deepEqual(await reader.get('alpha', 100), Buffer.from('seven'));
  assert.deepEqual(await reader.get('alpha'), Buffer.from('seven'));
  assert.deepEqual(await reader.get('beta', { snapshotSeq: 2 }), Buffer.from('two'));
  assert.deepEqual(await reader.get('beta', { snapshotSeq: 9 }), Buffer.from([0, 255, 9]));
  assert.equal(await reader.get('missing', { snapshotSeq: 100 }), null);

  const exactKey = encodeInternalKey('alpha', 1, PUT);
  assert.deepEqual(await reader.get(exactKey), Buffer.from('one'));
  const visible = await reader.getEntry('alpha', { snapshotSeq: 5 });
  assert.equal(visible.type, DELETE);
  assert.equal(visible.seq, 5);
  assert.deepEqual(visible.userKey, Buffer.from('alpha'));
  assert.deepEqual(decodeInternalKey(visible.key), {
    userKey: Buffer.from('alpha'), seq: 5, type: DELETE,
  });

  const scanned = await collect(reader);
  assert.deepEqual(scanned.map(([key]) => key), versions.map((version) => encodeInternalKey(version.userKey, version.seq, version.type)));
  assert.ok(compareInternalKeys(encodeInternalKey('a', 1), encodeInternalKey('b', 100)) < 0);
  assert.ok(compareInternalKeys(encodeInternalKey('a', 2), encodeInternalKey('a', 1)) < 0);
  assert.ok(compareInternalKeys(encodeInternalKey('a', 1, PUT), encodeInternalKey('a', 1, DELETE)) < 0);
});

test('binary and empty keys, empty values, oversized values, and empty tables are supported', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'binary.sst');
  const entries = [
    [Buffer.alloc(0), Buffer.alloc(0)],
    [Buffer.from([0]), Buffer.from([255, 0, 128])],
    [Buffer.from([0, 0]), Buffer.from('double-zero')],
    [Buffer.from([0, 255, 0, 1]), randomBytes(10_000, mulberry32(99))],
    [Buffer.from([255]), Buffer.from('last')],
  ];
  await buildTable(path, entries, { blockSize: 64, restartInterval: 1 });
  const reader = await SSTableReader.open(path);
  assertEntries(await collect(reader), entries);
  for (const [key, value] of entries) {
    assert.deepEqual(await reader.get(key), value);
  }
  assert.equal(await reader.verifyChecksum(), true);
  await reader.close();

  const emptyPath = join(directory, 'empty.sst');
  const metadata = await buildTable(emptyPath, []);
  assert.equal(metadata.entryCount, 0);
  assert.equal(metadata.minKey, null);
  assert.equal(metadata.maxKey, null);
  assert.equal(metadata.blockCount, 0);
  const empty = await SSTableReader.open(emptyPath);
  assert.equal(await empty.get('anything'), null);
  assert.deepEqual(await collect(empty), []);
  assert.equal(await empty.verifyChecksum(), true);
  await empty.close();
});

test('compression is used only when beneficial and builder options are validated', async (t) => {
  const directory = await temporaryDirectory(t);
  const compressedPath = join(directory, 'compressed.sst');
  const plainPath = join(directory, 'plain.sst');
  const entries = Array.from({ length: 500 }, (_, index) => [
    `shared-prefix/key-${String(index).padStart(4, '0')}`,
    'a-highly-compressible-value-'.repeat(10),
  ]);
  const compressed = await buildTable(compressedPath, entries, { compression: true });
  const plain = await buildTable(plainPath, entries, { compression: 'none' });
  assert.equal(compressed.compression, 'deflate');
  assert.ok(compressed.fileSize < plain.fileSize / 2);
  const reader = await SSTableReader.open(compressedPath);
  t.after(() => reader.close());
  assertEntries(await collect(reader), entries.map(([key, value]) => [Buffer.from(key), Buffer.from(value)]));

  for (const options of [{ blockSize: 63 }, { restartInterval: 0 }, { level: -1 }]) {
    assert.throws(() => new SSTableBuilder(join(directory, 'invalid.sst'), options), RangeError);
  }
  assert.throws(() => new SSTableBuilder('', {}), TypeError);
  assert.throws(() => new SSTableBuilder(join(directory, 'x'), null), TypeError);
  assert.throws(() => new SSTableBuilder(join(directory, 'x'), { compression: 'rle' }), TypeError);
  assert.throws(() => new SSTableBuilder(join(directory, 'x'), { internalKeys: 1 }), TypeError);
  assert.throws(() => encodeInternalKey('x', -1), RangeError);
  assert.throws(() => encodeInternalKey('x', 1, 2), RangeError);
  assert.throws(() => decodeInternalKey(Buffer.alloc(7)), RangeError);
  assert.throws(() => decodeInternalKey(Buffer.from([2, 0, 0, 0, 0, 0, 0, 0])), RangeError);
});

test('reader lifecycle and iterator inputs reject invalid use', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'lifecycle.sst');
  await buildTable(path, [['a', '1'], ['b', '2']]);
  await assert.rejects(SSTableReader.open(path, null), TypeError);
  await assert.rejects(SSTableReader.open(path, { blockCache: {} }), TypeError);
  const reader = await SSTableReader.open(path);
  assert.throws(() => reader.newIterator(null), TypeError);
  assert.throws(() => reader.newIterator({ inclusiveStart: 1 }), TypeError);
  await assert.rejects(reader.range('a', 'b', null).next(), TypeError);
  await assert.rejects(reader.get('a', { snapshotSeq: -1 }), RangeError);
  await reader.close();
  await reader.close();
  assert.equal(reader.closed, true);
  await assert.rejects(reader.get('a'), /closed/i);
  assert.throws(() => reader.newIterator(), /closed/i);
  await assert.rejects(reader.verifyChecksum(), /closed/i);

  const shortPath = join(directory, 'short.sst');
  await fs.writeFile(shortPath, Buffer.alloc(FOOTER_SIZE - 1));
  await assert.rejects(SSTableReader.open(shortPath), SSTableFormatError);
  assert.deepEqual((await fs.readdir(directory)).filter((name) => name.endsWith('.tmp')), []);
});
