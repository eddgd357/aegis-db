import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BPlusTree,
  compareKeys,
} from '../src/btree/btree.mjs';
import {
  BufferPool,
  BufferPoolFullError,
} from '../src/btree/buffer-pool.mjs';
import {
  PAGE_MAGIC,
  PAGE_SIZE,
  PAGE_TYPE_DATA,
  PAGE_TYPE_LEAF,
  PageChecksumError,
  PageCorruptionError,
  PageFile,
  decodePage,
  encodePage,
} from '../src/btree/page-file.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-btree-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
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

/** @param {Map<string, Buffer>} oracle */
function oracleEntries(oracle) {
  return [...oracle.values()].sort((left, right) => Buffer.compare(left.key, right.key))
    .map(({ key, value }) => [key, value]);
}

/** @param {AsyncIterable<[Buffer, Buffer]>} scan */
function collect(scan) {
  return Array.fromAsync(scan);
}

/** @param {BPlusTree} tree @param {Map<string, Buffer>} oracle */
async function assertTreeEquals(tree, oracle) {
  assert.deepEqual(await collect(tree.scan()), oracleEntries(oracle));
  assert.equal(tree.size, oracle.size);
}

const quietLSMOptions = {
  backgroundFlush: false,
  backgroundCompaction: false,
  closeFlush: false,
  syncOnWrite: false,
};

test('page file uses fixed 4 KiB checksummed pages and persists its free-list allocator', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'pages.db');
  let file = await PageFile.open(path);
  t.after(() => file.close().catch(() => undefined));

  const first = await file.allocatePage();
  const second = await file.allocatePage();
  assert.equal(first, 2);
  assert.equal(second, 3);
  const payload = Buffer.from([0, 255, 1, 2, 3, 128]);
  await file.writePage(first, payload, { type: PAGE_TYPE_DATA });
  await file.writePage(second, encodePage(second, PAGE_TYPE_DATA, Buffer.from('second')));
  assert.deepEqual(decodePage(await file.readPage(first), first).payload, payload);
  assert.equal((await fs.stat(path)).size, PAGE_SIZE * 4);
  const raw = await fs.readFile(path);
  assert.equal(raw.readUInt32LE(0), PAGE_MAGIC);
  assert.equal(raw.readUInt32LE(first * PAGE_SIZE), PAGE_MAGIC);
  await file.freePage(first);
  await file.close();

  file = await PageFile.open(path);
  assert.equal(await file.allocatePage(), first);
  assert.equal(file.nextPageId, 4);
  assert.deepEqual(decodePage(await file.readPage(second), second).payload, Buffer.from('second'));
  await file.close();
});

test('dual metadata pages recover the newest valid root after metadata corruption', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'metadata.db');
  let file = await PageFile.open(path);
  const root = await file.allocatePage();
  await file.writePage(root, encodePage(root, PAGE_TYPE_LEAF));
  await file.commitMetadata({ rootPageId: root, height: 1, entryCount: 7 });
  const committed = await file.commitMetadata({ rootPageId: root, height: 1, entryCount: 7 });
  const activeMetadataPage = committed.generation % 2;
  await file.close();

  const raw = await fs.readFile(path);
  raw[activeMetadataPage * PAGE_SIZE + 40] ^= 0x80;
  await fs.writeFile(path, raw);
  file = await PageFile.open(path);
  t.after(() => file.close().catch(() => undefined));
  assert.equal(file.metadata.rootPageId, root);
  assert.equal(file.metadata.entryCount, 7);
  assert.equal(file.metadata.generation, committed.generation - 1);
  assert.deepEqual(decodePage(await file.readPage(root), root).type, PAGE_TYPE_LEAF);
});

test('tree flush fsyncs committed root metadata after all dirty pages', async (t) => {
  const directory = await temporaryDirectory(t);
  const tree = await BPlusTree.open(join(directory, 'flush.db'));
  t.after(() => tree.close().catch(() => undefined));
  await tree.put('durable', 'value');

  const calls = [];
  const commitMetadata = tree.pageFile.commitMetadata.bind(tree.pageFile);
  const flush = tree.pageFile.flush.bind(tree.pageFile);
  tree.pageFile.commitMetadata = async (update) => {
    calls.push('metadata');
    return commitMetadata(update);
  };
  tree.pageFile.flush = async () => {
    calls.push('fsync');
    return flush();
  };

  await tree.flush();
  assert.deepEqual(calls, ['fsync', 'metadata', 'fsync']);
  assert.equal(tree.pageFile.metadata.rootPageId, tree.rootPageId);
});

test('buffer pool enforces pins and persists dirty LRU-K evictions under stress', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'pool.db');
  const file = await PageFile.open(path);
  const pageCount = 120;
  const pageIds = [];
  for (let index = 0; index < pageCount; index += 1) {
    const pageId = await file.allocatePage();
    pageIds.push(pageId);
    await file.writePage(pageId, encodePage(pageId, PAGE_TYPE_DATA, Buffer.from([0])));
  }

  const pinnedPool = new BufferPool(file, { capacity: 1 });
  await pinnedPool.getPage(pageIds[0]);
  await assert.rejects(pinnedPool.getPage(pageIds[1]), BufferPoolFullError);
  pinnedPool.unpinPage(pageIds[0]);
  await pinnedPool.close();

  const pool = new BufferPool(file, { capacity: 5, k: 2 });
  const random = mulberry32(0xb0ffea);
  for (let operation = 0; operation < 2000; operation += 1) {
    const pageId = pageIds[Math.floor(random() * pageIds.length)];
    await pool.getPage(pageId);
    const payload = Buffer.alloc(16);
    payload.writeUInt32LE(pageId, 0);
    payload.writeUInt32LE(operation, 4);
    pool.markDirty(pageId, encodePage(pageId, PAGE_TYPE_DATA, payload));
    pool.unpinPage(pageId);
    if (operation % 100 === 99) {
      await pool.flushAll();
    }
  }
  assert.ok(pool.stats.hits > 0);
  assert.ok(pool.stats.misses >= pageCount);
  assert.ok(pool.stats.evictions > 1000);
  assert.ok(pool.stats.dirtyEvictions > 1000);
  assert.ok(pool.stats.hitRate > 0 && pool.stats.hitRate < 1);
  await pool.close();
  await file.close();

  const verify = await PageFile.open(path);
  t.after(() => verify.close().catch(() => undefined));
  for (const pageId of pageIds) {
    const payload = decodePage(await verify.readPage(pageId), pageId).payload;
    assert.equal(payload.readUInt32LE(0), pageId);
    assert.ok(payload.readUInt32LE(4) >= 0);
  }
});

test('B+Tree splits internal and leaf nodes and scans binary prefixes in exact byte order', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'ordered.db');
  let tree = await BPlusTree.open(path, { bufferCapacity: 12 });
  t.after(() => tree.close().catch(() => undefined));
  const oracle = new Map();
  const put = async (key, value) => {
    const keyBytes = Buffer.from(key);
    const valueBytes = Buffer.from(value);
    await tree.put(keyBytes, valueBytes);
    oracle.set(keyBytes.toString('base64'), { key: keyBytes, value: valueBytes });
  };

  for (let index = 0; index < 500; index += 1) {
    await put(`key-${String(index).padStart(4, '0')}`, `value-${index}-${'x'.repeat(1800)}`);
  }
  await put('', 'empty-key');
  await put(Buffer.from([0]), 'binary-0');
  await put(Buffer.from([0, 0]), 'binary-0-0');
  await put(Buffer.from([0, 255]), 'binary-prefix');
  await put(Buffer.from([0, 255, 0]), 'binary-child');
  await put(Buffer.from([255]), 'binary-255');
  await put(Buffer.from([255, 0]), 'binary-255-child');
  await put('key-0250', 'overwritten');
  assert.ok(tree.height >= 3);
  assert.equal(compareKeys(Buffer.from([1]), Buffer.from([1, 0])) < 0, true);
  assert.equal(compareKeys(Buffer.from([1, 0]), Buffer.from([1])) > 0, true);
  await assertTreeEquals(tree, oracle);

  assert.deepEqual((await collect(tree.scan('key-0001', 'key-0004'))).map(([key]) => key.toString()), [
    'key-0001', 'key-0002', 'key-0003',
  ]);
  assert.deepEqual((await collect(tree.scan('key-0001', 'key-0004', {
    inclusiveStart: false,
    inclusiveEnd: true,
  }))).map(([key]) => key.toString()), ['key-0002', 'key-0003', 'key-0004']);
  assert.deepEqual((await collect(tree.scan(undefined, undefined, { reverse: true, limit: 3 })))
    .map(([key]) => key.toString('base64')), oracleEntries(oracle).reverse().slice(0, 3)
    .map(([key]) => key.toString('base64')));
  assert.deepEqual(await collect(tree.scan(undefined, undefined, { prefix: Buffer.from([0, 255]) })), [
    [Buffer.from([0, 255]), Buffer.from('binary-prefix')],
    [Buffer.from([0, 255, 0]), Buffer.from('binary-child')],
  ]);
  assert.deepEqual((await collect(tree.scan(undefined, undefined, { prefix: Buffer.from([255]) })))
    .map(([, value]) => value.toString()), ['binary-255', 'binary-255-child']);
  assert.deepEqual(await collect(tree.scan('z', 'a')), []);
  assert.deepEqual(await collect(tree.scan(undefined, undefined, { limit: 0 })), []);
  await tree.flush();
  await tree.close();

  tree = await BPlusTree.open(path, { bufferCapacity: 7 });
  await assertTreeEquals(tree, oracle);
  assert.deepEqual(await tree.get('key-0250'), Buffer.from('overwritten'));
  assert.equal(await tree.has('not-present'), false);
});

test('delete performs leaf/internal merges and redistribution, collapses the root, and reuses pages', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'delete.db');
  let tree = await BPlusTree.open(path, { bufferCapacity: 9 });
  t.after(() => tree.close().catch(() => undefined));
  const oracle = new Map();
  const keyAt = (index) => `key-${String(index).padStart(4, '0')}`;
  for (let index = 0; index < 600; index += 1) {
    const key = Buffer.from(keyAt(index));
    const value = Buffer.from(`value-${index}-${'x'.repeat(1800 + index % 17)}`);
    await tree.put(key, value);
    oracle.set(key.toString('base64'), { key, value });
  }
  const originalHeight = tree.height;
  assert.ok(originalHeight >= 3);

  const order = [...Array(600).keys()].sort((left, right) => ((left * 277) % 600) - ((right * 277) % 600));
  for (let position = 0; position < order.length; position += 1) {
    const key = keyAt(order[position]);
    assert.equal(await tree.delete(key), true);
    oracle.delete(Buffer.from(key).toString('base64'));
    assert.equal(await tree.delete(key), false);
    if (position % 37 === 0) {
      await assertTreeEquals(tree, oracle);
    }
  }
  await assertTreeEquals(tree, oracle);
  assert.equal(tree.height, 1);
  assert.ok(tree.stats().freeHead > 0);
  const allocatedPages = tree.stats().pageCount;
  await tree.close();

  tree = await BPlusTree.open(path, { bufferCapacity: 5 });
  await assertTreeEquals(tree, oracle);
  for (let index = 0; index < 100; index += 1) {
    const key = Buffer.from(keyAt(index));
    const value = Buffer.from(`reused-${index}`);
    await tree.put(key, value);
    oracle.set(key.toString('base64'), { key, value });
  }
  await assertTreeEquals(tree, oracle);
  assert.ok(tree.stats().pageCount <= allocatedPages);
});

test('page checksum and header magic corruption are rejected instead of returning damaged data', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'corrupt.db');
  const tree = await BPlusTree.open(path);
  await tree.put('persistent', 'value');
  const root = tree.rootPageId;
  await tree.close();

  const original = await fs.readFile(path);
  const damaged = Buffer.from(original);
  damaged[root * PAGE_SIZE + 100] ^= 0x40;
  await fs.writeFile(path, damaged);
  await assert.rejects(BPlusTree.open(path), PageChecksumError);

  const badMagic = Buffer.from(original);
  badMagic.writeUInt32LE(0, root * PAGE_SIZE);
  await fs.writeFile(path, badMagic);
  await assert.rejects(BPlusTree.open(path), PageCorruptionError);
  await fs.writeFile(path, original);
  const recovered = await BPlusTree.open(path);
  t.after(() => recovered.close().catch(() => undefined));
  assert.deepEqual(await recovered.get('persistent'), Buffer.from('value'));
});

test('seeded 10,000-operation differential test matches Map and LSMStore through ranges and reopens', { timeout: 120000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const btreePath = join(directory, 'differential.db');
  const lsmPath = join(directory, 'differential-lsm');
  let tree = await BPlusTree.open(btreePath, { bufferCapacity: 4 });
  let lsm = await LSMStore.open(lsmPath, { ...quietLSMOptions, writeBufferSize: 4096 });
  t.after(async () => {
    await tree.close().catch(() => undefined);
    await lsm.close().catch(() => undefined);
  });
  const random = mulberry32(0x001b7eee);
  /** @type {Map<string, { key: Buffer, value: Buffer }>} */
  const oracle = new Map();
  const keyCount = 128;
  const keyAt = (index) => index < 80
    ? Buffer.from(`key-${String(index).padStart(3, '0')}`)
    : Buffer.from([0, index - 80, 255, index & 0xff]);
  const idFor = (key) => key.toString('base64');
  const randomKey = () => keyAt(Math.floor(random() * keyCount));
  let ranges = 0;
  let reopens = 0;
  let overwrites = 0;

  const assertBothEqual = async () => {
    const expected = oracleEntries(oracle);
    assert.deepEqual(await collect(tree.scan()), expected);
    assert.deepEqual(await collect(lsm.scan()), expected);
    assert.equal(tree.size, oracle.size);
  };

  for (let operation = 0; operation < 10000; operation += 1) {
    const choice = random();
    if (choice < 0.47) {
      const key = randomKey();
      const value = Buffer.from(`value-${operation}-${'v'.repeat(Math.floor(random() * 40))}`);
      await tree.put(key, value);
      await lsm.put(key, value);
      oracle.set(idFor(key), { key, value });
    } else if (choice < 0.59) {
      const existing = oracle.size === 0 ? null : [...oracle.values()][Math.floor(random() * oracle.size)];
      const key = existing?.key ?? randomKey();
      const value = Buffer.from(`overwrite-${operation}-${'x'.repeat(Math.floor(random() * 24))}`);
      if (existing !== null) overwrites += 1;
      await tree.put(key, value);
      await lsm.put(key, value);
      oracle.set(idFor(key), { key, value });
    } else if (choice < 0.72) {
      const key = randomKey();
      assert.equal(await tree.delete(key), oracle.has(idFor(key)));
      await lsm.delete(key);
      oracle.delete(idFor(key));
    } else if (choice < 0.84) {
      let startIndex = Math.floor(random() * keyCount);
      let endIndex = Math.floor(random() * keyCount);
      if (startIndex > endIndex) [startIndex, endIndex] = [endIndex, startIndex];
      const start = keyAt(startIndex);
      const end = keyAt(endIndex);
      const inclusiveStart = random() < 0.5;
      const inclusiveEnd = random() < 0.5;
      const reverse = random() < 0.5;
      const limit = random() < 0.5 ? Math.floor(random() * 20) : undefined;
      const expected = oracleEntries(oracle).filter(([key]) => {
        const startComparison = Buffer.compare(key, start);
        const endComparison = Buffer.compare(key, end);
        return (startComparison > 0 || (inclusiveStart && startComparison === 0))
          && (endComparison < 0 || (inclusiveEnd && endComparison === 0));
      });
      if (reverse) expected.reverse();
      const selected = expected.slice(0, limit);
      const options = { inclusiveStart, inclusiveEnd, reverse, limit };
      assert.deepEqual(await collect(tree.scan(start, end, options)), selected,
        `B+Tree range at operation ${operation}`);
      assert.deepEqual(await collect(lsm.scan(start, end, options)), selected,
        `LSM range at operation ${operation}`);
      ranges += 1;
    } else if (choice < 0.87) {
      await tree.close();
      await lsm.close();
      tree = await BPlusTree.open(btreePath, { bufferCapacity: 4 });
      lsm = await LSMStore.open(lsmPath, { ...quietLSMOptions, writeBufferSize: 4096 });
      await assertBothEqual();
      reopens += 1;
    } else {
      for (let index = 0; index < 6; index += 1) {
        const key = randomKey();
        const expected = oracle.get(idFor(key))?.value ?? null;
        assert.deepEqual(await tree.get(key), expected, `B+Tree get at operation ${operation}`);
        assert.deepEqual(await lsm.get(key), expected, `LSM get at operation ${operation}`);
      }
    }
    if (operation % 500 === 499) {
      await assertBothEqual();
    }
  }

  await assertBothEqual();
  assert.ok(ranges > 1000);
  assert.ok(reopens > 50);
  assert.ok(overwrites > 500);
  await tree.close();
  await lsm.close();
  tree = await BPlusTree.open(btreePath, { bufferCapacity: 4 });
  lsm = await LSMStore.open(lsmPath, quietLSMOptions);
  await assertBothEqual();
});
